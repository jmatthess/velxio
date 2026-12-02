"""SPI wire-time checks follow the measured clock-source switch between runs."""
import importlib.util
from pathlib import Path

import pytest


@pytest.fixture
def comparator():
    path = Path(__file__).parents[1] / 'integration' / 'test_esp32c6_characterise.py'
    spec = importlib.util.spec_from_file_location('_characterise_spi', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def row(module, time_us, wire_us=64):
    tail = '' if wire_us is None else f' wire_us={wire_us}'
    return module.parse_results([
        f'RESULT spi_ard_8mhz_64bytes PASS mismatches=0 time_us={time_us}{tail}'
    ])['spi_ard_8mhz_64bytes'][0]


def test_board_measurements_pass_their_own_wire_time_check(comparator):
    # The sketch prints wire_us at the requested 8 MHz in every run. IDF
    # leaves the 80 MHz source selected after run 1, so later runs use 16 MHz.
    hardware = [row(comparator, t) for t in (71, 39, 40)]
    ok, why = comparator.compare('spi_ard_8mhz_64bytes', hardware, hardware)
    assert ok, why


@pytest.mark.parametrize('times,expected', [
    ((71, 36, 36), True),
    ((36, 36, 36), False),       # fresh boot must still respect 8 MHz wire time
    ((71, 20, 20), False),       # later runs must respect 16 MHz wire time
])
def test_wire_time_still_rejects_early_completion(comparator, times, expected):
    hardware = [row(comparator, t) for t in (71, 39, 40)]
    emu = [row(comparator, t) for t in times]
    ok, why = comparator.compare('spi_ard_8mhz_64bytes', hardware, emu)
    assert ok is expected, why


def test_missing_wire_reference_is_not_silently_accepted(comparator):
    ok, why = comparator.compare_one('spi_ard_8mhz_64bytes', row(comparator, 71),
                                      row(comparator, 1, wire_us=None))
    assert not ok and 'wire_us' in why


@pytest.mark.parametrize('size,time_us,frequency,expected', [
    (64, '80', '10000', True),
    (64, '30', '10000', False),
    (4096, '3300..3313', '10000', True),
    (4096, '2200', '10000', False),
    (64, '80', None, False),
    (64, '80', '0', False),
])
def test_idf_wire_time_uses_actual_clock_and_byte_count(comparator, size, time_us,
                                                      frequency, expected):
    name = f'spi_idf_dma_mode0_msb_poll_{size}bytes'
    hw = comparator.parse_results([
        f'RESULT {name} PASS time_us=3300 actual_khz=10000'
    ])[name][0]
    clock = '' if frequency is None else f' actual_khz={frequency}'
    emu = comparator.parse_results([f'RESULT {name} PASS time_us={time_us}{clock}'])[name][0]
    ok, why = comparator.compare_one(name, hw, emu)
    assert ok is expected, why
