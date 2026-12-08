"""
test_rust_build_isolation.py: the review fixes around the Rust lane's build
process (fable-rust-review.md M1, m1, m7, m8, m9, n3).

- M1: cargo / espflash get an allow-listed environment (no backend secrets)
  and, when the backend is root, run as VELXIO_RUST_BUILD_USER.
- m1: the Cargo.lock cargo wrote is returned when it differs from the one sent.
- m7: `nice` is a command prefix, not a preexec_fn.
- m8: the build budget starts once the chip lock is held.
- m9: a total project size cap.
- n3: the pinned toolchain version agrees everywhere it is written.
"""

from __future__ import annotations

import asyncio
import os
import re
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from app.services import rust_compiler as rc

sys.path.insert(0, str(Path(__file__).parent))
from test_rust_compiler import (  # noqa: E402
    CompilerCase,
    FakeClock,
    FakeRunner,
    project,
    run,
)

REPO = Path(__file__).resolve().parents[3]

SECRETS = {
    "SECRET_KEY": "s3cret",
    "GOOGLE_CLIENT_SECRET": "g",
    "DATABASE_URL": "postgres://u:p@h/db",
    "CARGO_REGISTRIES_PRIVATE_TOKEN": "t",
    "AWS_SECRET_ACCESS_KEY": "a",
    "RUSTFLAGS": "-C evil",
    "LD_PRELOAD": "/tmp/x.so",
}
KEPT = {"LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "HTTPS_PROXY": "http://proxy:3128",
        "TERM": "xterm", "CARGO_NET_RETRY": "5"}


def fake_pwd(name="velxio-build", uid=990, gid=990, home="/home/velxio-build"):
    mod = types.ModuleType("pwd")

    def getpwnam(n):
        if n != name:
            raise KeyError(n)
        return types.SimpleNamespace(pw_uid=uid, pw_gid=gid, pw_dir=home)
    mod.getpwnam = getpwnam
    return mod


class EnvAllowListTests(CompilerCase):
    def test_secrets_never_reach_cargo_or_espflash(self):
        runner = FakeRunner()
        with mock.patch.dict(os.environ, {**SECRETS, **KEPT}):
            res = self.build(runner)
        self.assertTrue(res["success"], res)
        self.assertEqual(len(runner.calls), 3)
        for call in runner.calls:
            env = call["env"]
            for k in SECRETS:
                self.assertNotIn(k, env, (k, call["cmd"][1]))
            for k, v in KEPT.items():
                self.assertEqual(env.get(k), v, k)
            self.assertEqual(env["RUSTUP_TOOLCHAIN"], rc.RUST_TOOLCHAIN)
            self.assertIn("PATH", env)

    def test_base_env_only_holds_allowed_names(self):
        with mock.patch.dict(os.environ, {**SECRETS, **KEPT}):
            env = rc.base_env()
        allowed = rc._ENV_ALLOW | rc._ENV_ALLOW_NT | {
            "HOME", "USER", "LOGNAME", "RUSTUP_HOME", "ESPFLASH_SKIP_UPDATE_CHECK"}
        for k in env:
            self.assertTrue(k in allowed or k.startswith("LC_"), k)

    def test_base_env_names_the_build_user(self):
        user = rc.BuildUser("velxio-build", 990, 990, "/home/velxio-build")
        with mock.patch.dict(os.environ, {"HOME": "/root", "USER": "root"}):
            env = rc.base_env(user)
        self.assertEqual(env["HOME"], "/home/velxio-build")
        self.assertEqual(env["USER"], "velxio-build")
        self.assertEqual(env["LOGNAME"], "velxio-build")

    def test_elf_to_image_env_is_allow_listed(self):
        seen = {}

        def fake(cmd, **kw):
            seen.update(kw)
            Path(cmd[-1]).write_bytes(b"\x01")
            return rc.RunResult(0, "", "")
        with mock.patch.dict(os.environ, SECRETS), \
                mock.patch.object(rc, "find_tool", return_value="/x/espflash"), \
                mock.patch.object(rc, "run_group", fake):
            res = run(rc.elf_to_image(b"\x7fELF" + b"\x00" * 60, "esp32c3"))
        self.assertTrue(res["success"], res)
        for k in SECRETS:
            self.assertNotIn(k, seen["env"])
        self.assertEqual(seen["env"]["ESPFLASH_SKIP_UPDATE_CHECK"], "true")


