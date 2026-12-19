"""
test_rust_lane_real.py: the Rust build lane against the real tools (review M4).

Every unit test replaces cargo and espflash with a fake (FakeRunner), so a
change in cargo's `--locked` wording, an espflash flag or an esp-hal release
that breaks the seed would pass them all. This builds the seed template
(backend/app/services/rust-template) through RustCompiler exactly as the
route does, for native C3/C6 boards and a C6 download override, and runs
`espflash save-image` through the elf-to-image path on the ELF it produced.

Needs cargo with the pinned toolchain (rust_compiler.RUST_TOOLCHAIN, both
riscv32 targets) and espflash, on PATH or in VELXIO_CARGO_BIN. Network on the
first run (crates). Skipped when cargo or espflash is missing, unless
VELXIO_REQUIRE_RUST=1 (CI), which makes missing tools a failure.

    pytest test/backend/integration/test_rust_lane_real.py -v

Inside the dev container (the image ships no tests and no pytest):

    docker cp test/backend velxio-dev:/tmp/backend-tests
    docker exec velxio-dev pip install -q pytest
    docker exec -w /tmp velxio-dev python -m pytest -v -p no:cacheprovider \\
        backend-tests/integration/test_rust_lane_real.py
"""
from __future__ import annotations

import asyncio
import base64
import os
import subprocess
import tempfile
from pathlib import Path
from unittest import mock

import pytest

from app.services import rust_compiler as rc

ROOT = Path(__file__).resolve().parents[3]
# In the repo the template sits beside the tests; copied into the container
# (docstring above) only the installed backend has it.
TEMPLATE = ROOT / 'backend' / 'app' / 'services' / 'rust-template'
if not (TEMPLATE / 'Cargo.toml').is_file():
    TEMPLATE = Path(rc.__file__).resolve().parent / 'rust-template'
BUILD_TIMEOUT = rc.BUILD_TIMEOUT_S + 60


def _toolchain_ready() -> str | None:
    """None when cargo (pinned toolchain) and espflash can run, else why not."""
    cargo, espflash = rc.find_tool('cargo'), rc.find_tool('espflash')
    if not cargo:
        return 'cargo not on PATH'
    if not espflash:
        return 'espflash not on PATH'
    env = rc.base_env()
    env.update(RUSTUP_TOOLCHAIN=rc.RUST_TOOLCHAIN, RUSTUP_AUTO_INSTALL='0')
    try:
        res = subprocess.run([cargo, '--version'], env=env, capture_output=True,
                             text=True, timeout=60)
    except (OSError, subprocess.SubprocessError) as exc:
        return f'cargo does not run: {exc}'
    if res.returncode != 0:
        return f'toolchain {rc.RUST_TOOLCHAIN} not installed ({res.stderr.strip()[:200]})'
    return None


_why_not = _toolchain_ready()
pytestmark = pytest.mark.integration


@pytest.fixture(scope='module', autouse=True)
def require_tools():
    if _why_not is not None:
        if os.environ.get('VELXIO_REQUIRE_RUST', '') not in ('', '0'):
            pytest.fail(f'VELXIO_REQUIRE_RUST=1: {_why_not}')
        pytest.skip(_why_not)


def _template_files() -> list[dict[str, str]]:
    files = []
    for p in sorted(TEMPLATE.rglob('*')):
        if not p.is_file():
            continue
        rel = p.relative_to(TEMPLATE).as_posix()
        if rel == 'PHASE0.md':
            continue
        files.append({'name': rel, 'content': p.read_text(encoding='utf-8')})
    return files


@pytest.fixture(scope='module')
def build_root():
    with tempfile.TemporaryDirectory(prefix='velxio-rust-it-') as tmp:
        yield Path(tmp)


@pytest.fixture(scope='module')
def env_patch():
    # Reuse the developer's crate cache; the image's is /var/cache/cargo.
    cargo_home = os.environ.get('VELXIO_CARGO_HOME') or os.environ.get('CARGO_HOME') \
        or str(Path.home() / '.cargo')
    with mock.patch.dict(os.environ, {'VELXIO_RUST_ENABLE': '1',
                                      'VELXIO_CARGO_HOME': cargo_home}):
        yield


def _merged_image_ok(image: bytes) -> None:
    # bootloader at 0x0, partition table at 0x8000, app at 0x10000
    assert image[:1] == b'\xe9', 'no bootloader image header at 0x0'
    assert image[0x8000:0x8002] == b'\xaa\x50', 'no partition table at 0x8000'
    assert image[0x10000:0x10001] == b'\xe9', 'no app image header at 0x10000'
    assert not image.endswith(b'\xff')


@pytest.mark.parametrize('chip,board,rust_chip', [
    ('esp32c3', 'esp32:esp32:XIAO_ESP32C3', None),
    ('esp32c6', 'esp32:esp32:XIAO_ESP32C6', None),
    ('esp32c6', 'esp32:esp32:XIAO_ESP32C3', 'esp32c6'),   # the download-only C6 image
])
def test_seed_template_builds(build_root, env_patch, chip, board, rust_chip):
    compiler = rc.RustCompiler(build_root=build_root)
    res = asyncio.run(asyncio.wait_for(
        compiler.compile(_template_files(), board, rust_chip=rust_chip),
        timeout=BUILD_TIMEOUT))
    assert res['success'], (res['error'], res['stderr'][-3000:], res['stdout'][-3000:])
    assert res['chip'] == chip
    assert res['diagnostics'] == [] or all(d['level'] == 'warning' for d in res['diagnostics'])
    _merged_image_ok(base64.b64decode(res['binary_content']))
    # The seed's lock is current: cargo must not have rewritten it.
    assert res['cargo_lock'] is None, 'the seed Cargo.lock is stale for its Cargo.toml'


def test_espflash_save_image_on_the_built_elf(build_root, env_patch):
    elf = (build_root / 'rust-esp32c3' / 'target' / 'riscv32imc-unknown-none-elf'
           / 'release' / 'velxio_rust')
    if not elf.is_file():
        pytest.skip('the C3 build above did not run')
    data = elf.read_bytes()
    assert rc.check_riscv_elf(data) is None
    res = asyncio.run(rc.elf_to_image(data, 'esp32c3'))
    assert res['success'], res
    _merged_image_ok(base64.b64decode(res['binary_content']))
