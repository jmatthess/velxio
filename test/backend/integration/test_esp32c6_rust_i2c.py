"""Build and run a real esp-hal I2C probe, not just Arduino's Wire path."""
import asyncio
import base64
import importlib.util
import sys
import tempfile
from pathlib import Path

import pytest

from app.services.rust_compiler import RustCompiler

pytestmark = pytest.mark.integration
HERE = Path(__file__).resolve().parent


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


gate = _load('_rust_i2c_gate', 'test_esp32c6_rust_emulation.py')
build = _load('_rust_i2c_build', 'test_rust_lane_real.py')
matrix = _load('_rust_i2c_matrix', 'test_esp32_component_matrix.py')


def test_esp_hal_i2c_bursts_and_repeated_start(monkeypatch):
    gate.need_lib()
    revision = matrix.c6_revision(gate.LIB)
    if revision < 10:
        gate.skip_or_fail(f'Rust I2C requires C6 capability revision 10 for received ACK status (found {revision})')
    if build._why_not is not None:
        gate.skip_or_fail(build._why_not)
    monkeypatch.setenv('VELXIO_RUST_ENABLE', '1')
    files = build._template_files()
    source = (HERE / 'fixtures' / 'rust_i2c_probe.rs').read_text(encoding='utf-8')
    for file in files:
        if file['name'] == 'src/bin/main.rs':
            file['content'] = source
            break
    # Root drops privileges for builds. pytest's private /tmp/pytest-of-root
    # parent is deliberately not traversable by that build user.
    with tempfile.TemporaryDirectory(prefix='velxio-rust-i2c-') as directory:
        compiler = RustCompiler(build_root=Path(directory))
        result = asyncio.run(compiler.compile(files, 'esp32:esp32:XIAO_ESP32C6'))
    assert result['success'], result.get('stderr') or result
    firmware = base64.b64decode(result['binary_content'])
    run = gate.Run(firmware, seconds=30, firmware_kind='rust', stop_line='RUST I2C PASS', sensors=[
        {'sensor_type': 'ssd1306', 'pin': 200, 'addr': 0x3C},
        {'sensor_type': 'bmp280', 'pin': 276, 'addr': 0x76},
    ])
    lines = [line for _, line in run.lines]
    report = '\n'.join(lines[-25:] + run.stderr[-40:])
    assert 'RUST I2C 100 PASS' in lines, report
    assert 'RUST I2C 400 PASS' in lines, report
    assert 'RUST I2C 1000 PASS' in lines, report
    assert 'RUST I2C PASS' in lines, report
    oled_writes = [event['data'] for event in run.i2c_transactions if event.get('addr') == 0x3C]
    assert oled_writes == [[0x40, *range(1 + offset, 96 + offset)] for offset in range(3)], (
        oled_writes, report
    )
