"""Rust (esp-hal, no_std) build lane for the RISC-V ESP32 boards.

The contract with the frontend lives in docs/rust-compile-contract.md; the
Phase 0 findings this module is built on (exact commands, environment, the
JSON message format) are in services/rust-template/PHASE0.md.

In short: the project arrives as files in the esp-generate 2.0 layout, is
synced into one persistent workspace per chip, built with
`cargo build --release --target <triple> --message-format=json`, and the ELF
is turned into a merged flash image by `espflash save-image --merge`. The
result has the same shape as the ESP-IDF lane, plus `diagnostics`.

Security: the build runs the project's build.rs and proc-macros (and those of
every crate it depends on). The lane is therefore off unless
VELXIO_RUST_ENABLE=1, which only the local docker-compose sets. Every cargo /
espflash subprocess gets an allow-listed environment (never the backend's
secrets), and when the backend runs as root and VELXIO_RUST_BUILD_USER names
an account (the image's `velxio-build`), they run as that user: it owns the
chip workspaces and the cargo cache and nothing else, the toolchain is
read-only to it, and root never writes into a directory it owns.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import re
import shutil
import signal
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

# Bump when the seed template (services/rust-template) or anything else that
# changes what a given request builds to changes. It is folded into the
# compile route's toolchain epoch, so cached artifacts are invalidated.
RUST_TEMPLATE_VERSION = "2026-12-08.1"

# Pinned toolchain (PHASE0.md). Every cargo / rustup subprocess carries it,
# otherwise a project's rust-toolchain.toml makes the rustup proxy
# auto-install whatever the file names. The same version is written in
# Dockerfile.standalone (ARG RUST_TOOLCHAIN) and scripts/regen-rust-template.sh;
# test_rust_build_isolation.ToolchainVersionTests keeps them in step.
RUST_TOOLCHAIN = "1.99.1"

# Xtensa (ESP32-S3) needs Espressif's Rust fork: esp-rs/rust-build, installed
# as the rustup toolchain named `esp` (the espup layout). Pinned like
# RUST_TOOLCHAIN; Dockerfile.standalone (ARG ESP_RUST_VERSION) carries the
# same version and ToolchainVersionTests keeps them in step. It links through
# Espressif's xtensa-esp-elf GCC, found on PATH or in _XTENSA_GCC_BIN.
ESP_RUST_TOOLCHAIN = "esp"
ESP_RUST_VERSION = "1.97.0.0"

# chip -> target triple, espflash --chip, rustup toolchain, ELF e_machine
RUST_CHIPS: dict[str, dict[str, Any]] = {
    "esp32c3": {"triple": "riscv32imc-unknown-none-elf", "espflash_chip": "esp32c3",
                "toolchain": RUST_TOOLCHAIN, "e_machine": 243},
    "esp32c6": {"triple": "riscv32imac-unknown-none-elf", "espflash_chip": "esp32c6",
                "toolchain": RUST_TOOLCHAIN, "e_machine": 243},
    "esp32s3": {"triple": "xtensa-esp32s3-none-elf", "espflash_chip": "esp32s3",
                "toolchain": ESP_RUST_TOOLCHAIN, "e_machine": 94,
                "linker": "xtensa-esp32s3-elf-gcc"},
}

_E_MACHINE_NAMES = {243: "RISC-V", 94: "Xtensa"}

# Every chip feature esp-hal knows, so a project for an unsupported chip is
# named in the mismatch error rather than reported as "no chip".
_ESP_HAL_CHIP_FEATURES = frozenset({
    "esp32", "esp32c2", "esp32c3", "esp32c5", "esp32c6", "esp32h2",
    "esp32p4", "esp32s2", "esp32s3",
})

# ONE budget for the build: metadata, cargo build, the unlocked retry and
# espflash all draw from a single monotonic deadline. It starts once the
# chip lock is held, so a build queued behind another is not charged for the
# wait. Under the frontend's and the MCP's 900 s.
BUILD_TIMEOUT_S = 720
METADATA_TIMEOUT_S = 300         # cap for the metadata step within the budget
ESPFLASH_TIMEOUT_S = 120         # cap for espflash (and the elf-to-image endpoint)
MAX_FILE_BYTES = 1024 * 1024     # D1: any file over 1 MB is rejected
MAX_PROJECT_BYTES = 16 * 1024 * 1024   # all files together (nginx allows 20 MB)
MAX_PROJECT_FILES = 2000
MAX_LOCK_BYTES = MAX_FILE_BYTES  # the Cargo.lock read back for the editor
TARGET_WIPE_BYTES = 8 * 1024 ** 3

# Never inherited, never set (D1). The config file's [build] rustflags are
# honoured because none of these is present. (The allow-list below drops
# them anyway; the explicit list documents the rule.)
_STRIPPED_ENV = ("RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CARGO_BUILD_RUSTFLAGS")

# The only variables a cargo / espflash subprocess inherits from the backend
# (M1). Everything else, in particular whatever backend/.env put in the
# environment (SECRET_KEY, OAuth and API keys), stays out: the build runs
# code from every crate in the dependency graph. Proxy variables are kept
# because crate downloads need them; registry tokens are not.
_ENV_ALLOW = frozenset({
    "PATH", "LANG", "LANGUAGE", "TERM", "TZ", "TMPDIR",
    "SSL_CERT_FILE", "SSL_CERT_DIR",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
    "http_proxy", "https_proxy", "no_proxy", "all_proxy",
    "CARGO_HTTP_CAINFO", "CARGO_HTTP_PROXY", "CARGO_HTTP_TIMEOUT",
    "CARGO_HTTP_CHECK_REVOKE", "CARGO_NET_RETRY", "CARGO_NET_OFFLINE",
    "CARGO_NET_GIT_FETCH_WITH_CLI", "CARGO_REGISTRIES_CRATES_IO_PROTOCOL",
})
_ENV_ALLOW_PREFIXES = ("LC_",)
# Windows dev hosts: a process cannot start without these.
_ENV_ALLOW_NT = frozenset({
    "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP",
    "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
    "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
})

# Cargo 1.95+ (our pinned 1.99.1): "cannot update the lock file <path>
# because --locked was passed to prevent this" (or "cannot create" when the
# lock is missing). Older cargo: "the lock file <path> needs to be updated
# but --locked was passed to prevent this". Both trigger the unlocked retry.
_STALE_LOCK_RE = re.compile(
    r"(cannot (update|create) the lock file|needs to be updated).*--locked", re.S
)


def is_stale_lock(stderr: str) -> bool:
    return bool(_STALE_LOCK_RE.search(stderr or ""))


def _now() -> float:
    """The build-budget clock (a seam, so tests can move time)."""
    return time.monotonic()


ProgressCallback = Callable[[str], None]


def _build_root() -> Path:
    return Path(os.environ.get("VELXIO_RUST_BUILD_ROOT", "/var/lib/velxio-build"))


def _cargo_home() -> str:
    return os.environ.get("VELXIO_CARGO_HOME", "/var/cache/cargo")


def _cargo_bin_dir() -> str:
    # The image puts the rustup proxies and espflash in /opt/rust/cargo/bin
    # (readable by the build user); /root/.cargo/bin is the pre-M1 layout.
    explicit = os.environ.get("VELXIO_CARGO_BIN")
    if explicit:
        return explicit
    for cand in ("/opt/rust/cargo/bin", "/root/.cargo/bin"):
        if os.path.isdir(cand):
            return cand
    return "/opt/rust/cargo/bin"


def _rustup_home() -> Optional[str]:
    explicit = os.environ.get("RUSTUP_HOME")
    if explicit:
        return explicit
    for cand in ("/opt/rust/rustup", "/root/.rustup"):
        if os.path.isdir(cand):
            return cand
    return None


# ── Build user (M1) ──────────────────────────────────────────────────────────

class BuildUserError(RuntimeError):
    """VELXIO_RUST_BUILD_USER names an account that does not exist."""


@dataclass(frozen=True)
class BuildUser:
    name: str
    uid: int
    gid: int
    home: str


_warned_root = False


def build_user() -> Optional[BuildUser]:
    """The account cargo and espflash run as, or None to run as ourselves.

    Only when this process is root: an unprivileged backend (a dev host)
    already runs the build unprivileged and cannot switch users anyway.
    Raises BuildUserError when the configured account is missing, so a
    misconfigured image refuses to build rather than building as root.
    """
    global _warned_root
    name = os.environ.get("VELXIO_RUST_BUILD_USER", "").strip()
    geteuid = getattr(os, "geteuid", None)
    if os.name == "nt" or geteuid is None or geteuid() != 0:
        return None
    if not name:
        if not _warned_root:
            logger.warning("[rust] running cargo as root: set VELXIO_RUST_BUILD_USER "
                           "to an unprivileged account (the image's is velxio-build)")
            _warned_root = True
        return None
    import pwd
    try:
        pw = pwd.getpwnam(name)
    except KeyError:
        raise BuildUserError(
            f"VELXIO_RUST_BUILD_USER={name!r} does not exist on this server") from None
    if pw.pw_uid == 0:
        raise BuildUserError(f"VELXIO_RUST_BUILD_USER={name!r} is root")
    return BuildUser(name=name, uid=pw.pw_uid, gid=pw.pw_gid, home=pw.pw_dir or "/nonexistent")


def base_env(user: Optional[BuildUser] = None) -> dict[str, str]:
    """The allow-listed environment every cargo / espflash subprocess gets."""
    allow = _ENV_ALLOW | (_ENV_ALLOW_NT if os.name == "nt" else frozenset())
    env = {
        k: v for k, v in os.environ.items()
        if (k in allow or k.startswith(_ENV_ALLOW_PREFIXES)) and k not in _STRIPPED_ENV
    }
    env["PATH"] = _search_path()
    if user is not None:
        env["HOME"] = user.home
        env["USER"] = env["LOGNAME"] = user.name
    elif "HOME" in os.environ:
        env["HOME"] = os.environ["HOME"]
    rustup_home = _rustup_home()
    if rustup_home:
        env["RUSTUP_HOME"] = rustup_home
    # espflash otherwise checks crates.io for a newer release on every call;
    # the image pins its version, and the lookup only adds latency.
    env["ESPFLASH_SKIP_UPDATE_CHECK"] = "true"  # clap bool: only true/false
    return env


def _ensure_dir(path: Path, user: Optional[BuildUser], *, owned: bool) -> None:
    """Create `path`; with a build user, give it to that user (owned=True)
    or keep it root's (owned=False).

    A directory the user should own but does not (left by a pre-M1 build
    that ran as root) is removed and recreated: chowning a tree the build
    may have planted symlinks in is the riskier way round.
    """
    if path.is_symlink():
        path.unlink()
    path.mkdir(parents=True, exist_ok=True)
    if user is None:
        return
    st = path.lstat()
    want = user.uid if owned else 0
    if st.st_uid == want:
        if not owned and (st.st_mode & 0o555) != 0o555:
            # root keeps it, but the build user must still get through it
            # (a 0700 root-owned build root, e.g. a tempfile.mkdtemp, did not).
            os.chmod(path, 0o755)
        return
    if owned:
        shutil.rmtree(path, ignore_errors=True)
        path.mkdir()
        os.chown(path, user.uid, user.gid)
    else:
        os.chown(path, 0, 0)
    os.chmod(path, 0o755)


def read_regular_file(path: Path, limit: int) -> Optional[bytes]:
    """Read a file a build user could have tampered with, safely as root.

    The last component is opened with O_NOFOLLOW (a planted symlink fails),
    and only a regular file with a single link is read (a hard link to a
    root file fails), at most `limit` bytes. None when any check fails.
    """
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        import stat as _stat
        st = os.fstat(fd)
        if not _stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > limit:
            return None
        chunks = []
        left = limit + 1
        while left > 0:
            b = os.read(fd, min(left, 1 << 20))
            if not b:
                break
            chunks.append(b)
            left -= len(b)
        data = b"".join(chunks)
        return data if len(data) <= limit else None
    finally:
        os.close(fd)


_SYNC_CHILD = (
    "import json, sys\n"
    "sys.path.insert(0, sys.argv[1])\n"
    "from pathlib import Path\n"
    "from app.services.rust_compiler import sync_workspace\n"
    "sync_workspace(Path(sys.argv[2]), json.loads(sys.stdin.read()))\n"
)


def sync_workspace_as(user: Optional[BuildUser], project_dir: Path,
                      written: dict[str, str]) -> None:
    """sync_workspace, run as the build user when there is one.

    The project dir belongs to the build user, and a build script could
    have left a process behind that swaps paths under it, so root does not
    write there; a short child process running as the user does.
    """
    if user is None:
        sync_workspace(project_dir, written)
        return
    import sys
    backend_dir = str(Path(__file__).resolve().parents[2])
    env = base_env(user)
    proc = subprocess.run(
        [sys.executable, "-I", "-c", _SYNC_CHILD, backend_dir, str(project_dir)],
        input=json.dumps(written), text=True, encoding="utf-8",
        capture_output=True, env=env, cwd=str(project_dir), timeout=120,
        **_user_kwargs(user),
    )
    if proc.returncode != 0:
        raise RuntimeError(f"workspace sync failed: {proc.stderr.strip()[-500:]}")


def _user_kwargs(user: Optional[BuildUser]) -> dict[str, Any]:
    """Popen arguments that drop to `user` (Python 3.9+), with no root groups."""
    if user is None:
        return {}
    return {"user": user.uid, "group": user.gid, "extra_groups": []}


def _xtensa_gcc_bin() -> str:
    # Readable by the build user, unlike the ESP-IDF copy under /root/.espressif.
    return os.environ.get("VELXIO_XTENSA_GCC_BIN", "/opt/xtensa-esp-elf/bin")


def _search_path() -> str:
    path = os.environ.get("PATH", "")
    extra = _cargo_bin_dir()
    gcc = _xtensa_gcc_bin()
    if os.path.isdir(gcc):
        extra = f"{extra}{os.pathsep}{gcc}"
    return f"{path}{os.pathsep}{extra}" if path else extra


def toolchain_present_for(chip: str) -> bool:
    """The chip's rustup toolchain (and, for Xtensa, its GCC linker) is installed."""
    spec = RUST_CHIPS.get(chip)
    if spec is None:
        return False
    if spec["toolchain"] == RUST_TOOLCHAIN:
        return True          # the pinned toolchain is the image's default
    home = _rustup_home()
    if not home or not os.path.isdir(os.path.join(home, "toolchains", spec["toolchain"])):
        return False
    return spec.get("linker") is None or find_tool(spec["linker"]) is not None


