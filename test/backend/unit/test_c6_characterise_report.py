"""The characterisation summary must agree with its detailed test verdicts."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace

import pytest


@pytest.fixture
def characterise(tmp_path, monkeypatch):
    path = Path(__file__).parents[1] / 'integration' / 'test_esp32c6_characterise.py'
    spec = importlib.util.spec_from_file_location('_characterise_report', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    area = tmp_path / 'material' / 'rmt'
    area.mkdir(parents=True)
    (area / 'hw.log').write_text('RESULT rmt_pattern PASS count=14\n')
    logs = tmp_path / 'logs'
    logs.mkdir()
    (logs / 'rmt.log').write_text('# idle=True\nRESULT rmt_pattern PASS count=14\n')
    monkeypatch.setattr(module, 'char_dir', lambda: area.parent)
    monkeypatch.setattr(module, 'AREAS', ('rmt',))
    monkeypatch.setattr(module, 'AREA_NOTES', {})
    return module, logs


def test_stale_gap_is_not_counted_as_passing(characterise, tmp_path, monkeypatch):
    module, logs = characterise
    monkeypatch.setattr(module, 'GAPS', {'rmt': [(r'^rmt_pattern$', 'old model gap')]})
    out = tmp_path / 'report.md'
    module.report(out, logs)
    report = out.read_text()
    assert 'LISTED AS A GAP BUT MATCHES' in report
    assert '| rmt | 0/1 | IDLE |' in report


def test_replayed_logs_do_not_claim_a_library_build(characterise, tmp_path):
    module, logs = characterise
    out = tmp_path / 'report.md'
    module.report(out, logs)
    assert 'Library: not recorded (replayed logs).' in out.read_text()


def test_report_can_record_the_verified_library_build(characterise, tmp_path, monkeypatch):
    module, logs = characterise
    monkeypatch.setattr(module, 'GAPS', {})
    out = tmp_path / 'report.md'
    module.report(out, logs, library_label='sha256:58c5d572 (patches 0001-0033)')
    report = out.read_text()
    assert 'Library: sha256:58c5d572 (patches 0001-0033).' in report
    assert '| rmt | 1/1 | IDLE |' in report


def test_explicit_library_does_not_fall_back_to_another_build(characterise, tmp_path, monkeypatch):
    module, _ = characterise
    installed = tmp_path / 'installed'
    installed.mkdir()
    fallback = installed / 'libqemu-riscv32.so'
    fallback.touch()
    (installed / 'esp32c6-rom.bin').touch()
    monkeypatch.setattr(module.gate, 'SERVICE_DIRS', [installed])
    missing = tmp_path / 'candidate' / 'libqemu-riscv32.so'
    monkeypatch.setenv('VELXIO_LIBQEMU_RISCV32', str(missing))
    assert module.gate._find_lib() is None

    missing.parent.mkdir()
    missing.touch()
    assert module.gate._find_lib() is None
    (missing.parent / 'esp32c6-rom.bin').touch()
    assert module.gate._find_lib() == missing


def test_missing_capture_fails_even_for_known_gap(characterise, monkeypatch):
    module, _ = characterise
    monkeypatch.setattr(module, '_lib_revision', lambda: module.GAPS_REVISION)
    monkeypatch.setattr(module, 'GAPS', {'rmt': [(r'^rmt_pattern$', 'known timing gap')]})
    monkeypatch.setattr(module, 'emu_run', lambda _: SimpleNamespace(booted=True, lines=['IDLE']))
    with pytest.raises(AssertionError, match='captured 0 of 1 board occurrences'):
        module.test_matches_the_board('rmt', 'rmt_pattern')


@pytest.mark.parametrize('observed,expected', [
    ('H87,L176,H86', 'rcvd item 1: H87 (board H83)'),
    ('H83,L176,L86', 'rcvd item 3: L86 (board H86)'),
    ('H83,L176', 'rcvd: 2 items (board 3)'),
    ('H84,L177,H87', None),
])
def test_carrier_waveform_reports_first_differing_pulse(characterise, observed, expected):
    module, _ = characterise
    result = module._check('rmt_carrier_38k', 'rcvd', ('rel', 0.02, 1),
                           'H83,L176,H86', observed, {})
    assert result == expected
