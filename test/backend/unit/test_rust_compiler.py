"""The Rust (esp-hal) build lane: backend/app/services/rust_compiler.py.

Contract: docs/rust-compile-contract.md. Phase 0 facts the mocks reproduce
(message shapes, stdout/stderr split): services/rust-template/PHASE0.md.

Nothing here needs cargo or espflash: the subprocess runner is mocked, and
the build root is a temp dir.

Run from the repo root:
    python -m pytest test/backend/unit/test_rust_compiler.py -v
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent.parent.parent / "backend"))

from app.services import rust_compiler as rc  # noqa: E402
from app.api.routes import compile as compile_module  # noqa: E402
from app.api.routes.compile import CompileRequest, CompileResponse  # noqa: E402

TEMPLATE_DIR = Path(rc.__file__).parent / "rust-template"

ROOT_ID = "path+file:///var/lib/velxio-build/rust-esp32c3/project#velxio_rust@0.1.0"
HAL_ID = "registry+https://github.com/rust-lang/crates.io-index#esp-hal@1.2.2"

CARGO_TOML = '[package]\nname = "velxio_rust"\nversion = "0.1.0"\n'
MAIN_RS = "#![no_std]\n#![no_main]\nfn main() {}\n"


def run(coro):
    return asyncio.run(coro)


def make_metadata(*, hal_chip="esp32c3", root_features=("esp32c3", "esp32c6"),
                  default_run=None, name="velxio_rust", with_hal=True):
    packages = [{
        "id": ROOT_ID, "name": name, "default_run": default_run,
        "features": {**{f: [] for f in root_features}, "default": [root_features[0]] if root_features else []},
    }]
    nodes = [{"id": ROOT_ID, "features": ["default"]}]
    if with_hal:
        packages.append({"id": HAL_ID, "name": "esp-hal", "features": {}})
        nodes.append({"id": HAL_ID, "features": [hal_chip, "unstable"] if hal_chip else ["unstable"]})
    return {
        "packages": packages,
        "workspace_members": [ROOT_ID],
        "resolve": {"root": ROOT_ID, "nodes": nodes},
    }


def artifact(name="velxio_rust", exe="/t/riscv32imc-unknown-none-elf/release/velxio_rust",
             kind=("bin",), package_id=ROOT_ID):
    return {
        "reason": "compiler-artifact", "package_id": package_id,
        "target": {"name": name, "kind": list(kind)}, "executable": exe, "fresh": False,
    }


def compiler_message(level="error", message="mismatched types", code="E0308",
                     file="src/bin/main.rs", line=53, col=20, end_col=26,
                     rendered=None, spans=None):
    if spans is None:
        spans = [{
            "file_name": file, "line_start": line, "line_end": line,
            "column_start": col, "column_end": end_col, "is_primary": True,
            "expansion": None,
        }]
    return {
        "reason": "compiler-message", "package_id": ROOT_ID,
        "message": {
            "level": level, "message": message,
            "code": {"code": code, "explanation": None} if code else None,
            "spans": spans,
            "rendered": rendered if rendered is not None else
            f"{level}[{code}]: {message}\n  --> {file}:{line}:{col}\n",
            "children": [],
        },
    }


# What cargo 1.99.1 (and any cargo >= 1.95) prints for `--locked` against a
# lock that Cargo.toml has outgrown. Both `cargo metadata` and `cargo build`.
STALE_LOCK_1_99 = (
    "error: cannot update the lock file /var/lib/velxio-build/rust-esp32c3/project/Cargo.lock "
    "because --locked was passed to prevent this\n"
    "help: to generate the lock file without accessing the network, remove the --locked flag "
    "and use --offline instead.\n"
)
ESPFLASH_STDERR = "[2026-11-12T10:00:00Z INFO ] Image successfully saved!\n"


class FakeClock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class FakeRunner:
    """Stands in for run_group: answers metadata / build / save-image."""

    def __init__(self, *, metadata=None, build_stdout=None, build_stderr=None,
                 build_rc=0, metadata_rc=0, metadata_stderr="", image=None,
                 espflash_rc=0, build_timed_out=False, stale_lock_once=False,
                 build_stale_lock_once=False, clock=None, cost=None):
        self.calls: list[dict] = []
        self.build_stale_lock_once = build_stale_lock_once
        self.clock = clock
        self.cost = cost or {}
        self.metadata = metadata if metadata is not None else make_metadata()
        self.build_stdout = build_stdout if build_stdout is not None else [
            json.dumps(artifact()),
            json.dumps({"reason": "build-finished", "success": True}),
        ]
        self.build_stderr = build_stderr if build_stderr is not None else [
            "   Compiling velxio_rust v0.1.0 (/p)\n",
            "    Finished `release` profile [optimized + debuginfo] target(s) in 0.81s\n",
        ]
        self.build_rc = build_rc
        self.metadata_rc = metadata_rc
        self.metadata_stderr = metadata_stderr
        self.image = image if image is not None else b"\xe9\x03\x02\x20" + b"\x00" * 60 + b"\xff" * 4096
        self.espflash_rc = espflash_rc
        self.build_timed_out = build_timed_out
        self.stale_lock_once = stale_lock_once

    def __call__(self, cmd, *, cwd, env, timeout, on_stdout=None, on_stderr=None, nice=None):
        self.calls.append({"cmd": list(cmd), "cwd": cwd, "env": dict(env), "timeout": timeout})
        sub = cmd[1]
        if self.clock is not None:
            self.clock.t += self.cost.get(sub, 0)
        if sub == "metadata":
            if self.stale_lock_once and "--locked" in cmd:
                return rc.RunResult(101, "", STALE_LOCK_1_99)
        if sub == "build" and self.build_stale_lock_once and "--locked" in cmd:
            if on_stderr:
                on_stderr(STALE_LOCK_1_99)
            return rc.RunResult(101, "", STALE_LOCK_1_99)
        if sub == "metadata":
            return rc.RunResult(self.metadata_rc, json.dumps(self.metadata) if self.metadata_rc == 0 else "",
                                self.metadata_stderr)
        if sub == "build":
            for line in self.build_stdout:
                if on_stdout:
                    on_stdout(line + "\n")
            for line in self.build_stderr:
                if on_stderr:
                    on_stderr(line)
            return rc.RunResult(self.build_rc if not self.build_timed_out else -9,
                                "\n".join(self.build_stdout), "".join(self.build_stderr),
                                timed_out=self.build_timed_out)
        if sub == "save-image":
            if self.espflash_rc == 0:
                Path(cmd[-1]).write_bytes(self.image)
                if on_stdout:
                    on_stdout("App/part. size: 91,968/4,128,768 bytes, 2.23%\n")
                if on_stderr:
                    on_stderr(ESPFLASH_STDERR)
                return rc.RunResult(0, "App/part. size: 91,968/4,128,768 bytes, 2.23%\n", ESPFLASH_STDERR)
            return rc.RunResult(1, "", "Error: espflash::app_desc_missing\n")
        raise AssertionError(f"unexpected command {cmd}")

    def by(self, sub):
        return [c for c in self.calls if c["cmd"][1] == sub]


def project(**extra):
    files = [
        {"name": "src/bin/main.rs", "content": MAIN_RS},
        {"name": "Cargo.toml", "content": CARGO_TOML},
        {"name": "Cargo.lock", "content": "# lock\n"},
    ]
    for name, content in extra.items():
        files.append({"name": name, "content": content})
    return files


class CompilerCase(unittest.TestCase):
    """A RustCompiler on a temp build root, enabled, tools 'found'."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.compiler = rc.RustCompiler(build_root=self.root)
        self._patches = [
            mock.patch.dict(os.environ, {"VELXIO_RUST_ENABLE": "1"}),
            mock.patch.object(rc, "find_tool", side_effect=lambda n: f"/fake/bin/{n}"),
        ]
        for p in self._patches:
            p.start()

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()
        self._tmp.cleanup()

    def build(self, runner, files=None, board="esp32:esp32:esp32c3", **kw):
        with mock.patch.object(rc, "run_group", runner):
            return run(self.compiler.compile(files or project(), board, **kw))


# ── Gate and chip ────────────────────────────────────────────────────────────

