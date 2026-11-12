"""Rust (esp-hal, no_std) build lane for the RISC-V ESP32 boards.

The contract with the frontend lives in docs/rust-compile-contract.md; the
Phase 0 findings this module is built on (exact commands, environment, the
JSON message format) are in services/rust-template/PHASE0.md.

In short: the project arrives as files in the esp-generate 2.0 layout, is
synced into one persistent workspace per chip, built with
`cargo build --release --target <triple> --message-format=json`, and the ELF
is turned into a merged flash image by `espflash save-image --merge`. The
result has the same shape as the ESP-IDF lane, plus `diagnostics`.

Security: the build runs the project's build.rs and proc-macros as root in
the container. The lane is therefore off unless VELXIO_RUST_ENABLE=1, which
only the local docker-compose sets.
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
RUST_TEMPLATE_VERSION = "2026-11-12.1"

# Pinned toolchain (PHASE0.md). Every cargo / rustup subprocess carries it,
# otherwise a project's rust-toolchain.toml makes the rustup proxy
# auto-install whatever the file names.
RUST_TOOLCHAIN = "1.99.1"

# chip -> (target triple, espflash --chip)
RUST_CHIPS: dict[str, dict[str, str]] = {
    "esp32c3": {"triple": "riscv32imc-unknown-none-elf", "espflash_chip": "esp32c3"},
    "esp32c6": {"triple": "riscv32imac-unknown-none-elf", "espflash_chip": "esp32c6"},
}

# Every chip feature esp-hal knows, so a project for an unsupported chip is
# named in the mismatch error rather than reported as "no chip".
_ESP_HAL_CHIP_FEATURES = frozenset({
    "esp32", "esp32c2", "esp32c3", "esp32c5", "esp32c6", "esp32h2",
    "esp32p4", "esp32s2", "esp32s3",
})

BUILD_TIMEOUT_S = 720            # under the frontend's 900 s MAX_BUILD_DURATION_MS
METADATA_TIMEOUT_S = 300         # resolving a fresh index can take a while
ESPFLASH_TIMEOUT_S = 120
MAX_FILE_BYTES = 1024 * 1024     # D1: any file over 1 MB is rejected
TARGET_WIPE_BYTES = 8 * 1024 ** 3

# Never inherited, never set (D1). The config file's [build] rustflags are
# honoured because none of these is present.
_STRIPPED_ENV = ("RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CARGO_BUILD_RUSTFLAGS")

_STALE_LOCK_MARK = "needs to be updated but --locked was passed"

ProgressCallback = Callable[[str], None]


def _build_root() -> Path:
    return Path(os.environ.get("VELXIO_RUST_BUILD_ROOT", "/var/lib/velxio-build"))


def _cargo_home() -> str:
    return os.environ.get("VELXIO_CARGO_HOME", "/var/cache/cargo")


def _cargo_bin_dir() -> str:
    return os.environ.get("VELXIO_CARGO_BIN", "/root/.cargo/bin")


def _search_path() -> str:
    path = os.environ.get("PATH", "")
    extra = _cargo_bin_dir()
    return f"{path}{os.pathsep}{extra}" if path else extra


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
    for f in files:
        name = f.get("name", "")
        content = f.get("content", "")
        if not isinstance(content, str):
            raise RustPathError(f"file content must be text: {name!r}")
        kind = classify_path(name)
        if len(content.encode("utf-8")) > MAX_FILE_BYTES:
            raise RustPathError(f"{name} is over the 1 MB per-file limit")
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
    """
    project_dir.mkdir(parents=True, exist_ok=True)
    for root, dirs, names in os.walk(project_dir, topdown=False, followlinks=False):
        root_path = Path(root)
        for name in names:
            p = root_path / name
            rel = p.relative_to(project_dir).as_posix()
            if p.is_symlink() or rel not in written:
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