def find_tool(name: str) -> Optional[str]:
    """`cargo` / `espflash` on PATH, else in the rustup bin dir."""
    return shutil.which(name, path=_search_path())


# ── Project files (D1 path rules) ────────────────────────────────────────────

class RustPathError(ValueError):
    """A project path the build refuses. The message is shown to the user."""


@dataclass
class ProjectFiles:
    written: dict[str, str] = field(default_factory=dict)   # rel path -> content
    inert: list[str] = field(default_factory=list)


_WRITTEN_ROOT_FILES = frozenset({
    "Cargo.toml", "Cargo.lock", "build.rs", "rust-toolchain.toml", "rust-toolchain",
    ".clippy.toml", "clippy.toml", "rustfmt.toml", ".rustfmt.toml",
})
_INERT_ROOT_FILES = frozenset({"wokwi.toml", "diagram.json"})
_INERT_DIRS = frozenset({".vscode", ".github"})
_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")


def _check_path_syntax(name: str) -> list[str]:
    """Return the path's components, or raise for an unsafe spelling."""
    if not isinstance(name, str) or not name:
        raise RustPathError("empty file name")
    if _CONTROL_CHARS.search(name):
        raise RustPathError(f"file name contains a control character: {name!r}")
    if "\\" in name:
        raise RustPathError(f"use '/' as the path separator: {name!r}")
    if name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        raise RustPathError(f"absolute paths are not allowed: {name!r}")
    if name.startswith("~"):
        raise RustPathError(f"home-relative paths are not allowed: {name!r}")
    parts = name.split("/")
    for part in parts:
        if part == "..":
            raise RustPathError(f"'..' is not allowed in file names: {name!r}")
        if part in ("", "."):
            raise RustPathError(f"empty or '.' path components are not allowed: {name!r}")
    return parts


