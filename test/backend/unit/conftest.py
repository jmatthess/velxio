"""Shared fixtures for the backend unit tests."""
import pytest


@pytest.fixture(autouse=True)
def _no_inherited_rust_build_user(monkeypatch):
    # The Docker image sets VELXIO_RUST_BUILD_USER=velxio-build for the
    # running backend. Unit tests run inside that image must not inherit it:
    # each test that wants a build user sets it itself.
    monkeypatch.delenv("VELXIO_RUST_BUILD_USER", raising=False)
