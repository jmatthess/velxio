"""Check the UART stop-to-start interval against a physical C6 capture."""
import re
from pathlib import Path

import pytest

from . import test_esp32_component_matrix as matrix

pytestmark = pytest.mark.integration


@pytest.mark.parametrize('format_name,stop_ticks', [
    ('8N1', 8340),
    ('8E1', 8344),
    ('8N2', 16676),
])
def test_queued_uart_frames_include_two_prescaled_cycles(format_name, stop_ticks):
    family = matrix.FAMILIES['esp32-c6']
    lib = matrix.find_lib(family)
    if lib is None or matrix.WORKER is None or matrix.c6_revision(lib) < 14:
        matrix._skip('C6 queued UART timing, ROM and worker required')

    source = Path(__file__).with_name('fixtures').joinpath('uart_queued_probe.ino')
    sketch = source.read_text(encoding='utf-8').replace('UART_TEST_FORMAT', f'SERIAL_{format_name}')
    sketch = sketch.replace('{', '{{').replace('}', '}}')
    case = matrix.Case('uart_queued', None, None, 'UART', sketch,
                       {'esp32-c6': {}}, lambda run, pins: False)
    run = matrix.Run(family, lib, matrix.WORKER, matrix.image_for(case, family),
                     board_nets=[[2, 21]])
    assert run.drive([], lambda r: any(line.startswith('UART QUEUED ') for line in r.after_ready()),
                     boot_s=45, run_s=5), run.report()
    assert f'UART QUEUED stop={stop_ticks} high=1 next=8332 low=1' in run.after_ready(), run.report()


def test_tx_done_uses_fractional_frame_width():
    family = matrix.FAMILIES['esp32-c6']
    lib = matrix.find_lib(family)
    if lib is None or matrix.WORKER is None or matrix.c6_revision(lib) < 15:
        matrix._skip('C6 UART frame timing, ROM and worker required')
    source = Path(__file__).with_name('fixtures') / 'uart_tx_done_probe.ino'
    sketch = source.read_text(encoding='utf-8').replace('{', '{{').replace('}', '}}')
    case = matrix.Case('uart_tx_done', None, None, 'UART', sketch,
                       {'esp32-c6': {}}, lambda run, pins: False)
    run = matrix.Run(family, lib, matrix.WORKER, matrix.image_for(case, family))
    assert run.drive([], lambda r: any(line.startswith('UART DONE ') for line in r.after_ready()),
                     boot_s=45, run_s=45), run.report()
    match = next((re.fullmatch(r'UART DONE delta=(\d+)', line)
                  for line in run.after_ready() if line.startswith('UART DONE ')), None)
    # Fraction 6 extends three bits (19.2 us). Averaging gives 24 us.
    assert match and 17 <= int(match[1]) <= 21, run.report()


def test_uart_clock_gate_pauses_active_frame():
    family = matrix.FAMILIES['esp32-c6']
    lib = matrix.find_lib(family)
    if lib is None or matrix.WORKER is None or matrix.c6_revision(lib) < 16:
        matrix._skip('C6 UART clock gating, ROM and worker required')
    source = Path(__file__).with_name('fixtures') / 'uart_clock_gate_probe.ino'
    sketch = source.read_text(encoding='utf-8').replace('{', '{{').replace('}', '}}')
    case = matrix.Case('uart_clock_gate', None, None, 'UART', sketch,
                       {'esp32-c6': {}}, lambda run, pins: False)
    run = matrix.Run(family, lib, matrix.WORKER, matrix.image_for(case, family),
                     board_nets=[[2, 21]])
    assert run.drive([], lambda r: any(line.startswith('UART GATE ') for line in r.after_ready()),
                     boot_s=45, run_s=45), run.report()
    assert 'UART GATE held=1 early=0 done=1' in run.after_ready(), run.report()