class GateTests(unittest.TestCase):
    def test_disabled_without_the_env_flag(self):
        c = rc.RustCompiler(build_root=Path(tempfile.gettempdir()))
        with mock.patch.dict(os.environ, {"VELXIO_RUST_ENABLE": ""}), \
                mock.patch.object(rc, "find_tool", return_value="/x/cargo"):
            self.assertFalse(c.available)
            res = run(c.compile(project(), "esp32:esp32:esp32c3"))
        self.assertFalse(res["success"])
        self.assertIn("disabled", res["error"])
        self.assertEqual(res["error_kind"], "core_install_failed")

    def test_enabled_but_tools_missing(self):
        c = rc.RustCompiler(build_root=Path(tempfile.gettempdir()))
        with mock.patch.dict(os.environ, {"VELXIO_RUST_ENABLE": "1"}), \
                mock.patch.object(rc, "find_tool", side_effect=lambda n: None if n == "espflash" else "/x/cargo"):
            self.assertFalse(c.available)
            res = run(c.compile(project(), "esp32:esp32:esp32c3"))
        self.assertIn("espflash", res["error"])
        self.assertNotIn("cargo,", res["error"])
        self.assertEqual(res["error_kind"], "core_install_failed")

    def test_available_when_flag_and_tools(self):
        c = rc.RustCompiler()
        with mock.patch.dict(os.environ, {"VELXIO_RUST_ENABLE": "1"}), \
                mock.patch.object(rc, "find_tool", return_value="/x/tool"):
            self.assertTrue(c.available)

    def test_flag_must_be_exactly_one(self):
        with mock.patch.dict(os.environ, {"VELXIO_RUST_ENABLE": "true"}):
            self.assertFalse(rc.RustCompiler().enabled)


class ChipTests(unittest.TestCase):
    def setUp(self):
        self.c = rc.RustCompiler()

    def test_board_chips(self):
        self.assertEqual(self.c.resolve_chip("esp32:esp32:esp32c3", None), ("esp32c3", None))
        self.assertEqual(self.c.resolve_chip("esp32:esp32:XIAO_ESP32C3", None), ("esp32c3", None))
        self.assertEqual(self.c.resolve_chip("esp32:esp32:esp32c6", None), ("esp32c6", None))

    def test_unsupported_board_is_named(self):
        chip, err = self.c.resolve_chip("esp32:esp32:esp32", None)
        self.assertIsNone(chip)
        self.assertIn("not supported yet", err)
        chip, err = self.c.resolve_chip("esp32:esp32:esp32s2", None)
        self.assertIsNone(chip)
        self.assertIn("esp32s2", err)

    def test_s3_boards_resolve(self):
        for fqbn in ("esp32:esp32:esp32s3", "esp32:esp32:XIAO_ESP32S3",
                     "esp32:esp32:nano_nora"):
            self.assertEqual(self.c.resolve_chip(fqbn, None), ("esp32s3", None), fqbn)

    def test_rust_chip_overrides_the_board(self):
        self.assertEqual(self.c.resolve_chip("esp32:esp32:XIAO_ESP32C3", "esp32c6"), ("esp32c6", None))
        self.assertEqual(self.c.resolve_chip("esp32:esp32:esp32c3", "ESP32C6"), ("esp32c6", None))
        self.assertEqual(self.c.resolve_chip("esp32:esp32:esp32c3", "esp32s3"), ("esp32s3", None))

    def test_unknown_rust_chip(self):
        chip, err = self.c.resolve_chip("esp32:esp32:esp32c3", "esp32s2")
        self.assertIsNone(chip)
        self.assertIn("esp32s2", err)

    def test_chip_table(self):
        self.assertEqual(rc.RUST_CHIPS["esp32c3"]["triple"], "riscv32imc-unknown-none-elf")
        self.assertEqual(rc.RUST_CHIPS["esp32c6"]["triple"], "riscv32imac-unknown-none-elf")
        s3 = rc.RUST_CHIPS["esp32s3"]
        self.assertEqual((s3["triple"], s3["toolchain"], s3["e_machine"]),
                         ("xtensa-esp32s3-none-elf", "esp", 94))
        for chip in ("esp32c3", "esp32c6"):
            self.assertEqual(rc.RUST_CHIPS[chip]["toolchain"], rc.RUST_TOOLCHAIN)
            self.assertEqual(rc.RUST_CHIPS[chip]["e_machine"], 243)

    def test_s3_builds_with_the_esp_toolchain(self):
        self.assertEqual(self.c.build_env("esp32s3")["RUSTUP_TOOLCHAIN"], "esp")
        self.assertEqual(self.c.build_env("esp32c6")["RUSTUP_TOOLCHAIN"], rc.RUST_TOOLCHAIN)

    def test_toolchain_present_for(self):
        self.assertTrue(rc.toolchain_present_for("esp32c3"))
        self.assertFalse(rc.toolchain_present_for("esp32"))
        with tempfile.TemporaryDirectory() as home:
            with mock.patch.dict(os.environ, {"RUSTUP_HOME": home}):
                self.assertFalse(rc.toolchain_present_for("esp32s3"))
                os.makedirs(os.path.join(home, "toolchains", "esp"))
                with mock.patch.object(rc, "find_tool", return_value=None):
                    self.assertFalse(rc.toolchain_present_for("esp32s3"))   # no GCC
                with mock.patch.object(rc, "find_tool", return_value="/x/gcc"):
                    self.assertTrue(rc.toolchain_present_for("esp32s3"))

    def test_s3_toolchain_note_accepts_esp_channel(self):
        written = {"rust-toolchain.toml": '[toolchain]\nchannel = "esp"\n'}
        self.assertIsNone(rc.toolchain_note(written, "esp32s3"))
        self.assertIn("esp", rc.toolchain_note(written, "esp32c3"))


# ── Paths (D1) ───────────────────────────────────────────────────────────────

class PathRuleTests(unittest.TestCase):
    def assertRejected(self, name, fragment=None):
        with self.assertRaises(rc.RustPathError) as cm:
            rc.classify_path(name)
        if fragment:
            self.assertIn(fragment, str(cm.exception))

    def test_written(self):
        for name in (
            "Cargo.toml", "Cargo.lock", "build.rs", "src/main.rs", "src/lib.rs",
            "src/bin/main.rs", "src/deep/er/mod.rs", ".cargo/config.toml",
            ".cargo/esp-config.toml", "rust-toolchain.toml", "rust-toolchain",
            "memory.x", "link.ld", "ld/custom.x", ".clippy.toml", "rustfmt.toml",
            "crates/foo/Cargo.toml", "crates/foo/src/lib.rs", "assets/logo.bin",
        ):
            self.assertEqual(rc.classify_path(name), "written", name)

    def test_inert(self):
        for name in (
            "wokwi.toml", "diagram.json", "README.md", "README", ".gitignore",
            "src/.gitignore", ".vscode/settings.json", ".github/workflows/ci.yml",
        ):
            self.assertEqual(rc.classify_path(name), "inert", name)

    def test_rejected_unsafe_spellings(self):
        self.assertRejected("/etc/passwd", "absolute")
        self.assertRejected("C:/x.rs", "absolute")
        self.assertRejected("src/../../x.rs", "..")
        self.assertRejected("..", "..")
        self.assertRejected("src\\main.rs", "separator")
        self.assertRejected("src//main.rs")
        self.assertRejected("./src/main.rs")
        self.assertRejected("src/main.rs/")
        self.assertRejected("~/x.rs")
        self.assertRejected("src/a\x00b.rs")
        self.assertRejected("")

    def test_rejected_dirs(self):
        self.assertRejected("target/release/x", "target")
        self.assertRejected("target")
        self.assertRejected(".git/config", ".git")
        self.assertRejected("crates/foo/.git/HEAD", ".git")

    def test_cargo_dir_rules(self):
        self.assertRejected(".cargo/config", "config.toml")
        self.assertRejected(".cargo/sub/config.toml", ".cargo")
        self.assertRejected(".cargo/credentials", ".cargo")
        self.assertRejected("crates/foo/.cargo/config.toml", ".cargo")
        self.assertRejected(".cargo/registry/x.toml")

    def test_size_cap(self):
        ok = [{"name": "Cargo.toml", "content": "a" * rc.MAX_FILE_BYTES}]
        rc.validate_project_files(ok)
        big = [{"name": "Cargo.toml", "content": CARGO_TOML},
               {"name": "src/main.rs", "content": "a" * (rc.MAX_FILE_BYTES + 1)}]
        with self.assertRaises(rc.RustPathError) as cm:
            rc.validate_project_files(big)
        self.assertIn("1 MB", str(cm.exception))

    def test_size_cap_counts_utf8_bytes(self):
        # 'é' is two bytes: 600k of them is 1.2 MB though only 600k characters.
        files = [{"name": "Cargo.toml", "content": CARGO_TOML},
                 {"name": "src/main.rs", "content": "é" * 600_000}]
        with self.assertRaises(rc.RustPathError):
            rc.validate_project_files(files)

    def test_size_cap_applies_to_inert_files_too(self):
        files = [{"name": "Cargo.toml", "content": CARGO_TOML},
                 {"name": "diagram.json", "content": "x" * (rc.MAX_FILE_BYTES + 1)}]
        with self.assertRaises(rc.RustPathError):
            rc.validate_project_files(files)

    def test_cargo_toml_required(self):
        with self.assertRaises(rc.RustPathError) as cm:
            rc.validate_project_files([{"name": "src/main.rs", "content": MAIN_RS}])
        self.assertIn("Cargo.toml", str(cm.exception))

    def test_split(self):
        pf = rc.validate_project_files(project(**{"wokwi.toml": "x", "README.md": "y"}))
        self.assertEqual(sorted(pf.written), ["Cargo.lock", "Cargo.toml", "src/bin/main.rs"])
        self.assertEqual(sorted(pf.inert), ["README.md", "wokwi.toml"])

    def test_duplicate(self):
        with self.assertRaises(rc.RustPathError):
            rc.validate_project_files(project() + [{"name": "Cargo.toml", "content": "x"}])

    def test_the_seed_template_is_accepted_whole(self):
        # Every file the frontend seeds must pass, or the seed cannot compile.
        files = []
        for p in sorted(TEMPLATE_DIR.rglob("*")):
            if p.is_file() and p.name != "PHASE0.md":
                files.append({"name": p.relative_to(TEMPLATE_DIR).as_posix(),
                              "content": p.read_text(encoding="utf-8")})
        self.assertGreater(len(files), 8)
        pf = rc.validate_project_files(files)
        for must in ("Cargo.toml", "Cargo.lock", "build.rs", "rust-toolchain.toml",
                     ".cargo/config.toml", ".cargo/esp-config.toml", "src/bin/main.rs",
                     "src/lib.rs", "src/pins.rs"):
            self.assertIn(must, pf.written)
        self.assertIn(".gitignore", pf.inert)
        # The seed's toolchain file names the pinned toolchain: no note.
        self.assertIsNone(rc.toolchain_note(pf.written))

    def test_route_rejects_traversal_before_the_lane(self):
        # SketchFile's validator already refuses these for every lane.
        with self.assertRaises(Exception):
            CompileRequest(files=[{"name": "../x.rs", "content": ""}], language="rust")