class BuildUserTests(unittest.TestCase):
    def setUp(self):
        rc._warned_root = False

    def _as(self, euid, env, pwd_mod=None):
        patches = [
            mock.patch.object(rc.os, "name", "posix"),
            mock.patch.object(rc.os, "geteuid", lambda: euid, create=True),
            mock.patch.dict(os.environ, env),
            mock.patch.dict(sys.modules, {"pwd": pwd_mod or fake_pwd()}),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        if "VELXIO_RUST_BUILD_USER" not in env:
            os.environ.pop("VELXIO_RUST_BUILD_USER", None)

    def test_unprivileged_backend_runs_as_itself(self):
        self._as(1000, {"VELXIO_RUST_BUILD_USER": "velxio-build"})
        self.assertIsNone(rc.build_user())

    def test_root_without_config_warns_and_runs_as_root(self):
        self._as(0, {})
        with self.assertLogs(rc.logger, "WARNING"):
            self.assertIsNone(rc.build_user())

    def test_root_with_the_user(self):
        self._as(0, {"VELXIO_RUST_BUILD_USER": "velxio-build"})
        u = rc.build_user()
        self.assertEqual((u.name, u.uid, u.gid, u.home),
                         ("velxio-build", 990, 990, "/home/velxio-build"))

    def test_missing_user_fails_closed(self):
        self._as(0, {"VELXIO_RUST_BUILD_USER": "nobody-here"})
        with self.assertRaises(rc.BuildUserError):
            rc.build_user()

    def test_root_as_build_user_is_refused(self):
        self._as(0, {"VELXIO_RUST_BUILD_USER": "toor"}, fake_pwd("toor", 0, 0, "/root"))
        with self.assertRaises(rc.BuildUserError):
            rc.build_user()


def _plain_dirs(self, chip, user):
    # prepare_dirs without the chown (and without touching CARGO_HOME).
    for sub in ("project", "target", "out"):
        (self.chip_dir(chip) / sub).mkdir(parents=True, exist_ok=True)


class CompileAsBuildUserTests(CompilerCase):
    USER = rc.BuildUser("velxio-build", 990, 991, "/home/velxio-build")

    def test_every_subprocess_runs_as_the_user(self):
        seen = []
        inner = FakeRunner()

        def runner(cmd, **kw):
            seen.append(kw.get("user"))
            kw.pop("user", None)
            return inner(cmd, **kw)
        synced = []
        with mock.patch.object(rc, "build_user", return_value=self.USER), \
                mock.patch.object(rc.RustCompiler, "prepare_dirs", _plain_dirs), \
                mock.patch.object(rc, "sync_workspace_as",
                                  lambda u, d, w: (synced.append(u), rc.sync_workspace(d, w))):
            res = self.build(runner)
        self.assertTrue(res["success"], res)
        self.assertEqual(seen, [self.USER] * 3)
        self.assertEqual(synced, [self.USER])
        for call in inner.calls:
            self.assertEqual(call["env"]["HOME"], "/home/velxio-build")

    def test_missing_user_is_a_server_problem(self):
        with mock.patch.object(rc, "build_user", side_effect=rc.BuildUserError("no such user")):
            res = self.build(FakeRunner())
        self.assertFalse(res["success"])
        self.assertEqual(res["error_kind"], "core_install_failed")

    def test_image_is_written_to_out_dir(self):
        runner = FakeRunner()
        self.build(runner)
        (flash,) = runner.by("save-image")
        self.assertEqual(Path(flash["cmd"][-1]), self.root / "rust-esp32c3" / "out" / "image.bin")


class RunGroupUserTests(unittest.TestCase):
    def _popen(self):
        proc = mock.MagicMock()
        proc.pid = 7
        import io
        proc.stdout, proc.stderr = io.StringIO(""), io.StringIO("")
        proc.wait.return_value = 0
        proc.returncode = 0
        return proc

    def test_user_group_and_no_supplementary_groups(self):
        user = rc.BuildUser("velxio-build", 990, 991, "/h")
        with mock.patch.object(rc.subprocess, "Popen", return_value=self._popen()) as popen, \
                mock.patch.object(rc.os, "name", "posix"), \
                mock.patch.object(rc.os, "killpg", mock.MagicMock(), create=True):
            rc.run_group(["cargo", "build"], cwd="/p", env={}, timeout=5, user=user)
        kw = popen.call_args.kwargs
        self.assertEqual((kw["user"], kw["group"], kw["extra_groups"]), (990, 991, []))
        self.assertTrue(kw["start_new_session"])

    def test_no_user_no_switch(self):
        with mock.patch.object(rc.subprocess, "Popen", return_value=self._popen()) as popen, \
                mock.patch.object(rc.os, "name", "posix"), \
                mock.patch.object(rc.os, "killpg", mock.MagicMock(), create=True):
            rc.run_group(["x"], cwd="/p", env={}, timeout=5)
        self.assertNotIn("user", popen.call_args.kwargs)

    def test_nice_is_a_prefix_not_preexec_fn(self):
        with mock.patch.object(rc.subprocess, "Popen", return_value=self._popen()) as popen, \
                mock.patch.object(rc.os, "name", "posix"), \
                mock.patch.object(rc.shutil, "which", return_value="/usr/bin/nice"), \
                mock.patch.object(rc.os, "killpg", mock.MagicMock(), create=True):
            rc.run_group(["cargo", "build"], cwd="/p", env={}, timeout=5, nice=10)
        self.assertNotIn("preexec_fn", popen.call_args.kwargs)
        self.assertEqual(popen.call_args.args[0], ["/usr/bin/nice", "-n", "10", "cargo", "build"])


class SyncAsUserTests(unittest.TestCase):
    def test_child_runs_as_the_user(self):
        user = rc.BuildUser("velxio-build", 990, 991, "/h")
        done = subprocess.CompletedProcess([], 0, "", "")
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(rc.subprocess, "run", return_value=done) as srun:
            rc.sync_workspace_as(user, Path(tmp), {"Cargo.toml": "a"})
        kw = srun.call_args.kwargs
        self.assertEqual((kw["user"], kw["group"], kw["extra_groups"]), (990, 991, []))
        self.assertEqual(kw["input"], '{"Cargo.toml": "a"}')
        self.assertIn("-I", srun.call_args.args[0])

    def test_child_really_syncs(self):
        # The snippet itself, run as ourselves: imports and writes the files.
        with tempfile.TemporaryDirectory() as tmp:
            proj = Path(tmp) / "p"
            proj.mkdir()
            backend = str(Path(rc.__file__).resolve().parents[2])
            res = subprocess.run(
                [sys.executable, "-I", "-c", rc._SYNC_CHILD, backend, str(proj)],
                input='{"Cargo.toml": "a", "src/main.rs": "m"}', text=True,
                capture_output=True, timeout=60)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual((proj / "src" / "main.rs").read_text(), "m")

    def test_failure_is_raised(self):
        user = rc.BuildUser("velxio-build", 990, 991, "/h")
        bad = subprocess.CompletedProcess([], 1, "", "PermissionError: nope")
        with mock.patch.object(rc.subprocess, "run", return_value=bad):
            with self.assertRaises(RuntimeError):
                rc.sync_workspace_as(user, Path("."), {})


class EnsureDirTests(unittest.TestCase):
    def test_user_dir_is_handed_over(self):
        user = rc.BuildUser("velxio-build", 990, 991, "/h")
        chown = mock.MagicMock()
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(rc.os, "chown", chown, create=True):
            d = Path(tmp) / "project"
            d.mkdir()
            (d / "stale").write_text("root-era file")
            rc._ensure_dir(d, user, owned=True)
            self.assertTrue(d.is_dir())
            # recreated empty rather than chowned recursively
            self.assertFalse((d / "stale").exists())
        chown.assert_called_once_with(d, 990, 991)

    def test_no_user_just_creates(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp) / "a" / "b"
            rc._ensure_dir(d, None, owned=True)
            self.assertTrue(d.is_dir())


class ReadRegularFileTests(unittest.TestCase):
    def test_reads_a_plain_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "f"
            p.write_bytes(b"abc")
            self.assertEqual(rc.read_regular_file(p, 10), b"abc")
            self.assertIsNone(rc.read_regular_file(p, 2))
            self.assertIsNone(rc.read_regular_file(Path(tmp) / "missing", 10))
            self.assertIsNone(rc.read_regular_file(Path(tmp), 10))

    def test_hard_link_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "secret"
            src.write_bytes(b"x")
            link = Path(tmp) / "image.bin"
            try:
                os.link(src, link)
            except (OSError, NotImplementedError):
                self.skipTest("no hard links here")
            self.assertIsNone(rc.read_regular_file(link, 10))

    def test_symlink_is_refused(self):
        if not hasattr(os, "O_NOFOLLOW"):
            self.skipTest("O_NOFOLLOW is POSIX")
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "secret"
            src.write_bytes(b"x")
            link = Path(tmp) / "image.bin"
            link.symlink_to(src)
            self.assertIsNone(rc.read_regular_file(link, 10))


class CargoLockReturnTests(CompilerCase):
    """m1: the editor gets the lock cargo wrote."""

    def _runner_writing_lock(self, text):
        inner = FakeRunner()

        def runner(cmd, **kw):
            if cmd[1] == "build":
                (Path(kw["cwd"]) / "Cargo.lock").write_bytes(text.encode("utf-8"))
            return inner(cmd, **kw)
        return runner

    def test_updated_lock_is_returned(self):
        res = self.build(self._runner_writing_lock("# resolved by cargo\n"))
        self.assertTrue(res["success"])
        self.assertEqual(res["cargo_lock"], "# resolved by cargo\n")

    def test_unchanged_lock_is_not_returned(self):
        res = self.build(self._runner_writing_lock("# lock\n"))  # what project() sends
        self.assertIsNone(res["cargo_lock"])

    def test_lock_without_one_sent(self):
        files = [f for f in project() if f["name"] != "Cargo.lock"]
        with mock.patch.object(rc, "run_group", self._runner_writing_lock("# new\n")):
            res = run(self.compiler.compile(files, "esp32:esp32:esp32c3"))
        self.assertEqual(res["cargo_lock"], "# new\n")

    def test_route_passes_it_through(self):
        from app.api.routes.compile import CompileResponse
        r = CompileResponse(success=True, stdout="", stderr="", cargo_lock="# x\n")
        self.assertEqual(r.cargo_lock, "# x\n")


class DeadlineAfterLockTests(CompilerCase):
    """m8: a build queued behind another is not charged for the wait."""

    def test_queued_build_gets_the_whole_budget(self):
        clock = FakeClock()
        runner = FakeRunner(clock=clock, cost={"build": 700})

        async def two():
            return await asyncio.gather(
                self.compiler.compile(project(), "esp32:esp32:esp32c3"),
                self.compiler.compile(project(), "esp32:esp32:esp32c3"),
            )
        with mock.patch.object(rc, "_now", clock), mock.patch.object(rc, "run_group", runner):
            results = run(two())
        self.assertTrue(all(r["success"] for r in results), results)
        b1, b2 = runner.by("build")
        self.assertAlmostEqual(b1["timeout"], rc.BUILD_TIMEOUT_S)
        # Before m8 this was 720 - 700 = 20 s.
        self.assertAlmostEqual(b2["timeout"], rc.BUILD_TIMEOUT_S)


class ProjectSizeTests(unittest.TestCase):
    def test_total_size_cap(self):
        big = "x" * (rc.MAX_FILE_BYTES - 10)
        files = [{"name": "Cargo.toml", "content": "a"}] + [
            {"name": f"src/f{i}.rs", "content": big} for i in range(17)]
        with self.assertRaises(rc.RustPathError) as cm:
            rc.validate_project_files(files)
        self.assertIn("16 MB", str(cm.exception))

    def test_file_count_cap(self):
        files = [{"name": "Cargo.toml", "content": "a"}] + [
            {"name": f"src/f{i}.rs", "content": ""} for i in range(rc.MAX_PROJECT_FILES)]
        with self.assertRaises(rc.RustPathError):
            rc.validate_project_files(files)

    def test_nginx_allows_a_full_project(self):
        conf = (REPO / "docker" / "nginx.conf").read_text(encoding="utf-8")
        m = re.search(r"location /api/compile/ \{[^}]*client_max_body_size (\d+)m;", conf)
        self.assertIsNotNone(m, "nginx needs a client_max_body_size for /api/compile/")
        self.assertGreater(int(m.group(1)) * 1024 * 1024, rc.MAX_PROJECT_BYTES)


class VirtualWorkspaceTests(unittest.TestCase):
    """n4: a virtual manifest cannot have default-run; do not suggest it."""

    def test_message_for_a_virtual_workspace(self):
        from test_rust_compiler import artifact
        arts = [artifact(name="a", exe="/a", package_id="p1"),
                artifact(name="b", exe="/b", package_id="p2")]
        meta = {"packages": [], "workspace_members": ["p1", "p2"], "resolve": {"root": None}}
        elf, err = rc.select_elf(arts, meta)
        self.assertIsNone(elf)
        self.assertIn("virtual workspace", err)
        self.assertNotIn("default-run", err)


class ToolchainVersionTests(unittest.TestCase):
    """n3: one version, written in four places."""

    def test_versions_agree(self):
        v = rc.RUST_TOOLCHAIN
        docker = (REPO / "Dockerfile.standalone").read_text(encoding="utf-8")
        self.assertIn(f"ARG RUST_TOOLCHAIN={v}", docker)
        regen = (REPO / "scripts" / "regen-rust-template.sh").read_text(encoding="utf-8")
        self.assertIn(f"TOOLCHAIN={v}", regen)
        tc = (REPO / "backend" / "app" / "services" / "rust-template" / "rust-toolchain.toml")
        self.assertRegex(tc.read_text(encoding="utf-8"), rf'channel\s*=\s*"{re.escape(v)}"')

    def test_esp_toolchain_version_agrees(self):
        docker = (REPO / "Dockerfile.standalone").read_text(encoding="utf-8")
        self.assertIn(f"ARG ESP_RUST_VERSION={rc.ESP_RUST_VERSION}", docker)
        self.assertEqual(rc.RUST_CHIPS["esp32s3"]["toolchain"], rc.ESP_RUST_TOOLCHAIN)

    def test_seed_installs_both_chip_targets(self):
        # m2: `cargo c6` on a fresh machine needs the imac target. The S3's
        # Xtensa target comes with the `esp` toolchain, not with rustup.
        tc = (REPO / "backend" / "app" / "services" / "rust-template"
              / "rust-toolchain.toml").read_text(encoding="utf-8")
        for chip in rc.RUST_CHIPS.values():
            if chip["toolchain"] == rc.RUST_TOOLCHAIN:
                self.assertIn(chip["triple"], tc)


if __name__ == "__main__":
    unittest.main()