def classify_path(name: str) -> str:
    """'written' | 'inert', or raise RustPathError (D1)."""
    parts = _check_path_syntax(name)
    top = parts[0]
    base = parts[-1]

    if top == "target":
        raise RustPathError(f"build output is not part of a project: {name!r} (target/ is not accepted)")
    if ".git" in parts:
        raise RustPathError(f".git/ is not accepted: {name!r}")

    if ".cargo" in parts:
        if parts == [".cargo", "config"]:
            raise RustPathError(
                "legacy .cargo/config is not accepted: rename it to .cargo/config.toml"
            )
        if len(parts) == 2 and top == ".cargo" and base.endswith(".toml"):
            return "written"
        raise RustPathError(
            f"only .cargo/<name>.toml at the project root is accepted, not {name!r}"
        )

    if top in _INERT_DIRS:
        return "inert"
    if base == ".gitignore":
        return "inert"
    if len(parts) == 1:
        if name in _WRITTEN_ROOT_FILES:
            return "written"
        if name in _INERT_ROOT_FILES or name.startswith("README"):
            return "inert"
    # src/**, *.x / *.ld, and everything else that passed the reject rules
    # (workspace members, include_bytes! data, tests/, examples/).
    return "written"


def validate_project_files(files: list[dict[str, str]]) -> ProjectFiles:
    out = ProjectFiles()
    seen: set[str] = set()
    if len(files) > MAX_PROJECT_FILES:
        raise RustPathError(f"too many files ({len(files)}; at most {MAX_PROJECT_FILES})")
    total = 0
    for f in files:
        name = f.get("name", "")
        content = f.get("content", "")
        if not isinstance(content, str):
            raise RustPathError(f"file content must be text: {name!r}")
        kind = classify_path(name)
        size = len(content.encode("utf-8"))
        if size > MAX_FILE_BYTES:
            raise RustPathError(f"{name} is over the 1 MB per-file limit")
        total += size
        if total > MAX_PROJECT_BYTES:
            raise RustPathError("the project is over the 16 MB total size limit")
        if name in seen:
            raise RustPathError(f"duplicate file: {name}")
        seen.add(name)
        if kind == "inert":
            out.inert.append(name)
        else:
            out.written[name] = content
    if "Cargo.toml" not in out.written:
        raise RustPathError("a Rust project needs a Cargo.toml at its root")
    return out


def _write_if_changed(path: Path, data: bytes) -> bool:
    try:
        if path.is_file() and not path.is_symlink() and path.read_bytes() == data:
            return False
    except OSError:
        pass
    path.write_bytes(data)
    return True


def sync_workspace(project_dir: Path, written: dict[str, str]) -> None:
    """Make project_dir hold exactly `written`.

    Unchanged files keep their mtime, so cargo's fingerprints see a no-op
    rebuild as one. Files the previous build had but this one does not are
    deleted. Symlinks are removed wherever they are (build.rs runs as root
    and could have planted one to redirect the next write).

    One exception: when the request sends no Cargo.lock and its Cargo.toml
    is byte-identical to the workspace's, the lock cargo generated last time
    is kept, so the next build resolves to the same versions instead of
    re-resolving (and possibly drifting) every time.
    """
    project_dir.mkdir(parents=True, exist_ok=True)
    keep: set[str] = set()
    if "Cargo.lock" not in written and "Cargo.toml" in written:
        manifest = project_dir / "Cargo.toml"
        lock = project_dir / "Cargo.lock"
        try:
            if (not manifest.is_symlink() and not lock.is_symlink() and lock.is_file()
                    and manifest.read_bytes() == written["Cargo.toml"].encode("utf-8")):
                keep.add("Cargo.lock")
        except OSError:
            pass
    for root, dirs, names in os.walk(project_dir, topdown=False, followlinks=False):
        root_path = Path(root)
        for name in names:
            p = root_path / name
            rel = p.relative_to(project_dir).as_posix()
            if p.is_symlink() or (rel not in written and rel not in keep):
                p.unlink(missing_ok=True)
        for name in dirs:
            p = root_path / name
            if p.is_symlink():
                p.unlink(missing_ok=True)
                continue
            try:
                p.rmdir()  # only succeeds when empty
            except OSError:
                pass

    for rel, content in written.items():
        cur = project_dir
        for part in rel.split("/")[:-1]:
            cur = cur / part
            if cur.is_symlink() or (cur.exists() and not cur.is_dir()):
                cur.unlink()
            cur.mkdir(exist_ok=True)
        dest = project_dir / rel
        if dest.is_symlink():
            dest.unlink()
        elif dest.is_dir():
            shutil.rmtree(dest)
        _write_if_changed(dest, content.encode("utf-8"))