class WorkspaceSyncTests(unittest.TestCase):
    def test_writes_deletes_and_keeps_mtimes(self):
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "project"
            rc.sync_workspace(proj, {"Cargo.toml": "a", "src/main.rs": "m", "src/old.rs": "o"})
            old = time.time() - 3600
            os.utime(proj / "Cargo.toml", (old, old))
            rc.sync_workspace(proj, {"Cargo.toml": "a", "src/main.rs": "m2"})
            self.assertFalse((proj / "src/old.rs").exists())
            self.assertEqual((proj / "src/main.rs").read_text(), "m2")
            self.assertAlmostEqual((proj / "Cargo.toml").stat().st_mtime, old, delta=1)

    def test_stray_files_are_removed(self):
        # (A cargo-generated Cargo.lock is the one exception: KeepGeneratedLockTests.)
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "project"
            rc.sync_workspace(proj, {"Cargo.toml": "a"})
            (proj / "stray").mkdir()
            (proj / "stray" / "f").write_text("x")
            (proj / "build-output.txt").write_text("x")
            rc.sync_workspace(proj, {"Cargo.toml": "a"})
            self.assertFalse((proj / "stray").exists())
            self.assertFalse((proj / "build-output.txt").exists())

    def test_bytes_are_written_verbatim(self):
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "project"
            rc.sync_workspace(proj, {"Cargo.toml": "a\nb\n"})
            self.assertEqual((proj / "Cargo.toml").read_bytes(), b"a\nb\n")

    @unittest.skipIf(os.name == "nt", "symlinks need privileges on Windows")
    def test_planted_symlinks_are_removed(self):
        with tempfile.TemporaryDirectory() as d:
            outside = Path(d) / "outside"
            outside.mkdir()
            proj = Path(d) / "project"
            rc.sync_workspace(proj, {"Cargo.toml": "a"})
            os.symlink(outside, proj / "src")
            rc.sync_workspace(proj, {"Cargo.toml": "a", "src/main.rs": "m"})
            self.assertFalse((proj / "src").is_symlink())
            self.assertEqual(list(outside.iterdir()), [])


class ToolchainNoteTests(unittest.TestCase):
    def test_pinned_and_stable_are_quiet(self):
        for ch in ("1.99.1", "stable"):
            self.assertIsNone(rc.toolchain_note({"rust-toolchain.toml": f'[toolchain]\nchannel = "{ch}"\n'}))

    def test_other_channel_gets_one_note(self):
        note = rc.toolchain_note({"rust-toolchain.toml": '[toolchain]\nchannel = "nightly-2026-10-01"\n'})
        self.assertIn("nightly-2026-10-01", note)
        self.assertIn("1.99.1", note)
        self.assertEqual(note.count("\n"), 0)

    def test_legacy_plain_file(self):
        self.assertIn("nightly", rc.toolchain_note({"rust-toolchain": "nightly\n"}))

    def test_no_file(self):
        self.assertIsNone(rc.toolchain_note({"Cargo.toml": ""}))


# ── The build ────────────────────────────────────────────────────────────────

