"""UART timing tolerances distinguish FIFO and persisted timeout settings."""
import importlib.util
from pathlib import Path

import pytest


@pytest.fixture
def comparator():
    path = Path(__file__).parents[1] / 'integration' / 'test_esp32c6_characterise.py'
    spec = importlib.util.spec_from_file_location('_characterise_uart', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize('fifo,timeout,board,emu,expected', [
    (0, 0, 198, 188, True),       # fresh default: SPEC 150-300 us
    (1, 0, 126, 99, True),        # FIFO-full=1: SPEC +/-30 us
    (0, 0, 998, 970, True),       # timeout=10 persisted across end/begin
    (64, 10, 981, 970, True),
    (1, 0, 126, 180, False),
    (0, 0, 198, 99, False),      # early default timeout is still a failure
    (0, 0, 998, 188, False),     # dropping the persisted timeout is a failure
])
def test_first_availability_uses_the_recorded_configuration(comparator, fifo, timeout,
                                                           board, emu, expected):
    def result(first):
        return comparator.parse_results([
            f'RESULT uart_avail_timing INFO fifofull={fifo} rxtimeout={timeout} '
            f'n1:first={first},all={first + 1},wire=87 n130:first=2670'
        ])['uart_avail_timing'][0]

    ok, why = comparator.compare_one('uart_avail_timing', result(board), result(emu))
    assert ok is expected, why


def test_fifo_refill_delay_remains_a_failure(comparator):
    hw = comparator.parse_results([
        'RESULT uart_avail_timing INFO fifofull=1 rxtimeout=0 n1:first=126 n130:first=2670'
    ])['uart_avail_timing'][0]
    emu = comparator.parse_results([
        'RESULT uart_avail_timing INFO fifofull=1 rxtimeout=0 n1:first=126 n130:first=11043'
    ])['uart_avail_timing'][0]
    ok, why = comparator.compare_one('uart_avail_timing', hw, emu)
    assert not ok and 'n130:first' in why
