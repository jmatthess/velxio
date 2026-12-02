"""RMT must observe SPI's physical deadlines rather than vCPU dispatch jitter."""
import importlib.util
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.integration
HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('_spi_timing_matrix', HERE / 'test_esp32_component_matrix.py')
matrix = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = matrix
_spec.loader.exec_module(matrix)


def test_fractional_half_periods_survive_the_clock_source_switch():
    family = matrix.FAMILIES['esp32-c6']
    lib = matrix.find_lib(family)
    if lib is None or matrix.WORKER is None:
        matrix._skip('C6 library, ROM and worker required')
    if matrix.c6_revision(lib) < 6:
        matrix._skip('RMT capture and same-board nets require C6 revision 6')
    source = (HERE / 'fixtures' / 'spi_clock_probe.ino').read_text(encoding='utf-8')
    source = source.replace('{', '{{').replace('}', '}}')
    case = matrix.Case('spi_clock_deadlines', None, None, 'SPI', source,
                       {'esp32-c6': {}}, lambda run, pins: False)
    firmware = matrix.image_for(case, family)
    run = matrix.Run(family, lib, matrix.WORKER, firmware, board_nets=[[0, 1], [2, 21]])

    def captured(r):
        return sum(line.startswith('SPI CLOCK ') for line in r.after_ready()) >= 3

    assert run.drive([], captured, boot_s=45, run_s=10), run.report()
    rows = [dict(item.split('=') for item in line.split()[2:])
            for line in run.after_ready() if line.startswith('SPI CLOCK ')]
    assert len(rows) == 3, run.report()
    for i, row in enumerate(rows):
        expected_ticks = 10 if i == 0 else 5
        assert int(row['hz']) == (4000000 if i == 0 else 8000000), run.report()
        assert all(int(row[key]) == expected_ticks for key in ('hmin', 'hmax', 'lmin', 'lmax')), run.report()
        assert int(row['levels']) == 31 and int(row['mismatches']) == 0, run.report()


def test_gdma_idle_tx_fifo_matches_measured_capacity():
    family = matrix.FAMILIES['esp32-c6']
    lib = matrix.find_lib(family)
    if lib is None or matrix.WORKER is None or matrix.c6_revision(lib) < 12:
        matrix._skip('C6 GDMA FIFO capacity model, ROM and worker required')
    source = (HERE / 'fixtures' / 'gdma_tx_fifo_probe.ino').read_text(encoding='utf-8')
    case = matrix.Case('gdma_tx_fifo', None, None, 'SPI',
                       source.replace('{', '{{').replace('}', '}}'),
                       {'esp32-c6': {}}, lambda run, pins: False)
    run = matrix.Run(family, lib, matrix.WORKER, matrix.image_for(case, family))
    statuses = {0: 0x07800002, 1: 0x07000004, 2: 0x06000008, 3: 0x0400000C,
                4: 0x10, 16: 0x40, 23: 0x5C, 24: 0x61, 25: 0x61, 128: 0x61}
    expected = [(channel, size, status) for channel in range(3) for size, status in statuses.items()]
    assert run.drive([], lambda r: sum(line.startswith('GDMA FIFO ') for line in r.after_ready()) >= len(expected),
                     boot_s=45, run_s=5), run.report()
    rows = [line.split()[2:] for line in run.after_ready() if line.startswith('GDMA FIFO ')]
    assert [(int(channel), int(size), int(status, 16)) for channel, size, status in rows] == expected, run.report()
