"""I2C captures must be checked at every measured bus frequency."""
import importlib.util
from pathlib import Path

import pytest


@pytest.fixture
def comparator():
    path = Path(__file__).parents[1] / 'integration' / 'test_esp32c6_characterise.py'
    spec = importlib.util.spec_from_file_location('_characterise_i2c', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize('khz,board,emu,expected', [
    (100, 'L416,H383,L418', 'L416,H384,L416', True),
    (400, 'L116,H82,L118', 'L116,H84,L116', True),
    (400, 'L116,H82,L118', None, False),
    (1000, 'L56,H46,L58', 'L56,H24,L56', False),
    (1000, 'L56,H46,L58', None, False),
])
def test_scl_waveform_is_checked_at_each_frequency(comparator, khz, board, emu, expected):
    name = f'i2c_{khz}khz_addr3C_nack'
    hw = comparator.parse_results([f'RESULT {name} INFO scl_levels={board}'])[name][0]
    tail = f'scl_levels={emu}' if emu is not None else 'scl=none'
    actual = comparator.parse_results([f'RESULT {name} INFO {tail}'])[name][0]
    ok, why = comparator.compare_one(name, hw, actual)
    assert ok is expected, why