class CommandAndEnvTests(CompilerCase):
    def test_successful_build_shape(self):
        runner = FakeRunner()
        res = self.build(runner)
        self.assertTrue(res["success"], res)
        self.assertEqual(res["binary_type"], "bin")
        self.assertIs(res["has_wifi"], False)
        image = base64.b64decode(res["binary_content"])
        self.assertEqual(image, runner.image.rstrip(b"\xff"))
        self.assertFalse(image.endswith(b"\xff"))
        self.assertEqual(res["diagnostics"], [])
        self.assertIsNone(res["error_kind"])
        self.assertIn("Compiling velxio_rust", res["stdout"])
        self.assertIn("Finished", res["stdout"])
        self.assertNotIn('"reason"', res["stdout"])
        self.assertEqual(res["stderr"], "")

    def test_build_command_line(self):
        runner = FakeRunner()
        self.build(runner)
        (build,) = runner.by("build")
        cmd = build["cmd"]
        self.assertEqual(cmd[:3], ["/fake/bin/cargo", "build", "--release"])
        self.assertIn("--target", cmd)
        self.assertEqual(cmd[cmd.index("--target") + 1], "riscv32imc-unknown-none-elf")
        self.assertIn("--locked", cmd)
        self.assertIn("--message-format=json", cmd)
        self.assertNotIn("--no-default-features", cmd)
        self.assertAlmostEqual(build["timeout"], 720, delta=5)  # whole-build budget
        self.assertEqual(Path(build["cwd"]), self.root / "rust-esp32c3" / "project")

    def test_no_lock_no_locked(self):
        runner = FakeRunner()
        files = [f for f in project() if f["name"] != "Cargo.lock"]
        self.build(runner, files)
        self.assertNotIn("--locked", runner.by("build")[0]["cmd"])
        self.assertNotIn("--locked", runner.by("metadata")[0]["cmd"])

    def test_environment_on_every_subprocess(self):
        runner = FakeRunner()
        hostile = {"RUSTFLAGS": "-C evil", "CARGO_ENCODED_RUSTFLAGS": "x", "CARGO_BUILD_RUSTFLAGS": "y"}
        with mock.patch.dict(os.environ, hostile):
            self.build(runner)
        self.assertEqual(len(runner.calls), 3)
        for call in runner.calls:
            env = call["env"]
            self.assertEqual(env["RUSTUP_TOOLCHAIN"], "1.99.1")
            self.assertEqual(env["RUSTUP_AUTO_INSTALL"], "0")
            self.assertEqual(env["CARGO_HOME"], "/var/cache/cargo")
            self.assertEqual(env["CARGO_TERM_COLOR"], "never")
            self.assertEqual(Path(env["CARGO_TARGET_DIR"]), self.root / "rust-esp32c3" / "target")
            for k in hostile:
                self.assertNotIn(k, env)

    def test_metadata_command(self):
        runner = FakeRunner()
        self.build(runner)
        (meta,) = runner.by("metadata")
        cmd = meta["cmd"]
        self.assertIn("--filter-platform", cmd)
        self.assertEqual(cmd[cmd.index("--filter-platform") + 1], "riscv32imc-unknown-none-elf")
        self.assertIn("--locked", cmd)

    def test_espflash_command(self):
        runner = FakeRunner()
        self.build(runner)
        (flash,) = runner.by("save-image")
        cmd = flash["cmd"]
        self.assertEqual(cmd[:2], ["/fake/bin/espflash", "save-image"])
        self.assertEqual(cmd[cmd.index("--chip") + 1], "esp32c3")
        self.assertIn("--merge", cmd)
        self.assertEqual(cmd[-2], "/t/riscv32imc-unknown-none-elf/release/velxio_rust")

    def test_c6_via_rust_chip_uses_its_own_workspace_and_feature_switch(self):
        runner = FakeRunner(build_stdout=[json.dumps(artifact(exe="/t/riscv32imac-unknown-none-elf/release/velxio_rust"))])
        res = self.build(runner, board="esp32:esp32:XIAO_ESP32C3", rust_chip="esp32c6")
        self.assertTrue(res["success"], res)
        cmd = runner.by("build")[0]["cmd"]
        self.assertEqual(cmd[cmd.index("--target") + 1], "riscv32imac-unknown-none-elf")
        i = cmd.index("--no-default-features")
        self.assertEqual(cmd[i + 1:i + 3], ["--features", "esp32c6"])
        self.assertEqual(Path(runner.by("build")[0]["env"]["CARGO_TARGET_DIR"]),
                         self.root / "rust-esp32c6" / "target")
        flash = runner.by("save-image")[0]["cmd"]
        self.assertEqual(flash[flash.index("--chip") + 1], "esp32c6")
        self.assertIn("--features esp32c6", res["stdout"])

    def test_project_for_another_chip_without_the_feature_fails(self):
        runner = FakeRunner(metadata=make_metadata(hal_chip="esp32c6", root_features=()))
        res = self.build(runner)
        self.assertFalse(res["success"])
        self.assertIn("project targets esp32c6, board is esp32c3", res["error"])
        self.assertEqual(res["error_kind"], "compile_error")
        self.assertEqual(runner.by("build"), [])

    def test_no_esp_hal_builds_as_is(self):
        runner = FakeRunner(metadata=make_metadata(with_hal=False, root_features=()))
        res = self.build(runner)
        self.assertTrue(res["success"])
        self.assertNotIn("--no-default-features", runner.by("build")[0]["cmd"])

    def test_toolchain_note_is_on_stdout(self):
        runner = FakeRunner()
        res = self.build(runner, project(**{"rust-toolchain.toml": '[toolchain]\nchannel = "nightly"\n'}))
        self.assertIn("note: rust-toolchain.toml asks for `nightly`", res["stdout"])
        self.assertNotIn("nightly", res["stderr"])

    def test_inert_files_are_not_written(self):
        runner = FakeRunner()
        self.build(runner, project(**{"wokwi.toml": "x", "diagram.json": "{}"}))
        proj = self.root / "rust-esp32c3" / "project"
        self.assertTrue((proj / "src/bin/main.rs").is_file())
        self.assertFalse((proj / "wokwi.toml").exists())
        self.assertFalse((proj / "diagram.json").exists())

    def test_deleted_files_do_not_survive_the_next_build(self):
        self.build(FakeRunner(), project(**{"src/extra.rs": "x"}))
        proj = self.root / "rust-esp32c3" / "project"
        self.assertTrue((proj / "src/extra.rs").exists())
        self.build(FakeRunner(), project())
        self.assertFalse((proj / "src/extra.rs").exists())

    def test_rejected_path_never_reaches_cargo(self):
        runner = FakeRunner()
        res = self.build(runner, project(**{".cargo/config": "[build]\n"}))
        self.assertFalse(res["success"])
        self.assertIn("config.toml", res["error"])
        self.assertEqual(res["error_kind"], "compile_error")
        self.assertEqual(runner.calls, [])

    def test_stale_lock_retries_unlocked_with_a_note(self):
        runner = FakeRunner(stale_lock_once=True)
        res = self.build(runner)
        self.assertTrue(res["success"], res)
        self.assertEqual(len(runner.by("metadata")), 2)
        self.assertNotIn("--locked", runner.by("build")[0]["cmd"])
        self.assertIn("Cargo.lock is out of date", res["stdout"])

    def test_target_over_the_cap_is_wiped(self):
        target = self.root / "rust-esp32c3" / "target"
        target.mkdir(parents=True)
        (target / "big").write_bytes(b"x" * 2048)
        with mock.patch.object(rc, "TARGET_WIPE_BYTES", 1024):
            res = self.build(FakeRunner())
        self.assertFalse((target / "big").exists())
        self.assertIn("wiped", res["stdout"])

    def test_target_under_the_cap_is_kept(self):
        target = self.root / "rust-esp32c3" / "target"
        target.mkdir(parents=True)
        (target / "small").write_bytes(b"x" * 10)
        self.build(FakeRunner())
        self.assertTrue((target / "small").exists())

    def test_trailing_ff_trim(self):
        self.assertEqual(rc.trim_ff(b"\x01\xff\x02\xff\xff"), b"\x01\xff\x02")
        self.assertEqual(rc.trim_ff(b"\xff\xff"), b"")

    def test_espflash_failure(self):
        res = self.build(FakeRunner(espflash_rc=1))
        self.assertFalse(res["success"])
        self.assertIn("espflash", res["error"])
        self.assertIn("app_desc", res["stderr"])
        self.assertEqual(res["error_kind"], "compile_error")

    def test_metadata_failure_shows_cargo_error(self):
        runner = FakeRunner(metadata_rc=101, metadata_stderr="error: failed to parse manifest at `/p/Cargo.toml`\n")
        res = self.build(runner)
        self.assertFalse(res["success"])
        self.assertIn("failed to parse manifest", res["stderr"])
        self.assertEqual(res["error_kind"], "compile_error")
        self.assertEqual(runner.by("build"), [])

    def test_metadata_unknown_crate_is_missing_library(self):
        runner = FakeRunner(metadata_rc=101, metadata_stderr=(
            "    Updating crates.io index\n"
            "error: no matching package named `esp-halx` found\n"))
        res = self.build(runner)
        self.assertEqual(res["error_kind"], "missing_library")