def toolchain_note(written: dict[str, str], chip: str = "esp32c3") -> Optional[str]:
    """One stdout note when the toolchain file asks for another toolchain."""
    used = RUST_CHIPS.get(chip, {}).get("toolchain", RUST_TOOLCHAIN)
    shown = f"the `esp` toolchain {ESP_RUST_VERSION}" if used == ESP_RUST_TOOLCHAIN else f"Rust {used}"
    for name in ("rust-toolchain.toml", "rust-toolchain"):
        text = written.get(name)
        if text is None:
            continue
        channel = None
        m = re.search(r'^\s*channel\s*=\s*"([^"]*)"', text, re.MULTILINE)
        if m:
            channel = m.group(1).strip()
        elif name == "rust-toolchain":
            first = text.strip().splitlines()[0].strip() if text.strip() else ""
            channel = first or None
        if channel and channel not in ("stable", used):
            return (
                f"note: {name} asks for `{channel}`; Velxio builds with "
                f"{shown} (the file's channel and components are not used)"
            )
        return None
    return None


# ── Subprocess runner (own process group) ────────────────────────────────────

@dataclass
class RunResult:
    returncode: int
    stdout: str
    stderr: str
    timed_out: bool = False


def _nice_prefix(nice: Optional[int]) -> list[str]:
    """`nice -n N` in front of the command. Not preexec_fn: that is unsafe in
    a process with threads (it can deadlock the child between fork and
    exec), and run_group is called from asyncio.to_thread (review m7)."""
    if not nice or os.name == "nt":
        return []
    tool = shutil.which("nice")
    return [tool, "-n", str(int(nice))] if tool else []


def _kill_group(proc: subprocess.Popen) -> None:
    killpg = getattr(os, "killpg", None)
    try:
        if killpg is not None:
            # start_new_session=True makes the child a session and group
            # leader, so its pgid is its pid.
            killpg(proc.pid, getattr(signal, "SIGKILL", 9))
        else:  # pragma: no cover - Windows dev hosts
            proc.kill()
    except (ProcessLookupError, PermissionError, OSError):
        pass


def run_group(
    cmd: list[str],
    *,
    cwd: str,
    env: dict[str, str],
    timeout: float,
    on_stdout: Optional[Callable[[str], None]] = None,
    on_stderr: Optional[Callable[[str], None]] = None,
    nice: Optional[int] = None,
    user: Optional[BuildUser] = None,
) -> RunResult:
    """Run `cmd` in its own process group, streaming lines to the callbacks.

    `_run_with_streaming` in espidf_compiler only kills the parent on
    timeout; cargo leaves rustc, build scripts and the linker behind, so this
    kills the whole group instead (and once more after a normal exit, so a
    stray grandchild cannot hold the pipes open). With `user`, the command
    runs as that account (no supplementary groups).
    """
    kwargs: dict[str, Any] = dict(
        cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, encoding="utf-8", errors="replace", bufsize=1,
    )
    if os.name != "nt":
        kwargs["start_new_session"] = True
        cmd = _nice_prefix(nice) + list(cmd)
    kwargs.update(_user_kwargs(user))
    proc = subprocess.Popen(cmd, **kwargs)
    out_lines: list[str] = []
    err_lines: list[str] = []

    def _drain(stream, sink: list[str], cb) -> None:
        try:
            for line in iter(stream.readline, ""):
                sink.append(line)
                if cb is not None:
                    try:
                        cb(line)
                    except Exception:  # noqa: BLE001 - a sink must never break the build
                        pass
        finally:
            try:
                stream.close()
            except Exception:  # noqa: BLE001
                pass

    t_out = threading.Thread(target=_drain, args=(proc.stdout, out_lines, on_stdout), daemon=True)
    t_err = threading.Thread(target=_drain, args=(proc.stderr, err_lines, on_stderr), daemon=True)
    t_out.start()
    t_err.start()
    timed_out = False
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        _kill_group(proc)
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            pass
    else:
        _kill_group(proc)
    t_out.join(timeout=5)
    t_err.join(timeout=5)
    return RunResult(
        returncode=proc.returncode if proc.returncode is not None else -9,
        stdout="".join(out_lines),
        stderr="".join(err_lines),
        timed_out=timed_out,
    )


# ── cargo JSON messages → diagnostics ────────────────────────────────────────

_SUMMARY_RE = re.compile(r"^(aborting due to|\d+ warnings? emitted|\d+ errors?.*emitted)")


def _is_reportable(msg: dict) -> bool:
    level = msg.get("level", "")
    if not (level in ("error", "warning") or level.startswith("error")):
        return False
    text = msg.get("message") or ""
    if not msg.get("spans") and _SUMMARY_RE.match(text):
        return False
    return True


def _project_rel(file_name: str, project_dir: Path) -> Optional[str]:
    if not file_name:
        return None
    p = file_name.replace("\\", "/")
    if p.startswith("<"):  # <anon>, <::core::macros>
        return None
    if os.path.isabs(file_name) or p.startswith("/"):
        try:
            rel = Path(file_name).resolve().relative_to(project_dir.resolve())
        except (ValueError, OSError):
            return None
        return rel.as_posix()
    parts = p.split("/")
    if ".." in parts:
        return None
    return "/".join(x for x in parts if x not in ("", "."))