def toolchain_note(written: dict[str, str]) -> Optional[str]:
    """One stdout note when the toolchain file asks for another toolchain."""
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
        if channel and channel not in ("stable", RUST_TOOLCHAIN):
            return (
                f"note: {name} asks for `{channel}`; Velxio builds with Rust "
                f"{RUST_TOOLCHAIN} (the file's channel and components are not used)"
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


def _preexec(nice: Optional[int]):
    if not nice or os.name == "nt":
        return None

    def _apply() -> None:
        try:
            os.nice(int(nice))
        except OSError:
            pass
    return _apply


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
) -> RunResult:
    """Run `cmd` in its own process group, streaming lines to the callbacks.

    `_run_with_streaming` in espidf_compiler only kills the parent on
    timeout; cargo leaves rustc, build scripts and the linker behind, so this
    kills the whole group instead (and once more after a normal exit, so a
    stray grandchild cannot hold the pipes open).
    """
    kwargs: dict[str, Any] = dict(
        cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, encoding="utf-8", errors="replace", bufsize=1,
    )
    if os.name != "nt":
        kwargs["start_new_session"] = True
        pre = _preexec(nice)
        if pre is not None:
            kwargs["preexec_fn"] = pre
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
    return None, f"several binaries ({names}); set `default-run` in Cargo.toml's [package]"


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

    def build_env(self, chip: str) -> dict[str, str]:
        env = {k: v for k, v in os.environ.items() if k not in _STRIPPED_ENV}
        env["PATH"] = _search_path()
        if "RUSTUP_HOME" not in env and os.path.isdir("/root/.rustup"):
            env["RUSTUP_HOME"] = "/root/.rustup"  # the image's layout
        env["CARGO_HOME"] = _cargo_home()
        env["RUSTUP_TOOLCHAIN"] = RUST_TOOLCHAIN
        env["RUSTUP_AUTO_INSTALL"] = "0"
        env["CARGO_TARGET_DIR"] = str(self.chip_dir(chip) / "target")
        env["CARGO_TERM_COLOR"] = "never"
        return env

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
                f"Rust builds support ESP32-C3 and ESP32-C6 only; "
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
        try:
            project = validate_project_files(files)
        except RustPathError as exc:
            return _fail(str(exc), kind="compile_error")

        async with self._lock(chip):
            return await self._compile_locked(
                project, chip, cargo, espflash, progress_callback, cpu_nice,
            )

    async def _compile_locked(
        self, project: ProjectFiles, chip: str, cargo: str, espflash: str,
        progress_callback: Optional[ProgressCallback], cpu_nice: Optional[int],
    ) -> dict:
        spec = RUST_CHIPS[chip]
        triple = spec["triple"]
        chip_dir = self.chip_dir(chip)
        project_dir = chip_dir / "project"
        target_dir = chip_dir / "target"
        env = self.build_env(chip)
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

        # Disk guard, then the sources.
        if target_dir.is_dir():
            size = await asyncio.to_thread(dir_size, target_dir)
            if size > TARGET_WIPE_BYTES:
                await asyncio.to_thread(shutil.rmtree, target_dir, True)
                note(f"note: the {chip} target dir passed 8 GB and was wiped (cold build)")
        await asyncio.to_thread(sync_workspace, project_dir, project.written)

        tc_note = toolchain_note(project.written)
        if tc_note:
            note(tc_note)

        locked = "Cargo.lock" in project.written

        # Which chip does the project build for?
        def meta_cmd(lock: bool) -> list[str]:
            cmd = [cargo, "metadata", "--format-version", "1", "--filter-platform", triple]
            return cmd + (["--locked"] if lock else [])

        meta = await self._run(meta_cmd(locked), cwd=str(project_dir), env=env,
                               timeout=METADATA_TIMEOUT_S, nice=cpu_nice)
        if meta.returncode != 0 and locked and _STALE_LOCK_MARK in meta.stderr:
            locked = False
            note("note: Cargo.lock is out of date for Cargo.toml; resolving without --locked")
            meta = await self._run(meta_cmd(False), cwd=str(project_dir), env=env,
                                   timeout=METADATA_TIMEOUT_S, nice=cpu_nice)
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
                feature_args = ["--no-default-features", "--features", chip]
                note(f"note: building with --no-default-features --features {chip}"
                     + (f" (the project defaults to {detected})" if detected else ""))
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

        def build_cmd(lock: bool) -> list[str]:
            cmd = [cargo, "build", "--release", "--target", triple]
            if lock:
                cmd.append("--locked")
            return cmd + feature_args + ["--message-format=json"]

        started = time.monotonic()
        res = await self._run(build_cmd(locked), cwd=str(project_dir), env=env,
                              timeout=BUILD_TIMEOUT_S, on_stdout=on_stdout,
                              on_stderr=on_stderr, nice=cpu_nice)
        if (res.returncode != 0 and not res.timed_out and locked
                and _STALE_LOCK_MARK in "".join(cargo_err_lines) and not error_msgs):
            locked = False
            note("note: Cargo.lock is out of date for Cargo.toml; building without --locked")
            rendered.clear(); diagnostics.clear(); error_msgs.clear()
            artifacts.clear(); cargo_err_lines.clear()
            res = await self._run(build_cmd(False), cwd=str(project_dir), env=env,
                                  timeout=BUILD_TIMEOUT_S, on_stdout=on_stdout,
                                  on_stderr=on_stderr, nice=cpu_nice)
        logger.info("[rust] %s cargo build rc=%s in %.1fs", chip, res.returncode,
                    time.monotonic() - started)

        notes_text = "".join(n + "\n" for n in notes)
        cargo_err = "".join(cargo_err_lines)
        diag_text = "".join(rendered)

        if res.timed_out:
            return _fail(
                f"Rust build timed out after {BUILD_TIMEOUT_S} s",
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

        image_path = chip_dir / "image.bin"
        image_path.unlink(missing_ok=True)
        flash = await self._run(
            [espflash, "save-image", "--chip", spec["espflash_chip"], "--merge",
             elf, str(image_path)],
            cwd=str(project_dir), env=env, timeout=ESPFLASH_TIMEOUT_S,
            on_stdout=emit, on_stderr=emit, nice=cpu_nice,
        )
        stdout = notes_text + cargo_err + flash.stdout
        if flash.returncode != 0 or flash.timed_out or not image_path.is_file():
            return _fail(
                "espflash save-image failed (is esp_app_desc!() missing?)",
                kind="compile_error", stdout=stdout,
                stderr=diag_text + flash.stderr, diagnostics=diagnostics,
            )
        image = trim_ff(image_path.read_bytes())
        return {
            "success": True,
            "hex_content": None,
            "binary_content": base64.b64encode(image).decode("ascii"),
            "binary_type": "bin",
            "has_wifi": False,
            "stdout": stdout + (f"Merged image: {len(image)} bytes ({chip})\n"),
            "stderr": diag_text + flash.stderr,
            "error": None,
            "error_kind": None,
            "diagnostics": diagnostics,
            "chip": chip,
        }


# ── ELF -> merged image (Upload firmware) ────────────────────────────────────

MAX_ELF_BYTES = 16 * 1024 * 1024


def check_riscv_elf(data: bytes) -> Optional[str]:
    """None when `data` looks like a 32-bit little-endian RISC-V ELF."""
    if len(data) < 52 or data[:4] != b"\x7fELF":
        return "not an ELF file"
    if data[4] != 1:
        return "not a 32-bit ELF (ESP32-C3/C6 images are ELF32)"
    if data[5] != 1:
        return "not a little-endian ELF"
    e_machine = int.from_bytes(data[18:20], "little")
    if e_machine != 243:
        return f"not a RISC-V ELF (e_machine={e_machine}); only ESP32-C3/C6 ELFs are accepted"
    return None


async def elf_to_image(data: bytes, chip: str) -> dict:
    """Run `espflash save-image --merge` on an uploaded ELF."""
    import tempfile

    espflash = find_tool("espflash")
    if not espflash:
        return {"success": False, "error": "espflash is not installed on this server",
                "unavailable": True, "stdout": "", "stderr": ""}
    spec = RUST_CHIPS[chip]
    with tempfile.TemporaryDirectory(prefix="velxio-elf-") as tmp:
        elf_path = Path(tmp) / "firmware.elf"
        out_path = Path(tmp) / "image.bin"
        elf_path.write_bytes(data)
        env = {k: v for k, v in os.environ.items() if k not in _STRIPPED_ENV}
        env["PATH"] = _search_path()
        res = await asyncio.to_thread(
            run_group,
            [espflash, "save-image", "--chip", spec["espflash_chip"], "--merge",
             str(elf_path), str(out_path)],
            cwd=tmp, env=env, timeout=ESPFLASH_TIMEOUT_S,
        )
        if res.returncode != 0 or res.timed_out or not out_path.is_file():
            return {"success": False, "error": "espflash save-image failed",
                    "stdout": res.stdout, "stderr": res.stderr}
        image = trim_ff(out_path.read_bytes())
    return {
        "success": True,
        "binary_content": base64.b64encode(image).decode("ascii"),
        "binary_type": "bin",
        "chip": chip,
        "size": len(image),
        "stdout": res.stdout,
        "stderr": res.stderr,
        "error": None,
    }


rust_compiler = RustCompiler()
