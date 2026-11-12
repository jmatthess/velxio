"""
CompileResponse carries the failure class every caller used to re-derive.

_classify_compile_error() has always mapped compiler output to a stable
error_kind, but only the analytics event ever saw it. Anything reading the
API (the editor, the agent, an MCP client) had to grep stderr again, and a
grep is where "the build server could not install the core" turns into "your
sketch is wrong". The class now rides the response, filled in by the model
validator so no construction site can forget it.

Run from the repo root:
    python -m pytest test/backend/unit/test_compile_error_kind.py -v
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent.parent.parent / 'backend'))

from app.api.routes.compile import CompileResponse, _classify_compile_error

KINDS = {
    "missing_library", "core_install_failed", "linker_error",
    "syntax_error", "compile_error", "unknown",
}


def failure(stderr: str = "", error: str | None = None, **kw) -> CompileResponse:
    return CompileResponse(success=False, stdout="", stderr=stderr, error=error, **kw)


class ClassifierTests(unittest.TestCase):
    def test_every_class_is_one_of_the_closed_six(self):
        samples = [
            "fatal error: DHT.h: No such file or directory",
            "Failed to install core esp32:esp32",
            "undefined reference to `setup'",
            "error: expected ';' before '}' token",
            "error: 'digitalWrite' was not declared in this scope",
            "the build stopped for reasons nobody wrote down",
        ]
        got = {_classify_compile_error(s, None) for s in samples}
        self.assertEqual(got, KINDS)

    def test_the_kinds_that_change_what_a_caller_should_do(self):
        # A missing header is the agent's to fix (declare the library); a core
        # install failure is the build server's and rewriting code cannot fix
        # it. Telling them apart is the whole point of the field.
        self.assertEqual(
            _classify_compile_error("fatal error: DHT.h: No such file or directory", None),
            "missing_library",
        )
        self.assertEqual(
            _classify_compile_error("", "Failed to install required core: esp32:esp32"),
            "core_install_failed",
        )


class ResponseTests(unittest.TestCase):
    def test_a_failed_response_carries_the_class(self):
        self.assertEqual(
            failure(stderr="fatal error: Adafruit_GFX.h: No such file or directory").error_kind,
            "missing_library",
        )
        self.assertEqual(
            failure(error="Failed to install required core: esp32:esp32").error_kind,
            "core_install_failed",
        )
        self.assertEqual(failure(stderr="undefined reference to `loop'").error_kind, "linker_error")
        self.assertEqual(failure(stderr="error: expected ';' before '}'").error_kind, "syntax_error")
        self.assertEqual(failure(stderr="nothing recognisable here").error_kind, "unknown")

    def test_success_never_carries_a_class(self):
        ok = CompileResponse(
            success=True, stdout="Sketch uses 1234 bytes", stderr="error: this is stale output",
            hex_content="abc",
        )
        self.assertIsNone(ok.error_kind)

    def test_an_explicit_class_is_kept(self):
        # The compilers may know better than a regex over their own output.
        self.assertEqual(failure(stderr="fatal error: x.h", error_kind="linker_error").error_kind,
                         "linker_error")

    def test_the_field_survives_the_serialisation_the_api_and_the_job_store_use(self):
        # Async compiles are handed back through model_dump(), so a field that
        # only existed on the object would reach half the callers.
        dumped = failure(stderr="fatal error: DHT.h: No such file or directory").model_dump()
        self.assertEqual(dumped["error_kind"], "missing_library")
        self.assertEqual(CompileResponse(**dumped).error_kind, "missing_library")

    def test_negative_control_the_classifier_is_what_fills_it(self):
        # If the validator stopped calling the classifier, this stderr (which
        # only the classifier can read) would come back as None or "unknown"
        # and the assertion above would be the only thing to notice.
        self.assertIsNone(CompileResponse(success=True, stdout="", stderr="").error_kind)
        self.assertEqual(failure(stderr="").error_kind, "unknown")


class RustLaneTests(unittest.TestCase):
    """The Rust lane sets error_kind itself (docs/rust-compile-contract.md):
    rustc's text would fool the C-oriented regex (`error[E0433]` has no
    "fatal error:", an unknown crate is not "No such file or directory")."""

    def setUp(self):
        from app.services import rust_compiler
        self.classify = rust_compiler.classify_failure

    @staticmethod
    def err(code=None, message="", rendered=""):
        return {"level": "error", "message": message, "rendered": rendered,
                "code": {"code": code} if code else None}

    def test_rust_kinds_are_inside_the_closed_set(self):
        got = {
            self.classify([self.err("E0463", "can't find crate for `foo`")], ""),
            self.classify([self.err(None, "linking with `rust-lld` failed: exit status: 1")], ""),
            self.classify([self.err("E0308", "mismatched types")], ""),
            self.classify([], "error: no matching package named `foo` found"),
            self.classify([], ""),
        }
        self.assertEqual(got, {"missing_library", "linker_error", "compile_error", "unknown"})
        self.assertTrue(got <= KINDS)

    def test_unresolved_crate(self):
        self.assertEqual(
            self.classify([self.err("E0433", "failed to resolve: use of unresolved module or unlinked crate `heapless`",
                                    "error[E0433]: failed to resolve: use of unresolved module or unlinked crate `heapless`")], ""),
            "missing_library",
        )
        self.assertEqual(self.classify([], "error: failed to select a version for the requirement `esp-hal = \"^9\"`"),
                         "missing_library")

    def test_a_crate_error_beats_a_type_error_in_the_same_build(self):
        msgs = [self.err("E0308", "mismatched types"),
                self.err("E0463", "can't find crate for `foo`")]
        self.assertEqual(self.classify(msgs, ""), "missing_library")

    def test_undefined_symbol_is_a_linker_error(self):
        self.assertEqual(
            self.classify([self.err(None, "linking with `rust-lld` failed",
                                    "rust-lld: error: undefined symbol: _start_rust")], ""),
            "linker_error",
        )

    def test_cargo_only_failure(self):
        self.assertEqual(self.classify([], "error: failed to parse manifest at `/p/Cargo.toml`"),
                         "compile_error")

    def test_the_rust_kind_rides_the_response_unchanged(self):
        # The regex would call this "compile_error" (it sees "error:"); the
        # lane knows it is a missing crate, and the explicit value must win.
        r = failure(stderr="error[E0433]: failed to resolve: use of unresolved module or unlinked crate `x`",
                    error_kind="missing_library", diagnostics=[])
        self.assertEqual(r.error_kind, "missing_library")
        self.assertEqual(CompileResponse(**r.model_dump()).error_kind, "missing_library")

    def test_disabled_lane_is_the_servers_problem(self):
        r = failure(error="Rust builds are disabled on this server", error_kind="core_install_failed")
        self.assertEqual(r.error_kind, "core_install_failed")

    def test_diagnostics_field(self):
        d = [{"file": "src/bin/main.rs", "line": 1, "col": 1, "end_line": 1, "end_col": 2,
              "level": "error", "code": "E0308", "message": "mismatched types"}]
        r = failure(stderr="error[E0308]: mismatched types", error_kind="compile_error", diagnostics=d)
        self.assertEqual(r.model_dump()["diagnostics"], d)
        self.assertIsNone(failure(stderr="x").diagnostics)


if __name__ == "__main__":
    unittest.main()