def diagnostic_from_message(msg: dict, project_dir: Path) -> dict:
    level = "error" if msg.get("level", "").startswith("error") else "warning"
    code = msg.get("code")
    code_str = code.get("code") if isinstance(code, dict) else None
    loc = None
    spans = msg.get("spans") or []
    primary = next((s for s in spans if s.get("is_primary")), None)
    span = primary
    hops = 0
    while span is not None and hops < 32:
        rel = _project_rel(span.get("file_name", ""), project_dir)
        if rel is not None:
            loc = (rel, span)
            break
        exp = span.get("expansion") or {}
        span = exp.get("span")
        hops += 1
    out = {
        "file": None, "line": None, "col": None, "end_line": None, "end_col": None,
        "level": level, "code": code_str, "message": msg.get("message") or "",
    }
    if loc is not None:
        rel, s = loc
        out.update(
            file=rel, line=s.get("line_start"), col=s.get("column_start"),
            end_line=s.get("line_end"), end_col=s.get("column_end"),
        )
    return out


def parse_json_lines(stdout: str) -> list[dict]:
    out = []
    for line in stdout.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if isinstance(obj, dict):
            out.append(obj)
    return out


def classify_failure(error_msgs: list[dict], cargo_stderr: str) -> str:
    """The closed error_kind set, for a failed cargo run."""
    for m in error_msgs:
        code = (m.get("code") or {}).get("code") if isinstance(m.get("code"), dict) else None
        rendered = (m.get("rendered") or m.get("message") or "").lower()
        if code == "E0463" or "can't find crate" in rendered:
            return "missing_library"
        if code in ("E0432", "E0433") and (
            "unlinked crate" in rendered or "cargo add" in rendered or "missing crate" in rendered
        ):
            return "missing_library"
    for m in error_msgs:
        text = f"{m.get('message') or ''}\n{m.get('rendered') or ''}".lower()
        if "linking with" in text or "undefined symbol" in text:
            return "linker_error"
    if error_msgs:
        return "compile_error"
    low = (cargo_stderr or "").lower()
    if (
        "no matching package" in low
        or "failed to select a version" in low
        or "failed to download" in low
        or "failed to get `" in low
    ):
        return "missing_library"
    if "error" in low:
        return "compile_error"
    return "unknown"


def _split_tail(text: str, max_lines: int = 40) -> tuple[str, str]:
    """(head, tail): the tail starts at the first `error` line, else the last
    `max_lines` lines."""
    lines = text.splitlines(keepends=True)
    start = next(
        (i for i, ln in enumerate(lines) if ln.lstrip().lower().startswith("error")), None
    )
    if start is None:
        start = max(0, len(lines) - max_lines)
    return "".join(lines[:start]), "".join(lines[start:])


# ── cargo metadata ───────────────────────────────────────────────────────────

def root_package(metadata: dict) -> Optional[dict]:
    root = (metadata.get("resolve") or {}).get("root")
    for pkg in metadata.get("packages") or []:
        if pkg.get("id") == root:
            return pkg
    return None


def esp_hal_chip(metadata: dict) -> Optional[str]:
    """The chip feature esp-hal is built with under the default features."""
    hal_ids = {
        p.get("id") for p in metadata.get("packages") or [] if p.get("name") == "esp-hal"
    }
    for node in (metadata.get("resolve") or {}).get("nodes") or []:
        if node.get("id") in hal_ids:
            chips = sorted(set(node.get("features") or []) & _ESP_HAL_CHIP_FEATURES)
            if chips:
                return chips[0]
    return None


def chip_switch_features(pkg: dict, chip: str) -> tuple[list[str], list[str]]:
    """(features to pass with --no-default-features, defaults left out).

    Switching chips drops the root's default features, which also drops
    whatever else the project turned on by default. Those are passed back
    explicitly, except the ones that are, or (transitively through the
    root's own features) enable, another chip: those are what the switch is
    removing. `dep:` entries cannot be named on the command line and are
    left out (reported).
    """
    feats: dict[str, list[str]] = pkg.get("features") or {}

    def names_other_chip(entry: str) -> bool:
        leaf = entry.split("/")[-1]
        return leaf in _ESP_HAL_CHIP_FEATURES and leaf != chip

    def enables_other_chip(name: str, seen: set[str]) -> bool:
        if name in seen:
            return False
        seen.add(name)
        for entry in feats.get(name, []):
            if entry.startswith("dep:"):
                continue
            if names_other_chip(entry):
                return True
            if entry in feats and enables_other_chip(entry, seen):
                return True
        return False

    keep: list[str] = []
    dropped: list[str] = []
    for entry in feats.get("default", []):
        if entry == chip or entry in _ESP_HAL_CHIP_FEATURES:
            continue  # the chip itself, or the one being switched away from
        if entry.startswith("dep:") or names_other_chip(entry) or (
            entry in feats and enables_other_chip(entry, set())
        ):
            dropped.append(entry)
            continue
        keep.append(entry)
    return [chip] + keep, dropped


def select_elf(artifacts: list[dict], metadata: Optional[dict]) -> tuple[Optional[str], Optional[str]]:
    """(elf path, error). Prefer the only bin, then default-run, then the
    bin named like the package."""
    workspace = set((metadata or {}).get("workspace_members") or [])
    bins: list[tuple[str, str]] = []
    for a in artifacts:
        exe = a.get("executable")
        if not exe:
            continue
        kinds = (a.get("target") or {}).get("kind") or []
        if "bin" not in kinds:
            continue
        if workspace and a.get("package_id") not in workspace:
            continue
        name = (a.get("target") or {}).get("name") or ""
        if all(exe != e for _, e in bins):
            bins.append((name, exe))
    if not bins:
        return None, "the build produced no binary (add src/main.rs or a [[bin]] target)"
    if len(bins) == 1:
        return bins[0][1], None
    pkg = root_package(metadata or {}) or {}
    for wanted in (pkg.get("default_run"), pkg.get("name")):
        if wanted:
            for name, exe in bins:
                if name == wanted:
                    return exe, None
    names = ", ".join(n for n, _ in bins)
    if pkg:
        return None, f"several binaries ({names}); set `default-run` in Cargo.toml's [package]"
    # A virtual workspace has no [package], so no default-run (review n4).
    return None, (f"several binaries ({names}) in a virtual workspace; make the "
                  "workspace build one binary (a root [package], or one bin crate)")


def trim_ff(data: bytes) -> bytes:
    """Drop trailing 0xFF padding, as _merge_flash_image does (the worker
    pads back to the flash size, so this is lossless)."""
    return data.rstrip(b"\xff")


def dir_size(path: Path) -> int:
    total = 0
    for root, _dirs, names in os.walk(path, followlinks=False):
        for n in names:
            try:
                total += os.lstat(os.path.join(root, n)).st_size
            except OSError:
                pass
    return total


def chip_for_board(board_fqbn: str) -> Optional[str]:
    """The board's chip, by the same rules as espidf_compiler._idf_target."""
    f = (board_fqbn or "").lower()
    if not f.startswith("esp32:"):
        return None
    from app.services.espidf_compiler import espidf_compiler
    return espidf_compiler._idf_target(board_fqbn)