class DiagnosticsTests(CompilerCase):
    def failing(self, msgs, stderr_lines=None, rc_=101):
        return FakeRunner(
            build_stdout=[json.dumps(m) for m in msgs] +
            [json.dumps({"reason": "build-finished", "success": False})],
            build_stderr=stderr_lines if stderr_lines is not None else [
                "   Compiling velxio_rust v0.1.0 (/p)\n",
                "error: could not compile `velxio_rust` (bin \"velxio_rust\") due to 1 previous error\n",
            ],
            build_rc=rc_,
        )

    def test_error_becomes_a_diagnostic_and_rendered_stderr(self):
        msg = compiler_message()
        note = {"reason": "compiler-message", "message": {
            "level": "failure-note", "message": "For more information about this error, try `rustc --explain E0308`.",
            "code": None, "spans": [], "rendered": "For more information about this error...\n"}}
        res = self.build(self.failing([msg, note]))
        self.assertFalse(res["success"])
        self.assertEqual(res["error_kind"], "compile_error")
        self.assertEqual(res["error"], "cargo build failed (1 error)")
        self.assertEqual(res["diagnostics"], [{
            "file": "src/bin/main.rs", "line": 53, "col": 20, "end_line": 53, "end_col": 26,
            "level": "error", "code": "E0308", "message": "mismatched types",
        }])
        # stderr = rendered diagnostics only; cargo's own lines go to stdout.
        self.assertEqual(res["stderr"], msg["message"]["rendered"])
        self.assertIn("Compiling velxio_rust", res["stdout"])
        self.assertIn("could not compile", res["stdout"])
        self.assertNotIn("could not compile", res["stderr"])
        self.assertNotIn("For more information", res["stderr"])

    def test_warnings_on_a_successful_build(self):
        warn = compiler_message(level="warning", message="unused variable: `x`",
                                code="unused_variables", line=10, col=9, end_col=10)
        runner = FakeRunner(build_stdout=[json.dumps(warn), json.dumps(artifact())])
        res = self.build(runner)
        self.assertTrue(res["success"])
        self.assertEqual(len(res["diagnostics"]), 1)
        self.assertEqual(res["diagnostics"][0]["level"], "warning")
        self.assertEqual(res["diagnostics"][0]["code"], "unused_variables")
        self.assertIn("unused variable", res["stderr"])

    def test_summary_messages_are_dropped(self):
        msgs = [compiler_message(),
                {"reason": "compiler-message", "message": {"level": "error", "message": "aborting due to 1 previous error",
                                                           "code": None, "spans": [], "rendered": "error: aborting due to 1 previous error\n"}},
                {"reason": "compiler-message", "message": {"level": "warning", "message": "1 warning emitted",
                                                           "code": None, "spans": [], "rendered": "warning: 1 warning emitted\n"}}]
        res = self.build(self.failing(msgs))
        self.assertEqual(len(res["diagnostics"]), 1)
        self.assertNotIn("aborting", res["stderr"])

    def test_registry_span_walks_the_expansion_to_the_project(self):
        spans = [{
            "file_name": "/var/cache/cargo/registry/src/index/esp-println-0.18.0/src/lib.rs",
            "line_start": 5, "line_end": 5, "column_start": 1, "column_end": 4, "is_primary": True,
            "expansion": {"span": {
                "file_name": "src/bin/main.rs", "line_start": 40, "line_end": 40,
                "column_start": 5, "column_end": 30, "is_primary": False, "expansion": None,
            }, "macro_decl_name": "println!"},
        }]
        res = self.build(self.failing([compiler_message(spans=spans)]))
        d = res["diagnostics"][0]
        self.assertEqual((d["file"], d["line"], d["col"]), ("src/bin/main.rs", 40, 5))

    def test_span_outside_the_project_has_no_location(self):
        spans = [{"file_name": "/somewhere/else.rs", "line_start": 1, "line_end": 1,
                  "column_start": 1, "column_end": 2, "is_primary": True, "expansion": None}]
        res = self.build(self.failing([compiler_message(spans=spans)]))
        d = res["diagnostics"][0]
        self.assertIsNone(d["file"])
        self.assertIsNone(d["line"])

    def test_absolute_path_inside_the_project_is_made_relative(self):
        proj = (self.root / "rust-esp32c3" / "project").resolve()
        spans = [{"file_name": str(proj / "src" / "pins.rs"), "line_start": 3, "line_end": 3,
                  "column_start": 1, "column_end": 2, "is_primary": True, "expansion": None}]
        res = self.build(self.failing([compiler_message(spans=spans)]))
        self.assertEqual(res["diagnostics"][0]["file"], "src/pins.rs")

    def test_unlinked_crate_is_missing_library(self):
        msg = compiler_message(
            code="E0433", message="failed to resolve: use of unresolved module or unlinked crate `heapless`",
            rendered="error[E0433]: failed to resolve: use of unresolved module or unlinked crate `heapless`\n")
        res = self.build(self.failing([msg]))
        self.assertEqual(res["error_kind"], "missing_library")

    def test_unresolved_import_of_a_crate_is_missing_library(self):
        msg = compiler_message(
            code="E0432", message="unresolved import `heapless`",
            rendered="error[E0432]: unresolved import `heapless`\n  = help: if you wanted to use a crate named `heapless`, use `cargo add heapless` to add it to your `Cargo.toml`\n")
        self.assertEqual(self.build(self.failing([msg]))["error_kind"], "missing_library")

    def test_unresolved_import_of_a_module_is_a_compile_error(self):
        msg = compiler_message(code="E0432", message="unresolved import `crate::nope`",
                               rendered="error[E0432]: unresolved import `crate::nope`\n")
        self.assertEqual(self.build(self.failing([msg]))["error_kind"], "compile_error")

    def test_linker_error(self):
        msg = compiler_message(code=None, message="linking with `rust-lld` failed: exit status: 1", spans=[],
                               rendered="error: linking with `rust-lld` failed: exit status: 1\n  = note: rust-lld: error: undefined symbol: foo\n")
        res = self.build(self.failing([msg]))
        self.assertEqual(res["error_kind"], "linker_error")
        self.assertIsNone(res["diagnostics"][0]["file"])

    def test_failure_without_compiler_errors_puts_the_tail_in_stderr(self):
        lines = [
            "    Updating crates.io index\n",
            "   Compiling proc-macro2 v1.0.95\n",
            "error: failed to run custom build command for `esp-hal v1.2.2`\n",
            "Caused by:\n",
            "  process didn't exit successfully\n",
        ]
        res = self.build(self.failing([], stderr_lines=lines))
        self.assertFalse(res["success"])
        self.assertEqual(res["diagnostics"], [])
        self.assertIn("failed to run custom build command", res["stderr"])
        self.assertIn("Caused by", res["stderr"])
        self.assertIn("Compiling proc-macro2", res["stdout"])
        self.assertNotIn("Compiling proc-macro2", res["stderr"])
        self.assertEqual(res["error"], "cargo build failed")
        self.assertEqual(res["error_kind"], "compile_error")

    def test_timeout(self):
        runner = FakeRunner(build_timed_out=True, build_stdout=[], build_stderr=["   Compiling x\n"])
        res = self.build(runner)
        self.assertFalse(res["success"])
        self.assertIn("timed out", res["error"])
        self.assertEqual(res["error_kind"], "unknown")

    def test_streaming_is_human_readable(self):
        lines: list[str] = []
        msg = compiler_message(level="warning", code="unused_variables", message="unused")
        runner = FakeRunner(build_stdout=[json.dumps(msg), json.dumps(artifact()),
                                          json.dumps({"reason": "build-finished", "success": True})])
        self.build(runner, progress_callback=lines.append)
        text = "".join(lines)
        self.assertIn("Compiling velxio_rust", text)
        self.assertIn(msg["message"]["rendered"], text)
        self.assertIn("App/part. size", text)
        self.assertNotIn('"reason"', text)
        self.assertTrue(all(ln.endswith("\n") for ln in lines))


class ElfSelectionTests(unittest.TestCase):
    def test_only_bin(self):
        self.assertEqual(rc.select_elf([artifact(exe="/a")], make_metadata()), ("/a", None))

    def test_libs_and_build_scripts_are_ignored(self):
        arts = [artifact(name="velxio_rust", kind=("lib",), exe=None),
                artifact(name="build-script-build", kind=("custom-build",), exe="/bs"),
                artifact(exe="/a")]
        self.assertEqual(rc.select_elf(arts, make_metadata())[0], "/a")

    def test_dependency_bins_are_ignored(self):
        arts = [artifact(exe="/dep", package_id="registry+x#tool@1"), artifact(exe="/a")]
        self.assertEqual(rc.select_elf(arts, make_metadata())[0], "/a")

    def test_default_run_wins(self):
        arts = [artifact(name="velxio_rust", exe="/a"), artifact(name="other", exe="/b")]
        self.assertEqual(rc.select_elf(arts, make_metadata(default_run="other"))[0], "/b")

    def test_package_name_next(self):
        arts = [artifact(name="other", exe="/b"), artifact(name="velxio_rust", exe="/a")]
        self.assertEqual(rc.select_elf(arts, make_metadata())[0], "/a")

    def test_ambiguous(self):
        arts = [artifact(name="one", exe="/a"), artifact(name="two", exe="/b")]
        elf, err = rc.select_elf(arts, make_metadata())
        self.assertIsNone(elf)
        self.assertIn("default-run", err)

    def test_none(self):
        elf, err = rc.select_elf([], make_metadata())
        self.assertIsNone(elf)
        self.assertIn("no binary", err)

    def test_ambiguous_build_fails_cleanly(self):
        case = CompilerCase()
        case.setUp()
        try:
            runner = FakeRunner(build_stdout=[json.dumps(artifact(name="one", exe="/a")),
                                              json.dumps(artifact(name="two", exe="/b"))])
            res = case.build(runner)
            self.assertFalse(res["success"])
            self.assertIn("default-run", res["error"])
            self.assertEqual(runner.by("save-image"), [])
        finally:
            case.tearDown()


class ChipDetectionTests(unittest.TestCase):
    def test_reads_the_hal_feature(self):
        self.assertEqual(rc.esp_hal_chip(make_metadata(hal_chip="esp32c6")), "esp32c6")

    def test_none_without_hal(self):
        self.assertIsNone(rc.esp_hal_chip(make_metadata(with_hal=False)))

    def test_root_package(self):
        self.assertEqual(rc.root_package(make_metadata())["name"], "velxio_rust")


class LockTests(unittest.TestCase):
    def test_one_lock_per_chip(self):
        c = rc.RustCompiler()

        async def go():
            return c._lock("esp32c3"), c._lock("esp32c3"), c._lock("esp32c6")
        a, b, d = run(go())
        self.assertIs(a, b)
        self.assertIsNot(a, d)

    def test_same_chip_builds_do_not_overlap(self):
        case = CompilerCase()
        case.setUp()
        try:
            active = {"n": 0, "max": 0}
            inner = FakeRunner()

            def slow(cmd, **kw):
                active["n"] += 1
                active["max"] = max(active["max"], active["n"])
                time.sleep(0.02)
                try:
                    return inner(cmd, **kw)
                finally:
                    active["n"] -= 1

            async def two():
                return await asyncio.gather(
                    case.compiler.compile(project(), "esp32:esp32:esp32c3"),
                    case.compiler.compile(project(), "esp32:esp32:esp32c3"),
                )
            with mock.patch.object(rc, "run_group", slow):
                results = run(two())
            self.assertTrue(all(r["success"] for r in results))
            self.assertEqual(active["max"], 1)
        finally:
            case.tearDown()


# ── Process group runner ─────────────────────────────────────────────────────

