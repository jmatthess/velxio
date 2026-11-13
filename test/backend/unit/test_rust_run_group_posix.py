"""
test_rust_run_group_posix.py: run_group really kills the whole process tree
(review M4). RunGroupTests in test_rust_compiler.py mock Popen; this starts a
real `sh` with background `sleep` children and grandchildren, the shape cargo
leaves behind (rustc, build scripts, the linker), and checks every one of
them is gone after a timeout and after a normal exit.

POSIX only (process groups); skipped on Windows. Needs only the standard
library and `sh` / `sleep`.
"""

from __future__ import annotations

import os
import shutil
import tempfile
import time
import unittest
from pathlib import Path

from app.services import rust_compiler as rc


def _alive(pid: int) -> bool:
    """True while `pid` runs (a zombie waiting to be reaped counts as dead)."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
        return stat.rsplit(")", 1)[1].split()[0] != "Z"
    except OSError:
        return True  # no /proc (macOS): kill(0) succeeded


def _wait_dead(pids: list[int], within: float = 5.0) -> list[int]:
    end = time.monotonic() + within
    left = list(pids)
    while left and time.monotonic() < end:
        left = [p for p in left if _alive(p)]
        if left:
            time.sleep(0.05)
    return left


def _read_pids(path: Path, want: int, within: float = 5.0) -> list[int]:
    end = time.monotonic() + within
    while time.monotonic() < end:
        try:
            pids = [int(x) for x in path.read_text().split()]
        except (OSError, ValueError):
            pids = []
        if len(pids) >= want:
            return pids
        time.sleep(0.05)
    raise AssertionError(f"only {path.read_text() if path.exists() else ''!r} in the pid file")


@unittest.skipIf(os.name == "nt" or not hasattr(os, "killpg"), "process groups are POSIX")
@unittest.skipUnless(shutil.which("sh") and shutil.which("sleep"), "needs sh and sleep")
class RealProcessTreeTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.pidfile = self.tmp / "pids"
        self.env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
        self.pids: list[int] = []

    def tearDown(self):
        for pid in self.pids:  # never leave a sleep behind, pass or fail
            try:
                os.kill(pid, 9)
            except OSError:
                pass
        self._tmp.cleanup()

    def _tree_script(self, tail: str) -> str:
        # a child sleep, plus a sub-shell that starts a grandchild sleep
        p = self.pidfile
        return (f'sleep 60 & echo $! >> "{p}"; '
                f'sh -c \'sleep 60 & echo $! >> "{p}"; wait\' & echo $! >> "{p}"; '
                + tail)

    def test_timeout_kills_children_and_grandchildren(self):
        t0 = time.monotonic()
        res = rc.run_group(["sh", "-c", self._tree_script("wait")],
                           cwd=str(self.tmp), env=self.env, timeout=1.0)
        took = time.monotonic() - t0
        self.assertTrue(res.timed_out)
        self.assertLess(took, 20, "run_group did not return promptly after the timeout")
        self.pids = _read_pids(self.pidfile, 3)
        self.assertEqual(_wait_dead(self.pids), [], "processes survived the group kill")

    def test_normal_exit_leaves_no_stray_process(self):
        # The shell exits at once; its background sleeps hold the pipes open.
        t0 = time.monotonic()
        res = rc.run_group(["sh", "-c", self._tree_script("sleep 0.5; exit 0")],
                           cwd=str(self.tmp), env=self.env, timeout=30)
        took = time.monotonic() - t0
        self.assertFalse(res.timed_out)
        self.assertEqual(res.returncode, 0)
        self.assertLess(took, 20, "a stray grandchild kept run_group waiting")
        self.pids = _read_pids(self.pidfile, 3)
        self.assertEqual(_wait_dead(self.pids), [], "background processes outlived the run")


if __name__ == "__main__":
    unittest.main()