def _fail(error: str, *, kind: str, stdout: str = "", stderr: str = "",
          diagnostics: Optional[list] = None) -> dict:
    return {
        "success": False, "binary_content": None, "binary_type": None,
        "has_wifi": False, "stdout": stdout, "stderr": stderr, "error": error,
        "error_kind": kind, "diagnostics": diagnostics if diagnostics is not None else [],
    }


# ── The compiler ─────────────────────────────────────────────────────────────

class RustCompiler:
    def __init__(self, build_root: Optional[Path] = None) -> None:
        self._build_root_override = build_root
        self._locks: dict[str, asyncio.Lock] = {}

    # availability -------------------------------------------------------
    @property
    def enabled(self) -> bool:
        return os.environ.get("VELXIO_RUST_ENABLE", "").strip() == "1"

    @property
    def toolchain_present(self) -> bool:
        return bool(find_tool("cargo")) and bool(find_tool("espflash"))

    @property
    def available(self) -> bool:
        return self.enabled and self.toolchain_present

    @property
    def build_root(self) -> Path:
        return self._build_root_override or _build_root()

    def chip_dir(self, chip: str) -> Path:
        return self.build_root / f"rust-{chip}"

    def _lock(self, chip: str) -> asyncio.Lock:
        lock = self._locks.get(chip)
        if lock is None:
            lock = self._locks[chip] = asyncio.Lock()
        return lock

    def build_env(self, chip: str, user: Optional[BuildUser] = None) -> dict[str, str]:
        env = base_env(user)
        env["CARGO_HOME"] = _cargo_home()
        # Outranks the project's rust-toolchain.toml.
        env["RUSTUP_TOOLCHAIN"] = RUST_CHIPS.get(chip, {}).get("toolchain", RUST_TOOLCHAIN)
        env["RUSTUP_AUTO_INSTALL"] = "0"
        env["CARGO_TARGET_DIR"] = str(self.chip_dir(chip) / "target")
        env["CARGO_TERM_COLOR"] = "never"
        return env

    def prepare_dirs(self, chip: str, user: Optional[BuildUser]) -> None:
        """Root keeps the build root and the chip dir; the build user owns
        project/, target/ and out/ under it, and the cargo cache."""
        chip_dir = self.chip_dir(chip)
        _ensure_dir(self.build_root, user, owned=False)
        _ensure_dir(chip_dir, user, owned=False)
        for sub in ("project", "target", "out"):
            _ensure_dir(chip_dir / sub, user, owned=True)
        if user is not None:
            cargo_home = Path(_cargo_home())
            cargo_home.mkdir(parents=True, exist_ok=True)
            if cargo_home.lstat().st_uid != user.uid:
                # entrypoint.sh chowns an old root-owned cache at start;
                # an empty or new one is simply handed over here.
                if not any(cargo_home.iterdir()):
                    os.chown(cargo_home, user.uid, user.gid)
                else:
                    logger.warning("[rust] %s is not owned by %s; crate downloads "
                                   "will fail until it is (entrypoint.sh fixes it "
                                   "on container start)", cargo_home, user.name)

    def resolve_chip(self, board_fqbn: str, rust_chip: Optional[str]) -> tuple[Optional[str], Optional[str]]:
        if rust_chip:
            chip = rust_chip.strip().lower()
            if chip not in RUST_CHIPS:
                return None, (
                    f"rust_chip {rust_chip!r} is not supported; use one of "
                    f"{', '.join(sorted(RUST_CHIPS))}"
                )
            return chip, None
        chip = chip_for_board(board_fqbn)
        if chip not in RUST_CHIPS:
            return None, (
                f"Rust builds support ESP32-C3, ESP32-C6 and ESP32-S3 only; "
                f"board {board_fqbn!r} ({chip or 'not an ESP32'}) is not supported yet."
            )
        return chip, None

    async def _run(self, cmd: list[str], **kw) -> RunResult:
        return await asyncio.to_thread(run_group, cmd, **kw)

    async def compile(
        self,
        files: list[dict[str, str]],
        board_fqbn: str,
        *,
        rust_chip: Optional[str] = None,
        progress_callback: Optional[ProgressCallback] = None,
        cpu_nice: Optional[int] = None,
    ) -> dict:
        if not self.enabled:
            return _fail(
                "Rust builds are disabled on this server (set VELXIO_RUST_ENABLE=1; "
                "local installs only, the build runs project code).",
                kind="core_install_failed",
            )
        cargo, espflash = find_tool("cargo"), find_tool("espflash")
        if not cargo or not espflash:
            missing = ", ".join(n for n, p in (("cargo", cargo), ("espflash", espflash)) if not p)
            return _fail(f"Rust toolchain not found on this server ({missing}).",
                         kind="core_install_failed")
        chip, err = self.resolve_chip(board_fqbn, rust_chip)
        if err:
            return _fail(err, kind="compile_error")
        if not toolchain_present_for(chip):
            return _fail(
                f"The Xtensa Rust toolchain for {chip} (`{RUST_CHIPS[chip]['toolchain']}`, "
                f"with its GCC linker) is not installed on this server.",
                kind="core_install_failed",
            )
        try:
            project = validate_project_files(files)
        except RustPathError as exc:
            return _fail(str(exc), kind="compile_error")
        try:
            user = build_user()
        except BuildUserError as exc:
            return _fail(str(exc), kind="core_install_failed")

        async with self._lock(chip):
            # The budget starts here, not when the request arrived: a build
            # queued behind another one for the same chip is not charged for
            # the wait (review m8).
            deadline = _now() + BUILD_TIMEOUT_S
            return await self._compile_locked(
                project, chip, cargo, espflash, progress_callback, cpu_nice, deadline,
                user,
            )

    async def _compile_locked(
        self, project: ProjectFiles, chip: str, cargo: str, espflash: str,
        progress_callback: Optional[ProgressCallback], cpu_nice: Optional[int],
        deadline: float, user: Optional[BuildUser] = None,
    ) -> dict:
        spec = RUST_CHIPS[chip]
        triple = spec["triple"]
        chip_dir = self.chip_dir(chip)
        project_dir = chip_dir / "project"
        target_dir = chip_dir / "target"
        out_dir = chip_dir / "out"
        env = self.build_env(chip, user)
        notes: list[str] = []

        def emit(line: str) -> None:
            if progress_callback is not None:
                try:
                    progress_callback(line if line.endswith("\n") else line + "\n")
                except Exception:  # noqa: BLE001
                    pass

        def note(line: str) -> None:
            notes.append(line)
            emit(line)

        def budget(cap: Optional[float] = None) -> float:
            left = deadline - _now()
            return max(0.0, left if cap is None else min(cap, left))

        timeout_msg = f"Rust build timed out after {BUILD_TIMEOUT_S} s"

        # Disk guard, then the sources.
        if target_dir.is_dir() and not target_dir.is_symlink():
            size = await asyncio.to_thread(dir_size, target_dir)
            if size > TARGET_WIPE_BYTES:
                await asyncio.to_thread(shutil.rmtree, target_dir, True)
                note(f"note: the {chip} target dir passed 8 GB and was wiped (cold build)")
        try:
            await asyncio.to_thread(self.prepare_dirs, chip, user)
            await asyncio.to_thread(sync_workspace_as, user, project_dir, project.written)
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            logger.exception("[rust] workspace setup failed")
            return _fail(f"could not prepare the build workspace: {exc}", kind="unknown")
        run_kw: dict[str, Any] = {"nice": cpu_nice}
        if user is not None:
            run_kw["user"] = user

        tc_note = toolchain_note(project.written, chip)
        if tc_note:
            note(tc_note)

        locked = "Cargo.lock" in project.written

        # Which chip does the project build for?
        def meta_cmd(lock: bool) -> list[str]:
            cmd = [cargo, "metadata", "--format-version", "1", "--filter-platform", triple]
            return cmd + (["--locked"] if lock else [])

        if budget() <= 0:
            return _fail(timeout_msg, kind="unknown", stdout="".join(n + "\n" for n in notes))
        meta = await self._run(meta_cmd(locked), cwd=str(project_dir), env=env,
                               timeout=budget(METADATA_TIMEOUT_S), **run_kw)
        if meta.returncode != 0 and locked and not meta.timed_out and is_stale_lock(meta.stderr):
            locked = False
            note("note: Cargo.lock is out of date for Cargo.toml; resolving without --locked")
            meta = await self._run(meta_cmd(False), cwd=str(project_dir), env=env,
                                   timeout=budget(METADATA_TIMEOUT_S), **run_kw)
        if meta.timed_out:
            return _fail("cargo metadata timed out", kind="unknown", stdout="".join(n + "\n" for n in notes))
        if meta.returncode != 0:
            stderr = meta.stderr
            return _fail(
                "cargo could not read the project (see the log)",
                kind=classify_failure([], stderr),
                stdout="".join(n + "\n" for n in notes), stderr=stderr,
            )
        try:
            metadata = json.loads(meta.stdout)
        except ValueError:
            return _fail("cargo metadata returned unreadable output", kind="unknown",
                         stdout="".join(n + "\n" for n in notes), stderr=meta.stderr)

        feature_args: list[str] = []
        detected = esp_hal_chip(metadata)
        pkg = root_package(metadata) or {}
        if detected != chip:
            if chip in (pkg.get("features") or {}):
                features, dropped = chip_switch_features(pkg, chip)
                feature_args = ["--no-default-features", "--features", ",".join(features)]
                note(f"note: building with --no-default-features --features {','.join(features)}"
                     + (f" (the project defaults to {detected})" if detected else "")
                     + (f"; default features left out: {', '.join(dropped)}" if dropped else ""))
            elif detected is not None:
                return _fail(
                    f"project targets {detected}, board is {chip}. Add a `{chip}` "
                    f"feature to Cargo.toml (see the seed project) or pick a {detected} board.",
                    kind="compile_error", stdout="".join(n + "\n" for n in notes),
                )

        # Build.
        rendered: list[str] = []
        diagnostics: list[dict] = []
        error_msgs: list[dict] = []
        artifacts: list[dict] = []
        cargo_err_lines: list[str] = []

        def on_stdout(line: str) -> None:
            s = line.strip()
            if not s.startswith("{"):
                if s:
                    emit(line)
                return
            try:
                obj = json.loads(s)
            except ValueError:
                return
            reason = obj.get("reason")
            if reason == "compiler-message":
                msg = obj.get("message") or {}
                if not _is_reportable(msg):
                    return
                text = msg.get("rendered") or f"{msg.get('level')}: {msg.get('message')}\n"
                if not text.endswith("\n"):
                    text += "\n"
                rendered.append(text)
                diagnostics.append(diagnostic_from_message(msg, project_dir))
                if msg.get("level", "").startswith("error"):
                    error_msgs.append(msg)
                emit(text)
            elif reason == "compiler-artifact":
                artifacts.append(obj)

        def on_stderr(line: str) -> None:
            cargo_err_lines.append(line)
            emit(line)

        # Xtensa has no prebuilt core: without the project's own build-std
        # setting, build core and alloc from source.
        std_args: list[str] = []
        if (spec["toolchain"] == ESP_RUST_TOOLCHAIN
                and "build-std" not in project.written.get(".cargo/config.toml", "")):
            std_args = ["--config", 'unstable.build-std=["core","alloc"]']
            note("note: building core and alloc from source (-Z build-std) for Xtensa")

        def build_cmd(lock: bool) -> list[str]:
            cmd = [cargo, "build", "--release", "--target", triple]
            if lock:
                cmd.append("--locked")
            return cmd + std_args + feature_args + ["--message-format=json"]

        started = time.monotonic()
        res = await self._run(build_cmd(locked), cwd=str(project_dir), env=env,
                              timeout=budget(), on_stdout=on_stdout,
                              on_stderr=on_stderr, **run_kw)
        if (res.returncode != 0 and not res.timed_out and locked
                and is_stale_lock("".join(cargo_err_lines)) and not error_msgs
                and budget() > 0):
            locked = False
            note("note: Cargo.lock is out of date for Cargo.toml; building without --locked")
            rendered.clear(); diagnostics.clear(); error_msgs.clear()
            artifacts.clear(); cargo_err_lines.clear()
            res = await self._run(build_cmd(False), cwd=str(project_dir), env=env,
                                  timeout=budget(), on_stdout=on_stdout,
                                  on_stderr=on_stderr, **run_kw)
        logger.info("[rust] %s cargo build rc=%s in %.1fs", chip, res.returncode,
                    time.monotonic() - started)

        notes_text = "".join(n + "\n" for n in notes)
        cargo_err = "".join(cargo_err_lines)
        diag_text = "".join(rendered)

        if res.timed_out:
            return _fail(
                timeout_msg,
                kind="unknown", stdout=notes_text + cargo_err, stderr=diag_text,
                diagnostics=diagnostics,
            )
        if res.returncode != 0:
            n_err = len(error_msgs)
            if n_err:
                stdout, stderr = notes_text + cargo_err, diag_text
            else:
                head, tail = _split_tail(cargo_err)
                stdout, stderr = notes_text + head, diag_text + tail
            return _fail(
                f"cargo build failed ({n_err} error{'s' if n_err != 1 else ''})"
                if n_err else "cargo build failed",
                kind=classify_failure(error_msgs, cargo_err),
                stdout=stdout, stderr=stderr, diagnostics=diagnostics,
            )

        elf, elf_err = select_elf(artifacts, metadata)
        if elf_err:
            return _fail(elf_err, kind="compile_error", stdout=notes_text + cargo_err,
                         stderr=diag_text, diagnostics=diagnostics)

        # out/ belongs to the build user (espflash writes there as that
        # user); root reads the image back with read_regular_file.
        image_path = out_dir / "image.bin"
        try:
            image_path.unlink(missing_ok=True)
        except OSError:
            pass
        if budget() <= 0:
            return _fail(timeout_msg, kind="unknown", stdout=notes_text + cargo_err,
                         stderr=diag_text, diagnostics=diagnostics)
        flash = await self._run(
            [espflash, "save-image", "--chip", spec["espflash_chip"], "--merge",
             elf, str(image_path)],
            cwd=str(project_dir), env=env, timeout=budget(ESPFLASH_TIMEOUT_S),
            on_stdout=emit, on_stderr=emit, **run_kw,
        )
        stdout = notes_text + cargo_err + flash.stdout
        if flash.timed_out:
            return _fail(timeout_msg, kind="unknown", stdout=stdout,
                         stderr=diag_text + flash.stderr, diagnostics=diagnostics)
        raw_image = (read_regular_file(image_path, MAX_IMAGE_BYTES)
                     if flash.returncode == 0 else None)
        if raw_image is None:
            return _fail(
                "espflash save-image failed (is esp_app_desc!() missing?)",
                kind="compile_error", stdout=stdout,
                stderr=diag_text + flash.stderr, diagnostics=diagnostics,
            )
        # espflash logs its progress ("Image successfully saved!") on stderr.
        # On success that is not a diagnostic, and the editor paints stderr
        # red, so it goes with the other status output.
        stdout += flash.stderr
        image = trim_ff(raw_image)
        return {
            "success": True,
            "hex_content": None,
            "binary_content": base64.b64encode(image).decode("ascii"),
            "binary_type": "bin",
            "has_wifi": False,
            "stdout": stdout + (f"Merged image: {len(image)} bytes ({chip})\n"),
            "stderr": diag_text,
            "error": None,
            "error_kind": None,
            "diagnostics": diagnostics,
            "chip": chip,
            "cargo_lock": updated_lock(project_dir, project.written.get("Cargo.lock")),
        }