class RunGroupTests(unittest.TestCase):
    def _proc(self, wait_side_effect, out="a\nb\n", err="c\n"):
        proc = mock.MagicMock()
        proc.pid = 4242
        proc.stdout = io.StringIO(out)
        proc.stderr = io.StringIO(err)
        proc.wait.side_effect = wait_side_effect
        proc.returncode = None
        return proc

    def test_new_session_and_group_kill_on_timeout(self):
        proc = self._proc([subprocess.TimeoutExpired("cargo", 720), None])
        killpg = mock.MagicMock()
        with mock.patch.object(rc.subprocess, "Popen", return_value=proc) as popen, \
                mock.patch.object(rc.os, "name", "posix"), \
                mock.patch.object(rc.os, "killpg", killpg, create=True):
            res = rc.run_group(["cargo", "build"], cwd="/p", env={}, timeout=720)
        self.assertTrue(res.timed_out)
        self.assertTrue(popen.call_args.kwargs.get("start_new_session"))
        killpg.assert_called()
        pid, sig = killpg.call_args_list[0].args
        self.assertEqual(pid, 4242)
        self.assertEqual(sig, getattr(rc.signal, "SIGKILL", 9))
        self.assertEqual(res.stdout, "a\nb\n")

    def test_normal_exit_streams_lines(self):
        proc = self._proc([0])
        proc.returncode = 0
        got_out, got_err = [], []
        with mock.patch.object(rc.subprocess, "Popen", return_value=proc), \
                mock.patch.object(rc.os, "name", "posix"), \
                mock.patch.object(rc.os, "killpg", mock.MagicMock(), create=True):
            res = rc.run_group(["x"], cwd="/p", env={}, timeout=5,
                               on_stdout=got_out.append, on_stderr=got_err.append)
        self.assertFalse(res.timed_out)
        self.assertEqual(res.returncode, 0)
        self.assertEqual(got_out, ["a\n", "b\n"])
        self.assertEqual(got_err, ["c\n"])

    def test_a_broken_sink_does_not_break_the_run(self):
        proc = self._proc([0])
        proc.returncode = 0

        def boom(_line):
            raise RuntimeError("sink")
        with mock.patch.object(rc.subprocess, "Popen", return_value=proc), \
                mock.patch.object(rc.os, "name", "posix"), \
                mock.patch.object(rc.os, "killpg", mock.MagicMock(), create=True):
            res = rc.run_group(["x"], cwd="/p", env={}, timeout=5, on_stdout=boom)
        self.assertEqual(res.stdout, "a\nb\n")


# ── Route integration ────────────────────────────────────────────────────────

class EpochAndKeyTests(unittest.TestCase):
    def test_epoch_includes_the_template_version(self):
        a = compile_module._toolchain_epoch()
        with mock.patch.object(compile_module, "RUST_TEMPLATE_VERSION", "different"):
            b = compile_module._toolchain_epoch()
        self.assertNotEqual(a, b)

    def test_estimate_key_includes_the_language(self):
        base = compile_module._estimate_key("heavy", "esp32:esp32:esp32c3")
        self.assertEqual(compile_module._estimate_key("heavy", "esp32:esp32:esp32c3", "arduino"), base)
        self.assertEqual(compile_module._estimate_key("heavy", "esp32:esp32:esp32c3", None), base)
        rust = compile_module._estimate_key("heavy", "esp32:esp32:esp32c3", "rust")
        self.assertNotEqual(rust, base)
        self.assertTrue(rust.endswith(":rust"))

    def test_duration_ema_is_per_language(self):
        compile_module._DURATION_EMA.clear()
        compile_module._record_duration("heavy", "esp32:esp32:esp32c3", 3.0, "rust")
        self.assertEqual(compile_module._estimated_seconds("heavy", "esp32:esp32:esp32c3", "rust"), 3.0)
        self.assertEqual(compile_module._estimated_seconds("heavy", "esp32:esp32:esp32c3"),
                         compile_module._SEED_ESTIMATE_S["heavy"])
        compile_module._DURATION_EMA.clear()

    def test_job_key_rust_chip(self):
        files = [{"name": "Cargo.toml", "content": "x"}]
        k = compile_module._job_key(files, "esp32:esp32:esp32c3", language="rust")
        k6 = compile_module._job_key(files, "esp32:esp32:esp32c3", language="rust", rust_chip="esp32c6")
        self.assertNotEqual(k, k6)
        self.assertEqual(k, compile_module._job_key(files, "esp32:esp32:esp32c3", language="rust", rust_chip=None))
        self.assertNotEqual(k, compile_module._job_key(files, "esp32:esp32:esp32c3"))

    def test_request_field_is_optional(self):
        self.assertIsNone(CompileRequest(code="x").rust_chip)
        self.assertEqual(CompileRequest(code="x", language="rust", rust_chip="esp32c6").rust_chip, "esp32c6")


class RoutingTests(unittest.TestCase):
    OK = {"success": True, "binary_content": "AAE=", "binary_type": "bin", "has_wifi": False,
          "stdout": "Finished\n", "stderr": "", "error": None, "error_kind": None,
          "diagnostics": [{"file": "src/bin/main.rs", "line": 1, "col": 1, "end_line": 1,
                           "end_col": 2, "level": "warning", "code": "unused", "message": "m"}]}

    def _run(self, request):
        async def scope(*_a, **_k):
            return None, None
        with mock.patch.object(compile_module, "_resolve_compile_scope", scope), \
                mock.patch.object(compile_module.rust_compiler, "compile",
                                  mock.AsyncMock(return_value=dict(self.OK))) as rust, \
                mock.patch.object(compile_module.espidf_compiler, "compile", mock.AsyncMock(
                    return_value={"success": True, "binary_content": "AA==", "stdout": "", "stderr": ""})) as idf, \
                mock.patch.object(type(compile_module.espidf_compiler), "available",
                                  new_callable=mock.PropertyMock, return_value=True):
            files = [{"name": f.name, "content": f.content} for f in request.files]
            resp = run(compile_module._run_compile(request, files))
        return resp, rust, idf

    def test_rust_goes_to_cargo_not_esp_idf(self):
        req = CompileRequest(files=[{"name": "Cargo.toml", "content": "x"}],
                             board_fqbn="esp32:esp32:XIAO_ESP32C3", language="rust", rust_chip="esp32c6")
        resp, rust, idf = self._run(req)
        rust.assert_awaited_once()
        idf.assert_not_called()
        self.assertEqual(rust.call_args.kwargs["rust_chip"], "esp32c6")
        self.assertTrue(resp.success)
        self.assertFalse(resp.has_wifi)
        self.assertEqual(resp.binary_type, "bin")
        self.assertEqual(resp.diagnostics[0]["file"], "src/bin/main.rs")
        # The worker times Rust images differently; the frontend passes this on.
        self.assertEqual(resp.firmware_kind, "rust")

    def test_rust_on_a_non_esp32_board(self):
        req = CompileRequest(files=[{"name": "Cargo.toml", "content": "x"}],
                             board_fqbn="arduino:avr:uno", language="rust")
        resp, rust, _ = self._run(req)
        rust.assert_not_called()
        self.assertFalse(resp.success)
        self.assertIn("ESP32-C3", resp.error)
        self.assertEqual(resp.error_kind, "compile_error")

    def test_arduino_esp32_still_goes_to_esp_idf(self):
        req = CompileRequest(files=[{"name": "sketch.ino", "content": "x"}],
                             board_fqbn="esp32:esp32:esp32c3")
        resp, rust, idf = self._run(req)
        rust.assert_not_called()
        idf.assert_awaited_once()
        self.assertIsNone(resp.firmware_kind)

    def test_rust_error_kind_is_kept(self):
        failed = {"success": False, "stdout": "", "stderr": "error[E0433]: ...",
                  "error": "cargo build failed (1 error)", "error_kind": "missing_library",
                  "diagnostics": []}
        req = CompileRequest(files=[{"name": "Cargo.toml", "content": "x"}],
                             board_fqbn="esp32:esp32:esp32c3", language="rust")

        async def scope(*_a, **_k):
            return None, None
        with mock.patch.object(compile_module, "_resolve_compile_scope", scope), \
                mock.patch.object(compile_module.rust_compiler, "compile", mock.AsyncMock(return_value=failed)):
            resp = run(compile_module._run_compile(req, [{"name": "Cargo.toml", "content": "x"}]))
        self.assertEqual(resp.error_kind, "missing_library")
        self.assertEqual(resp.diagnostics, [])
        self.assertIsNone(resp.firmware_kind)


class AsyncPathTests(unittest.TestCase):
    """diagnostics survive the job store, /status and the artifact cache."""

    def test_diagnostics_round_trip(self):
        diag = [{"file": "src/bin/main.rs", "line": 2, "col": 3, "end_line": 2, "end_col": 4,
                 "level": "warning", "code": "unused_variables", "message": "unused"}]
        ok = CompileResponse(success=True, binary_content="AAE=", binary_type="bin",
                             stdout="ok", stderr="warning: unused\n", diagnostics=diag)
        req = CompileRequest(files=[{"name": "Cargo.toml", "content": "x"}],
                             board_fqbn="esp32:esp32:esp32c3", language="rust")
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(compile_module, "ARTIFACT_CACHE_DIR", Path(d)), \
                mock.patch.object(compile_module, "_run_compile", mock.AsyncMock(return_value=ok)), \
                mock.patch.object(compile_module, "record_compile", mock.AsyncMock()) as rec:
            job_id = "job-rust-1"
            compile_module.COMPILE_JOBS[job_id] = {
                "state": "pending", "stage": "queued", "started_at": time.time(), "key": "k-rust-test",
            }
            try:
                run(compile_module._compile_job(job_id, req, [{"name": "Cargo.toml", "content": "x"}], None))
                status = run(compile_module.compile_status(job_id))
                self.assertEqual(status.state, "done")
                self.assertEqual(status.result.diagnostics, diag)
                cached = compile_module._artifact_load("k-rust-test")
                self.assertEqual(cached["diagnostics"], diag)
                extra = rec.call_args.kwargs["extra"]
                self.assertEqual(extra["language"], "rust")
            finally:
                compile_module.COMPILE_JOBS.pop(job_id, None)

    def test_non_rust_lanes_leave_diagnostics_null(self):
        self.assertIsNone(CompileResponse(success=True, stdout="", stderr="").diagnostics)


