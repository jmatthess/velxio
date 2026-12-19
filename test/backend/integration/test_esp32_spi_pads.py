"""SPI SCLK and hardware CS must reach jumpered GPIOs, not only the byte shim."""
import base64
import importlib.util
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.integration
HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('_spi_pad_matrix', HERE / 'test_esp32_component_matrix.py')
matrix = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = matrix
_spec.loader.exec_module(matrix)


@pytest.mark.parametrize('chip', ['esp32-c3', 'esp32-c6'])
def test_spi_clock_and_chip_select_reach_gpio_interrupts(chip):
    family = matrix.FAMILIES[chip]
    lib = matrix.find_lib(family)
    if lib is None or matrix.WORKER is None:
        matrix._skip(f'{chip} library, ROM and worker required')
    source = (HERE / 'fixtures' / 'spi_pad_probe.ino').read_text(encoding='utf-8')
    source = source.replace('{', '{{').replace('}', '}}')
    case = matrix.Case('spi_pad_interrupts', None, None, 'SPI', source,
                       {chip: {}}, lambda run, pins: False)
    firmware = matrix.image_for(case, family)
    run = matrix.Run(family, lib, matrix.WORKER, firmware,
                     board_nets=[[0, 1], [2, 3], [7, 4]])
    assert run.drive([], lambda r: 'SPI PAD DONE' in r.after_ready(),
                     boot_s=45, run_s=10), run.report()
    lines = run.after_ready()
    assert 'SPI PAD GPIO edges=4' in lines, run.report()
    for mode in range(4):
        expected = (f'SPI PAD mode={mode} clk_edges=64 cs_edges=2 '
                    f'idle={int(mode >= 2)} cs=1 mismatches=0')
        assert expected in lines, run.report()
    for cs in range(6):
        for polarity in range(2):
            expected = (f'SPI CS index={cs} polarity={polarity} clk_edges=64 '
                        f'cs_edges=2 cs={1 - polarity} mismatches=0')
            assert expected in lines, run.report()


@pytest.mark.parametrize('chip', ['esp32-c3', 'esp32-c6'])
def test_spi_keep_active_preserves_one_slave_transaction(chip):
    family = matrix.FAMILIES[chip]
    lib = matrix.find_lib(family)
    if lib is None or matrix.WORKER is None:
        matrix._skip(f'{chip} library, ROM and worker required')
    source = (HERE / 'fixtures' / 'spi_cs_hold_probe.ino').read_text(encoding='utf-8')
    case = matrix.Case('spi_cs_hold', None, None, 'SPI',
                       source.replace('{', '{{').replace('}', '}}'),
                       {chip: {}}, lambda run, pins: False)
    firmware = matrix.image_for(case, family)
    wasm = HERE.parent / 'unit' / 'fixtures' / 'board_buses_worker' / 'spi-probe.wasm'
    slave = {'sensor_type': 'custom-chip', 'pin': 50, 'component_id': 'hold-probe',
             'wasm_b64': base64.b64encode(wasm.read_bytes()).decode('ascii'),
             'attrs': {'sig': 160}, 'pin_map': {'CS': 7, 'SCK': 2, 'MOSI': 0, 'MISO': 1},
             'nets': [], 'uart_map': {}}
    run = matrix.Run(family, lib, matrix.WORKER, firmware,
                     sensors=[slave], board_nets=[[7, 4]])
    assert run.drive([], lambda r: 'SPI HOLD DONE' in r.after_ready(),
                     boot_s=45, run_s=10), run.report()
    logs = [e['text'] for e in run.of('chip_log')]
    report = run.report() + '\n' + '\n'.join(logs)
    assert 'SPI HOLD keep=1 cs_edges=1 cs=0 rx=A0A1A2A3' in run.after_ready(), report
    assert 'SPI HOLD keep=0 cs_edges=1 cs=1 rx=A4A5A6A7' in run.after_ready(), report
    assert 'probe a0 rx=11 22 33 44 55 66 77 88' in logs, report