# ── ELF -> merged image (Upload firmware) ────────────────────────────────────

MAX_ELF_BYTES = 16 * 1024 * 1024
MAX_IMAGE_BYTES = 64 * 1024 * 1024   # a merged image is at most the flash size


def updated_lock(project_dir: Path, sent: Optional[str]) -> Optional[str]:
    """The Cargo.lock cargo left in the workspace, when it differs from the
    one the request sent (or none was sent), so the editor can store it and
    the next build is --locked again (review m1). None otherwise."""
    data = read_regular_file(project_dir / "Cargo.lock", MAX_LOCK_BYTES)
    if data is None:
        return None
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return None
    return None if text == sent else text


def elf_machine(data: bytes) -> Optional[int]:
    """e_machine of a 32-bit little-endian ELF, else None."""
    if len(data) < 52 or data[:4] != b"\x7fELF" or data[4] != 1 or data[5] != 1:
        return None
    return int.from_bytes(data[18:20], "little")


def check_esp_elf(data: bytes, chip: Optional[str] = None) -> Optional[str]:
    """None when `data` is a 32-bit little-endian ELF for an ESP32 Rust chip
    (RISC-V for the C3/C6, Xtensa for the S3), matching `chip` when given."""
    if len(data) < 52 or data[:4] != b"\x7fELF":
        return "not an ELF file"
    if data[4] != 1:
        return "not a 32-bit ELF (ESP32 images are ELF32)"
    if data[5] != 1:
        return "not a little-endian ELF"
    e_machine = int.from_bytes(data[18:20], "little")
    if e_machine not in _E_MACHINE_NAMES:
        return (f"not a RISC-V or Xtensa ELF (e_machine={e_machine}); only "
                f"ESP32-C3/C6/S3 ELFs are accepted")
    if chip is not None and chip in RUST_CHIPS and RUST_CHIPS[chip]["e_machine"] != e_machine:
        want = _E_MACHINE_NAMES[RUST_CHIPS[chip]["e_machine"]]
        return f"this is a {_E_MACHINE_NAMES[e_machine]} ELF; {chip} needs a {want} ELF"
    return None