class ElfToImageTests(unittest.TestCase):
    @staticmethod
    def elf(machine=243, cls=1, data=1):
        hdr = bytearray(64)
        hdr[:4] = b"\x7fELF"
        hdr[4] = cls
        hdr[5] = data
        hdr[18:20] = machine.to_bytes(2, "little")
        return bytes(hdr)

    def call(self, **body):
        req = compile_module.ElfToImageRequest(**body)
        return run(compile_module.elf_to_image(req))

    def assertStatus(self, code, **body):
        with self.assertRaises(compile_module.HTTPException) as cm:
            self.call(**body)
        self.assertEqual(cm.exception.status_code, code)
        return cm.exception.detail

    def test_check_riscv_elf(self):
        self.assertIsNone(rc.check_riscv_elf(self.elf()))
        self.assertIn("ELF", rc.check_riscv_elf(b"not an elf" * 10))
        self.assertIn("32-bit", rc.check_riscv_elf(self.elf(cls=2)))
        self.assertIn("RISC-V", rc.check_riscv_elf(self.elf(machine=94)))  # Xtensa

    def test_check_esp_elf(self):
        self.assertIsNone(rc.check_esp_elf(self.elf()))
        self.assertIsNone(rc.check_esp_elf(self.elf(machine=94)))
        self.assertIsNone(rc.check_esp_elf(self.elf(machine=94), "esp32s3"))
        self.assertIn("Xtensa", rc.check_esp_elf(self.elf(machine=94), "esp32c6"))
        self.assertIn("RISC-V", rc.check_esp_elf(self.elf(), "esp32s3"))
        self.assertIn("e_machine=40", rc.check_esp_elf(self.elf(machine=40)))   # ARM

    def test_rejections(self):
        b64 = lambda b: base64.b64encode(b).decode()  # noqa: E731
        self.assertStatus(422, elf_base64=b64(b"MZ" + b"\0" * 100))
        # An Xtensa ELF must name its chip; a RISC-V ELF cannot be an S3 image.
        self.assertIn("esp32s3", self.assertStatus(422, elf_base64=b64(self.elf(machine=94))))
        self.assertStatus(422, elf_base64=b64(self.elf()), chip="esp32s3")
        self.assertStatus(422, elf_base64=b64(self.elf(machine=94)), chip="esp32c3")
        self.assertStatus(422, elf_base64=b64(self.elf()), chip="esp32s2")
        with mock.patch.object(rc, "MAX_ELF_BYTES", 32):
            self.assertStatus(413, elf_base64=b64(self.elf()))
        huge = "A" * (compile_module._MAX_ELF_B64_CHARS + 1)
        self.assertStatus(413, elf_base64=huge)

    def test_unavailable_is_503(self):
        with mock.patch.object(rc, "find_tool", return_value=None):
            detail = self.assertStatus(503, elf_base64=base64.b64encode(self.elf()).decode())
        self.assertIn("espflash", detail)

    def test_success_runs_espflash_merge_and_trims(self):
        calls = []

        def fake(cmd, **kw):
            calls.append(cmd)
            Path(cmd[-1]).write_bytes(b"\x01\x02" + b"\xff" * 100)
            return rc.RunResult(0, "ok\n", "")
        with mock.patch.object(rc, "find_tool", return_value="/x/espflash"), \
                mock.patch.object(rc, "run_group", fake):
            resp = self.call(elf_base64=base64.b64encode(self.elf()).decode(),
                             board_fqbn="esp32:esp32:esp32c6")
        self.assertTrue(resp.success)
        self.assertEqual(base64.b64decode(resp.binary_content), b"\x01\x02")
        self.assertEqual(resp.size, 2)
        self.assertEqual(resp.chip, "esp32c6")
        self.assertEqual(resp.binary_type, "bin")
        cmd = calls[0]
        self.assertEqual(cmd[1], "save-image")
        self.assertEqual(cmd[cmd.index("--chip") + 1], "esp32c6")
        self.assertIn("--merge", cmd)

    def test_default_chip_is_c3(self):
        def fake(cmd, **kw):
            Path(cmd[-1]).write_bytes(b"\x01")
            return rc.RunResult(0, "", "")
        with mock.patch.object(rc, "find_tool", return_value="/x/espflash"), \
                mock.patch.object(rc, "run_group", fake):
            resp = self.call(elf_base64=base64.b64encode(self.elf()).decode())
        self.assertEqual(resp.chip, "esp32c3")

    def test_espflash_failure(self):
        with mock.patch.object(rc, "find_tool", return_value="/x/espflash"), \
                mock.patch.object(rc, "run_group", lambda cmd, **kw: rc.RunResult(1, "", "bad elf\n")):
            resp = self.call(elf_base64=base64.b64encode(self.elf()).decode())
        self.assertFalse(resp.success)
        self.assertIn("bad elf", resp.stderr)


# ── Fix round 1 (review findings) ────────────────────────────────────────────

class StaleLockTests(CompilerCase):
    def test_regex_matches_current_and_old_cargo_wording(self):
        self.assertTrue(rc.is_stale_lock(STALE_LOCK_1_99))
        self.assertTrue(rc.is_stale_lock(
            "error: cannot create the lock file /p/Cargo.lock because --locked was passed to prevent this\n"))
        self.assertTrue(rc.is_stale_lock(
            "error: the lock file /p/Cargo.lock needs to be updated but --locked was passed to prevent this\n"))
        self.assertFalse(rc.is_stale_lock("error: failed to parse manifest at `/p/Cargo.toml`\n"))
        self.assertFalse(rc.is_stale_lock(""))

    def test_metadata_stale_lock_retries_unlocked(self):
        runner = FakeRunner(stale_lock_once=True)
        res = self.build(runner)
        self.assertTrue(res["success"], res)
        metas = runner.by("metadata")
        self.assertEqual(len(metas), 2)
        self.assertIn("--locked", metas[0]["cmd"])
        self.assertNotIn("--locked", metas[1]["cmd"])
        self.assertNotIn("--locked", runner.by("build")[0]["cmd"])

    def test_build_stale_lock_retries_unlocked(self):
        runner = FakeRunner(build_stale_lock_once=True)
        res = self.build(runner)
        self.assertTrue(res["success"], res)
        builds = runner.by("build")
        self.assertEqual(len(builds), 2)
        self.assertIn("--locked", builds[0]["cmd"])
        self.assertNotIn("--locked", builds[1]["cmd"])
        self.assertIn("building without --locked", res["stdout"])
        # The first attempt's error does not leak into the result.
        self.assertNotIn("cannot update the lock file", res["stdout"] + res["stderr"])


class EspflashOutputTests(CompilerCase):
    def test_success_log_goes_to_stdout(self):
        res = self.build(FakeRunner())
        self.assertTrue(res["success"])
        self.assertIn("Image successfully saved!", res["stdout"])
        self.assertNotIn("Image successfully saved!", res["stderr"])

    def test_failure_keeps_espflash_stderr(self):
        res = self.build(FakeRunner(espflash_rc=1))
        self.assertIn("app_desc", res["stderr"])

    def test_update_check_is_off(self):
        runner = FakeRunner()
        self.build(runner)
        for call in runner.calls:
            self.assertEqual(call["env"]["ESPFLASH_SKIP_UPDATE_CHECK"], "true")


class DeadlineTests(CompilerCase):
    def build_with_clock(self, cost, **kw):
        clock = FakeClock()
        runner = FakeRunner(clock=clock, cost=cost, **kw)
        with mock.patch.object(rc, "_now", clock):
            res = self.build(runner)
        return res, runner

    def test_steps_share_one_budget(self):
        res, runner = self.build_with_clock({"metadata": 100, "build": 500})
        self.assertTrue(res["success"])
        meta, build, flash = runner.calls
        self.assertEqual(meta["timeout"], rc.METADATA_TIMEOUT_S)
        self.assertAlmostEqual(build["timeout"], 720 - 100)
        self.assertAlmostEqual(flash["timeout"], min(rc.ESPFLASH_TIMEOUT_S, 720 - 600))

    def test_total_never_exceeds_the_budget(self):
        res, runner = self.build_with_clock({"metadata": 100, "build": 610})
        # 100 s metadata + 610 s build leave espflash 10 s, not its own 120.
        self.assertAlmostEqual(runner.calls[-1]["timeout"], 10)
        self.assertTrue(res["success"])

    def test_retry_draws_from_the_same_budget(self):
        res, runner = self.build_with_clock({"build": 300}, build_stale_lock_once=True)
        b1, b2 = runner.by("build")
        self.assertAlmostEqual(b1["timeout"], 720)
        self.assertAlmostEqual(b2["timeout"], 720 - 300)

    def test_exhausted_budget_skips_espflash(self):
        res, runner = self.build_with_clock({"build": 720})
        self.assertFalse(res["success"])
        self.assertIn("timed out", res["error"])
        self.assertEqual(res["error_kind"], "unknown")
        self.assertEqual(runner.by("save-image"), [])


