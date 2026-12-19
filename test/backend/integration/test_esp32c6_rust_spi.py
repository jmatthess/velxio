"""Run real C3/C6 esp-hal SPI transfers through nets in the production worker."""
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


gate = _load('_rust_spi_gate', 'test_esp32c6_rust_emulation.py')
build = _load('_rust_spi_build', 'test_rust_lane_real.py')
matrix = _load('_rust_spi_matrix', 'test_esp32_component_matrix.py')


@pytest.mark.parametrize('chip', ['esp32c3', 'esp32c6'])
@pytest.mark.parametrize('dma_channel', [0, 1, 2])
def test_esp_hal_spi_modes_bit_orders_and_fifo_boundaries(monkeypatch, chip, dma_channel):
    lib = gate._find_lib(chip)
    if lib is None or gate.WORKER is None:
        gate.skip_or_fail(f'{chip} ROM, RISC-V library and worker required for Rust SPI')
    if matrix.library_capability(lib, 'velxio_cap_c3_spi') < 1:
        gate.skip_or_fail('Rust SPI requires the shared SPI/GDMA model (patch 0036 or later)')
    monkeypatch.setattr(gate, 'LIB', lib)
    if build._why_not is not None:
        gate.skip_or_fail(build._why_not)
    monkeypatch.setenv('VELXIO_RUST_ENABLE', '1')
    monkeypatch.setattr(gate, 'MACHINE', f'{chip}-picsimlab')
    files = build._template_files()
    source = (HERE / 'fixtures' / 'rust_spi_probe.rs').read_text(encoding='utf-8')
    source = source.replace('spi.with_dma(p.DMA_CH0)', f'spi.with_dma(p.DMA_CH{dma_channel})')
    source = source.replace('const DMA_CHANNEL: usize = 0;', f'const DMA_CHANNEL: usize = {dma_channel};')
    for file in files:
        if file['name'] == 'src/bin/main.rs':
            file['content'] = source
            break
    with tempfile.TemporaryDirectory(prefix='velxio-rust-spi-') as directory:
        compiler = RustCompiler(build_root=Path(directory))
        result = asyncio.run(compiler.compile(files, f'esp32:esp32:XIAO_{chip.upper()}'))
    assert result['success'], result.get('stderr') or result
    firmware = base64.b64decode(result['binary_content'])
    if dma_channel == 0:
        open_bus = gate.Run(firmware, seconds=30, firmware_kind='rust',
                            stop_line='RUST SPI FIRST RX FF')
        open_lines = [line for _, line in open_bus.lines]
        assert 'RUST SPI FIRST RX FF' in open_lines, '\n'.join(open_lines + open_bus.stderr)
    run = gate.Run(firmware, seconds=60, firmware_kind='rust', board_nets=[[0, 1]],
                   stop_line='RUST SPI PASS')
    lines = [line for _, line in run.lines]
    report = '\n'.join(lines[-30:] + run.stderr[-30:])
    assert 'RUST SPI FIRST RX 96' in lines, report
    for mhz in (1, 8):
        for mode in range(4):
            for order in range(2):
                assert f'RUST SPI mhz={mhz} mode={mode} order={order} PASS' in lines, report
    assert 'RUST SPI DMA BANKS PASS' in lines, report
    if chip == 'esp32c3':
        assert 'RUST SPI DMA IRQ PASS' in lines, report
    for mode in range(4):
        for length in (1, 63, 64, 65, 96, 4092, 4093, 4097):
            assert f'RUST SPI DMA mode={mode} len={length} PASS' in lines, report
    assert 'RUST SPI PASS' in lines, report