def check_riscv_elf(data: bytes) -> Optional[str]:
    """None when `data` looks like a 32-bit little-endian RISC-V ELF."""
    problem = check_esp_elf(data)
    if problem is None and elf_machine(data) != 243:
        return (f"not a RISC-V ELF (e_machine={elf_machine(data)}); only "
                f"ESP32-C3/C6 ELFs are accepted")
    return problem


async def elf_to_image(data: bytes, chip: str) -> dict:
    """Run `espflash save-image --merge` on an uploaded ELF."""
    import tempfile

    espflash = find_tool("espflash")
    if not espflash:
        return {"success": False, "error": "espflash is not installed on this server",
                "unavailable": True, "stdout": "", "stderr": ""}
    spec = RUST_CHIPS[chip]
    try:
        user = build_user()
    except BuildUserError as exc:
        return {"success": False, "error": str(exc), "unavailable": True,
                "stdout": "", "stderr": ""}
    with tempfile.TemporaryDirectory(prefix="velxio-elf-") as tmp:
        elf_path = Path(tmp) / "firmware.elf"
        out_path = Path(tmp) / "image.bin"
        elf_path.write_bytes(data)
        if user is not None:
            # espflash parses an untrusted ELF: run it as the build user.
            os.chown(tmp, user.uid, user.gid)
            os.chown(elf_path, user.uid, user.gid)
        kw: dict[str, Any] = {"user": user} if user is not None else {}
        res = await asyncio.to_thread(
            run_group,
            [espflash, "save-image", "--chip", spec["espflash_chip"], "--merge",
             str(elf_path), str(out_path)],
            cwd=tmp, env=base_env(user), timeout=ESPFLASH_TIMEOUT_S, **kw,
        )
        raw = (read_regular_file(out_path, MAX_IMAGE_BYTES)
               if res.returncode == 0 and not res.timed_out else None)
        if raw is None:
            return {"success": False, "error": "espflash save-image failed",
                    "stdout": res.stdout, "stderr": res.stderr}
        image = trim_ff(raw)
    return {
        "success": True,
        "binary_content": base64.b64encode(image).decode("ascii"),
        "binary_type": "bin",
        "chip": chip,
        "size": len(image),
        "stdout": res.stdout + res.stderr,  # espflash's progress log is on stderr
        "stderr": "",
        "error": None,
    }


rust_compiler = RustCompiler()