class KeepGeneratedLockTests(unittest.TestCase):
    def test_lock_kept_when_manifest_unchanged_and_none_sent(self):
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "project"
            rc.sync_workspace(proj, {"Cargo.toml": "a"})
            (proj / "Cargo.lock").write_text("generated")
            rc.sync_workspace(proj, {"Cargo.toml": "a", "src/main.rs": "m"})
            self.assertEqual((proj / "Cargo.lock").read_text(), "generated")

    def test_lock_dropped_when_manifest_changes(self):
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "project"
            rc.sync_workspace(proj, {"Cargo.toml": "a"})
            (proj / "Cargo.lock").write_text("generated")
            rc.sync_workspace(proj, {"Cargo.toml": "b"})
            self.assertFalse((proj / "Cargo.lock").exists())

    def test_a_sent_lock_replaces_the_generated_one(self):
        with tempfile.TemporaryDirectory() as d:
            proj = Path(d) / "project"
            rc.sync_workspace(proj, {"Cargo.toml": "a"})
            (proj / "Cargo.lock").write_text("generated")
            rc.sync_workspace(proj, {"Cargo.toml": "a", "Cargo.lock": "sent"})
            self.assertEqual((proj / "Cargo.lock").read_text(), "sent")


class ChipSwitchFeatureTests(unittest.TestCase):
    def test_seed_shape(self):
        pkg = {"features": {"default": ["esp32c3"], "esp32c3": ["esp-hal/esp32c3"],
                            "esp32c6": ["esp-hal/esp32c6"]}}
        self.assertEqual(rc.chip_switch_features(pkg, "esp32c6"), (["esp32c6"], []))

    def test_other_defaults_are_kept(self):
        pkg = {"features": {"default": ["esp32c3", "log", "esp-println/colors"],
                            "esp32c3": [], "esp32c6": [], "log": []}}
        feats, dropped = rc.chip_switch_features(pkg, "esp32c6")
        self.assertEqual(feats, ["esp32c6", "log", "esp-println/colors"])
        self.assertEqual(dropped, [])

    def test_defaults_that_pull_the_other_chip_are_dropped(self):
        pkg = {"features": {
            "default": ["board-xiao", "wifi", "dep:heapless", "esp-hal/esp32c3"],
            "board-xiao": ["board-common"], "board-common": ["esp32c3"],
            "wifi": [], "esp32c3": [], "esp32c6": []}}
        feats, dropped = rc.chip_switch_features(pkg, "esp32c6")
        self.assertEqual(feats, ["esp32c6", "wifi"])
        self.assertEqual(dropped, ["board-xiao", "dep:heapless", "esp-hal/esp32c3"])

    def test_build_passes_them(self):
        case = CompilerCase()
        case.setUp()
        try:
            meta = make_metadata()
            meta["packages"][0]["features"] = {"default": ["esp32c3", "log"], "esp32c3": [],
                                               "esp32c6": [], "log": []}
            runner = FakeRunner(metadata=meta)
            res = case.build(runner, rust_chip="esp32c6")
            cmd = runner.by("build")[0]["cmd"]
            i = cmd.index("--features")
            self.assertEqual(cmd[i + 1], "esp32c6,log")
            self.assertIn("--no-default-features", cmd)
            self.assertTrue(res["success"])
        finally:
            case.tearDown()


class ProgressBufferTests(unittest.TestCase):
    def test_two_drain_threads_lose_no_lines(self):
        import threading

        n_threads, n_lines = 4, 3000

        async def fake_run_compile(request, files, progress_callback=None, **kw):
            def pump(tag):
                for i in range(n_lines):
                    progress_callback(f"{tag}{i}\n")
            ts = [threading.Thread(target=pump, args=(f"t{k}-",)) for k in range(n_threads)]
            for t in ts:
                t.start()
            for t in ts:
                t.join()
            return CompileResponse(success=False, stdout="", stderr="", error="x")

        req = CompileRequest(files=[{"name": "Cargo.toml", "content": "x"}],
                             board_fqbn="esp32:esp32:esp32c3", language="rust")
        job_id = "job-buffer"
        compile_module.COMPILE_JOBS[job_id] = {"state": "pending", "stage": "queued",
                                               "started_at": time.time(), "key": None}
        # Switch threads often, so a read-modify-write without the lock loses
        # lines on every run (checked: 5/5 failures with the lock removed).
        old_interval = sys.getswitchinterval()
        sys.setswitchinterval(1e-6)
        self.addCleanup(sys.setswitchinterval, old_interval)
        try:
            with mock.patch.object(compile_module, "_run_compile", fake_run_compile), \
                    mock.patch.object(compile_module, "record_compile", mock.AsyncMock()):
                run(compile_module._compile_job(job_id, req, [], None))
            buf = compile_module.COMPILE_JOBS[job_id]["stdout_buffer"]
            self.assertEqual(buf.count("\n"), n_threads * n_lines)
        finally:
            compile_module.COMPILE_JOBS.pop(job_id, None)


class CacheGateTests(unittest.TestCase):
    def _start(self, enabled: bool):
        req = CompileRequest(files=[{"name": "Cargo.toml", "content": "x"}],
                             board_fqbn="esp32:esp32:esp32c3", language="rust")
        http = mock.MagicMock()
        http.headers = {}
        cached = {"success": True, "binary_content": "AA==", "stdout": "", "stderr": ""}
        with mock.patch.object(compile_module, "_artifact_load", return_value=cached) as load, \
                mock.patch.object(compile_module, "_compile_job", mock.AsyncMock()) as job, \
                mock.patch.object(compile_module, "_record_async_metric", mock.AsyncMock()), \
                mock.patch.object(type(compile_module.rust_compiler), "available",
                                  new_callable=mock.PropertyMock, return_value=enabled):
            async def go():
                resp = await compile_module.compile_start(req, http, None)
                await asyncio.sleep(0)
                return resp
            resp = run(go())
        state = compile_module.COMPILE_JOBS.pop(resp.job_id)
        for k, v in list(compile_module.JOB_BY_KEY.items()):
            if v == resp.job_id:
                compile_module.JOB_BY_KEY.pop(k)
        return load, job, state

    def test_cache_hit_when_enabled(self):
        load, job, state = self._start(True)
        load.assert_called_once()
        self.assertEqual(state["state"], "done")
        job.assert_not_called()

    def test_no_cache_when_the_lane_is_off(self):
        load, job, state = self._start(False)
        load.assert_not_called()
        self.assertEqual(state["state"], "pending")
        job.assert_called_once()


class ElfConcurrencyTests(unittest.TestCase):
    def test_busy_is_503(self):
        elf = ElfToImageTests.elf()
        req = compile_module.ElfToImageRequest(elf_base64=base64.b64encode(elf).decode())

        async def go():
            compile_module._elf_to_image_slots = None
            slots = compile_module._elf_slots()
            for _ in range(compile_module._ELF_TO_IMAGE_CONCURRENCY):
                await slots.acquire()
            with mock.patch.object(compile_module, "_ELF_TO_IMAGE_WAIT_S", 0.01):
                with self.assertRaises(compile_module.HTTPException) as cm:
                    await compile_module.elf_to_image(req)
            return cm.exception.status_code
        try:
            self.assertEqual(run(go()), 503)
        finally:
            compile_module._elf_to_image_slots = None

    def test_slot_is_released(self):
        elf = ElfToImageTests.elf()
        req = compile_module.ElfToImageRequest(elf_base64=base64.b64encode(elf).decode())

        def fake(cmd, **kw):
            Path(cmd[-1]).write_bytes(b"\x01")
            return rc.RunResult(0, "", ESPFLASH_STDERR)

        async def go():
            compile_module._elf_to_image_slots = None
            for _ in range(compile_module._ELF_TO_IMAGE_CONCURRENCY + 2):
                resp = await compile_module.elf_to_image(req)
                self.assertTrue(resp.success)
                self.assertIn("successfully saved", resp.stdout)
                self.assertEqual(resp.stderr, "")
            return compile_module._elf_slots()._value
        try:
            with mock.patch.object(rc, "find_tool", return_value="/x/espflash"), \
                    mock.patch.object(rc, "run_group", fake):
                self.assertEqual(run(go()), compile_module._ELF_TO_IMAGE_CONCURRENCY)
        finally:
            compile_module._elf_to_image_slots = None


if __name__ == "__main__":
    unittest.main()
