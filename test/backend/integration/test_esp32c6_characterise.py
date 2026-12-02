"""
test_esp32c6_characterise.py: the XIAO ESP32-C6 emulator against a real board.

E:\\GitRepos\\velxio-shared\\hw-tests\\characterise holds, per peripheral area,
a sketch, the image built from it (<area>-c6.bin), the board's log of three
runs on a real XIAO ESP32-C6 (hw.log) and SPEC.md with the tolerances the
emulator is held to. The board has three jumpers, D0-D1, D2-D3 (GPIO2-GPIO21)
and D6-D7 (GPIO16-GPIO17); here they are same-board nets (`board_nets`), the way
the tab sends them.

Each image runs once per session (module fixture per area) through the
production worker until the sketch prints IDLE, or a timeout. Every RESULT line
the board printed is one test: the emulator's line of the same name and run
index is compared with the board's under that test's tolerance (TOLERANCES,
from SPEC.md; a default for the rest). A test the emulator does not meet yet
is a pytest.xfail, called after the image booted, with the reason in GAPS: when
the model is fixed the test passes, the xfail turns into a failure ("listed as
a gap but it passes"), and the entry is removed. A missing RESULT line is a
failure unless the area is listed as hanging there.

    VELXIO_CHARACTERISE_DIR   the material (default ../velxio-shared/hw-tests/characterise)
    VELXIO_LIBQEMU_RISCV32    the library (else /app/lib), esp32c6-rom.bin beside it
    VELXIO_CHARACTERISE_TIMEOUT  seconds per image (default 240)

`python test_esp32c6_characterise.py --report <out.md> [<emu-log-dir>]` writes
the comparison table (EMU-COMPARE.md) from this module's comparator.
For replayed logs, use `--library-label` to record the verified build.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

pytestmark = pytest.mark.integration

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('_c6_gate_char', HERE / 'test_esp32c6_rust_emulation.py')
gate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gate)  # type: ignore[union-attr]

BOARD_NETS = [[0, 1], [2, 21], [16, 17]]
AREAS = ('timers', 'pcnt', 'rmt', 'mcpwm', 'spi', 'uart', 'i2c_timing', 'twai', 'i2s',
         'gpio_electrical', 'adc', 'misc')


def char_dir() -> Path | None:
    for c in (os.environ.get('VELXIO_CHARACTERISE_DIR'),
              HERE.parents[3] / 'velxio-shared' / 'hw-tests' / 'characterise'
              if len(HERE.parents) > 3 else None,
              '/tmp/m/characterise'):
        if c and Path(c).is_dir():
            return Path(c)
    return None


# ── Parsing ──────────────────────────────────────────────────────────────────

RESULT_RE = re.compile(r'RESULT (\S+) (PASS|FAIL|INFO)\s*(.*)')
NUM_RE = re.compile(r'^-?\d+(\.\d+)?$')


def parse_results(lines) -> dict[str, list[tuple[str, dict, str]]]:
    """test name -> [(verdict, {key: value}, raw tail)] in order of appearance
    (index n = the n-th time the sketch printed it: run n for per-run tests)."""
    out: dict[str, list] = {}
    for line in lines:
        m = RESULT_RE.search(line)
        if not m:
            continue
        name, verdict, tail = m.groups()
        kv: dict[str, str] = {}
        for tok in tail.split():
            if '=' in tok and re.match(r'^[A-Za-z_][\w:]*=', tok):
                k, v = tok.split('=', 1)
                if ',' in v and '=' in v:
                    # 'n1:first=198,all=199,wire=87' -> n1:first, n1:all, n1:wire
                    first, *rest = v.split(',')
                    kv[k] = first
                    prefix = k.split(':')[0]
                    for part in rest:
                        if '=' in part:
                            a, b = part.split('=', 1)
                            kv[f'{prefix}:{a}'] = b
                    continue
                kv[k] = v
            else:
                kv.setdefault('_flags', '')
                kv['_flags'] += (' ' if kv['_flags'] else '') + tok
        out.setdefault(name, []).append((verdict, kv, tail))
    return out


SEQ_RE = re.compile(r'^([A-Za-z]*)(-?\d+(?:\.\d+)?)$')


def _nums(v: str) -> list[float] | None:
    """'12.5' -> [12.5]; '249.9..250.1' -> [249.9, 250.1]; else None."""
    parts = v.split('..') if '..' in v else [v]
    if all(NUM_RE.match(p) for p in parts):
        return [float(p) for p in parts]
    return None


def _seq(v: str) -> list[tuple[str, float]] | None:
    """'L694,H694,L696' -> [('L', 694), ('H', 694), ('L', 696)]; else None."""
    if ',' not in v and not re.match(r'^[A-Za-z]+-?\d', v):
        return None
    out = []
    for tok in v.split(','):
        m = SEQ_RE.match(tok)
        if not m:
            return None
        out.append((m.group(1), float(m.group(2))))
    return out


# ── Tolerances (SPEC.md) ─────────────────────────────────────────────────────
# Per test-name regex (all matching entries merge, later wins): `verdict`
# (compare PASS/FAIL with the board's), `keys` {key: rule}, `default` rule for
# keys not listed, `ignore` keys. Rules:
#   ('rel', r, a)      |emu - board| <= max(r * |board|, a); also elementwise on
#                      lists like 'L694,H694' (same length and letters)
#   ('range', lo, hi)  every number in [lo, hi], whatever the board printed
#   ('cat',)           a count of 1000 pulses: >= 900 passed, <= 100 blocked
#   ('ge', key)        at least the value of `key` on the same line (wire time)
#   ('reset',)         reset reason, with the board's USB-host first boot (11)
#                      equal to the emulator's power-on (1)
#   ('exact',)  ('ignore',)
NOISE = {'window_us', 'win_esp_us', 'win_micros', 'raw_count_end', 'seq_ticks', 'esp_us',
         'expected', 'first16'}

TOLERANCES: list[tuple[str, dict]] = [
    # timers
    (r'^(reset_reason|boot)$', {'keys': {'reason': ('reset',), 'reset_reason': ('reset',),
                                          'name': ('ignore',), 'setup_entry_us': ('range', 1000, 50000)}}),
    (r'^clocks$', {'keys': {'apb_hz': ('exact',), 'cpu_mhz': ('exact',)}}),
    (r'^cyclecount_busy', {'keys': {'mhz': ('rel', 0.001, 0), 'cycles': ('rel', 0.001, 0),
                                     'micros': ('rel', 0.001, 1)}}),
    (r'^cyclecount_idle', {'keys': {'cycles': ('range', 0, 2_000_000)}, 'default': ('ignore',)}),
    (r'^delayus_(\d+)$', {'verdict': False, 'keys': {'cyc_us_min': ('delayus',)}, 'default': ('ignore',)}),
    (r'^delay_10ms$', {'keys': {'micros_min': ('range', 9900, 10100), 'micros_max': ('range', 9900, 10100)}}),
    (r'^delay_1ms$', {'keys': {'micros_max': ('range', 900, 1100)}, 'default': ('ignore',)}),
    (r'^(gptimer_|arduino_timer_)\w+us$', {'keys': {'count': ('own', 'expected', 1), 'mean_period_us': ('rel', 0.001, 0)},
                                           'default': ('ignore',)}),
    # pcnt
    (r'^pcnt_\d+hz_', {'keys': {'count': ('rel', 1e-4, 3), 'ledc_freq': ('exact',)}, 'default': ('ignore',)}),
    (r'^pcnt_filter', {'default': ('cat',)}),
    (r'^pcnt_underflow', {'keys': {'final_count': ('rel', 0, 1), 'events': ('exact',), 'seq': ('exact',)}}),
    (r'^pcnt_(overflow|level|inc_dec)', {'default': ('exact',)}),
    # rmt
    (r'^rmt_', {'default': ('rel', 0, 1), 'ignore': ('apply_err',)}),
    (r'^rmt_carrier_38k$', {'default': ('rel', 0.02, 1), 'keys': {'rx_symbols': ('exact',)}}),
    (r'^rmt_carrier', {'default': ('rel', 0.02, 1)}),
    # mcpwm
    (r'^mcpwm_\d+hz', {'keys': {'high_us': ('rel', 0, 0.0125), 'low_us': ('rel', 0, 0.0125),
                                 'freq_hz': ('rel', 0.001, 0), 'duty_pct': ('rel', 0, 0.1)}}),
    (r'^mcpwm_deadtime', {'default': ('rel', 0, 0.025)}),
    # spi
    (r'^spi_(ard|idf)_', {'keys': {'time_us': ('ge', 'wire_us'), 'wire_us': ('ignore',)},
                          'default': ('exact',)}),
    (r'^spi_idf_.*_\d+bytes$', {'keys': {'time_us': ('spi_wire',)}}),
    (r'^spi_(ard_freq|idf_\w*sclk)', {'keys': {'sclk_hz': ('rel', 0.01, 0), 'high_ticks': ('rel', 0.01, 1),
                                               'low_ticks': ('rel', 0.01, 1), 'levels': ('rel', 0, 2)}}),
    # uart
    (r'^uart_\d+_', {'keys': {'first_avail_us': ('ignore',), 'all_us': ('ignore',), 'wire_us': ('ignore',)},
                     'default': ('exact',)}),
    (r'^uart_bitwidth', {'keys': {'levels_12p5ns': ('rel', 0.01, 1)}, 'default': ('exact',)}),
    (r'^uart_avail_timing', {'keys': {'fifofull': ('exact',), 'rxtimeout': ('exact',),
                                     'n1:first': ('range', 150, 300), 'n130:first': ('rel', 0.1, 0)},
                             'default': ('ignore',)}),
    (r'^uart_break|^uart_parity', {'default': ('exact',)}),
    (r'^uart_baud_mismatch', {'keys': {'rx_bytes': ('rel', 0, 2)}, 'default': ('ignore',)}),
    # i2c
    (r'^i2c_\d+khz_addr', {'keys': {'endTransmission': ('exact',), 'time_us': ('range', 5000, 15000)},
                           'default': ('ignore',)}),
    (r'^i2c_(100|400|1000)khz_addr', {'keys': {'scl_levels': ('rel', 0.02, 2),
                                                            'scl_lows': ('exact',)}}),
    (r'^i2c_scan', {'keys': {'found': ('exact',), 'per_addr_us': ('range', 100, 200)}, 'default': ('ignore',)}),
    (r'^i2c_\d+khz_requestFrom', {'keys': {'returned': ('exact',), 'available': ('exact',),
                                           'time_us': ('range', 10000, 25000)}, 'default': ('ignore',)}),
    # twai
    (r'^twai_\d+_selftest', {'keys': {'tx_to_rx_us': ('ignore',)}, 'default': ('exact',)}),
    (r'^twai_\d+_bittiming', {'keys': {'levels_12p5ns': ('rel', 0, 1), 'min_level_ticks': ('rel', 0, 1)},
                              'default': ('exact',)}),
    (r'^twai_125k_normal', {'keys': {'t20ms:tec': ('tec',), 't100ms:tec': ('tec',), 't300ms:tec': ('tec',)},
                            'default': ('ignore',)}),
    (r'^twai_125k_(busoff|recovery)', {'default': ('rel', 0.2, 0)}),
    # i2s
    (r'^i2s_', {'keys': {'bclk_hz': ('rel', 0.005, 0), 'ws_hz': ('rel', 0.005, 0)}, 'default': ('exact',)}),
    # gpio
    (r'^gpio_', {'default': ('exact',)}),
    (r'^gpio_irq_latency', {'keys': {'us': ('range', 0, 20)}, 'default': ('ignore',)}),
    (r'^gpio_irq_level', {'keys': {'first_entry_us': ('range', 0, 20), 'time_for_1000_us': ('range', 0, 10000)}}),
    (r'^gpio_glitch', {'default': ('cat',)}),
    (r'^gpio_pull_rc', {'default': ('range', 0, 5000), 'ignore': ('_flags',)}),
    # adc
    (r'^adc_.*_raw$', {'keys': {'us_per_read': ('rel', 0.2, 0)}, 'default': ('rel', 0.02, 50)}),
    (r'^adc_.*_mv$', {'keys': {'us_per_read': ('ignore',)}, 'default': ('rel', 0.03, 30)}),
    (r'^adc_pwm', {'keys': {'low': ('rel', 0, 100), 'high': ('rel', 0, 100), 'mid': ('rel', 0, 100),
                            'max': ('rel', 0.02, 50)}, 'default': ('ignore',)}),
    # misc: identity the emulator has its own of (eFuse MAC, heap use, the sensor)
    (r'^(chip|flash|heap|mac|temperature|esp_random|arduino_random)$', {'default': ('ignore',)}),
    (r'^chip$', {'keys': {'model': ('exact',), 'cores': ('exact',), 'features': ('exact',)}}),
    (r'^flash$', {'keys': {'size': ('exact',)}}),
]


def rule_for(test: str) -> dict:
    merged: dict = {'verdict': True, 'keys': {}, 'default': ('rel', 0.02, 1), 'ignore': ()}
    for rx, spec in TOLERANCES:
        if re.search(rx, test):
            merged = {**merged, **{k: v for k, v in spec.items() if k != 'keys'},
                      'keys': {**merged['keys'], **spec.get('keys', {})}}
    return merged


def _cat(x: float) -> str:
    return 'pass' if x >= 900 else ('blocked' if 0 <= x <= 100 else str(x))


def _check(test: str, key: str, r: tuple, hval: str, eval_: str, ekv: dict) -> str | None:
    """None when the emulator's `eval_` meets rule `r` against the board's `hval`."""
    hn, en = _nums(hval), _nums(eval_)
    kind = r[0]
    if kind == 'delayus':
        n = int(re.search(r'(\d+)$', test).group(1))
        return None if en and n <= en[0] <= n + 3 else f'{key}={eval_} (want {n}..{n + 3} us)'
    if kind == 'range':
        return None if en and all(r[1] <= x <= r[2] for x in en) else f'{key}={eval_} (want {r[1]}..{r[2]})'
    if kind == 'reset':
        ok = eval_ == hval or (hval == '11' and eval_ == '1')
        return None if ok else f'{key}={eval_} (board {hval})'
    if kind == 'ge':
        ref = _nums(ekv.get(r[1], ''))
        if ref is None:
            return f'{r[1]} missing or non-numeric'
        scale = r[2] if len(r) > 2 else 1
        minimum = ref[0] * scale
        return None if en and en[0] >= 0.98 * minimum else f'{key}={eval_} (below wire time {minimum})'
    if kind == 'spi_wire':
        # IDF rows print the driver's actual clock, not wire_us. Derive the
        # bound from the byte count instead of silently skipping this check.
        count = re.search(r'_(\d+)bytes$', test)
        frequency = _nums(ekv.get('actual_khz', ''))
        if count is None or not frequency or frequency[0] <= 0:
            return 'actual_khz missing or invalid for SPI wire time'
        minimum = int(count.group(1)) * 8000 / frequency[0]
        return None if en and min(en) >= 0.98 * minimum else f'{key}={eval_} (below wire time {minimum})'
    if kind == 'own':
        # Against the line's own reference (SPEC: count = floor(window/period)
        # +-1, and the window is the run's own, printed as `expected`).
        ref = _nums(ekv.get(r[1], ''))
        ok = en is not None and ref is not None and abs(en[0] - ref[0]) <= r[2]
        return None if ok else f'{key}={eval_} (own {r[1]}={ekv.get(r[1])} +-{r[2]})'
    if kind == 'tec':
        return None if eval_.split(',')[0] == '128' else f'{key}={eval_} (want TEC 128, error passive)'
    if kind == 'cat':
        if hn and en and len(hn) == len(en):
            same = [_cat(x) for x in hn] == [_cat(x) for x in en]
            return None if same else f'{key}={eval_} (board {hval})'
        return None if eval_ == hval else f'{key}={eval_} (board {hval})'
    if kind == 'exact':
        return None if eval_ == hval or (hn and en and hn == en) else f'{key}={eval_[:60]} (board {hval[:60]})'
    _, rel, ab = r
    if hn is not None and en is not None and len(hn) == len(en):
        pairs = list(zip(hn, en))
    else:
        hs, es = _seq(hval), _seq(eval_)
        if hs is None or es is None:
            return None if eval_ == hval else f'{key}={eval_[:60]} (board {hval[:60]})'
        if len(hs) != len(es):
            return f'{key}: {len(es)} items (board {len(hs)})'
        for index, (h, e) in enumerate(zip(hs, es), 1):
            if h[0] != e[0] or abs(e[1] - h[1]) > max(rel * abs(h[1]), ab):
                return f'{key} item {index}: {e[0]}{e[1]:g} (board {h[0]}{h[1]:g})'
        return None
    for h, e in pairs:
        if abs(e - h) > max(rel * abs(h), ab):
            return f'{key}={eval_[:60]} (board {hval[:60]})'
    return None


def compare_one(test: str, hw: tuple, emu: tuple | None, occurrence: int = 0) -> tuple[bool, str]:
    """(within tolerance, why not) for one occurrence."""
    if emu is None:
        return False, 'no RESULT line from the emulator'
    hv, hkv, _ = hw
    ev, ekv, _ = emu
    rule = rule_for(test)
    bad: list[str] = []
    if rule['verdict'] and hv in ('PASS', 'FAIL') and ev != hv:
        bad.append(f'verdict {ev} (board {hv})')
    for key, hval in hkv.items():
        r = rule['keys'].get(key)
        if test.startswith('spi_ard_8mhz_') and key == 'time_us' and occurrence > 0:
            # This fixture runs Arduino, then IDF, three times in one boot.
            # IDF leaves PLL_F80M selected: runs 2/3 clock at 16 MHz while
            # the sketch still prints wire_us for the requested 8 MHz.
            r = ('ge', 'wire_us', 0.5)
        if test == 'uart_avail_timing' and key == 'n1:first':
            # SPEC's 150-300 us is the fresh default, not every setting.
            # FIFO-full=1 has +/-30 us tolerance. end()/begin() also keeps
            # timeout=10 for the next run's nominal-default row (~1 ms).
            if hkv.get('fifofull') == '1':
                r = ('rel', 0, 30)
            elif (value := _nums(hval)) and value[0] > 300:
                r = ('rel', 0.1, 0)
        if r is None:
            if key in NOISE or key in rule['ignore'] or key == '_flags':
                continue
            r = rule['default']
        if r[0] == 'ignore':
            continue
        eval_ = ekv.get(key)
        if eval_ is None:
            bad.append(f'{key} missing (board {hval[:40]})')
            continue
        why = _check(test, key, r, hval, eval_, ekv)
        if why:
            bad.append(why)
    if 'timeout' in ekv.get('_flags', '') and 'timeout' not in hkv.get('_flags', ''):
        bad.append('emulator timed out')
    return (not bad), '; '.join(bad[:4])


def compare(test: str, hw_occ: list, emu_occ: list) -> tuple[bool, str]:
    """Run index by run index; all occurrences the board printed must match."""
    failures = []
    for i, h in enumerate(hw_occ):
        ok, why = compare_one(test, h, emu_occ[i] if i < len(emu_occ) else None, occurrence=i)
        if not ok:
            failures.append(f'occurrence {i + 1}: {why}')
    return not failures, '; '.join(failures)


def hw_results(area: str) -> dict:
    d = char_dir()
    return parse_results((d / area / 'hw.log').read_text(encoding='utf-8', errors='replace').splitlines())


# ── Known gaps (QEMU model / worker); the reasons go to c6-characterise-gaps.md
# Keyed by area, then test-name regex. A listed test that passes fails the run,
# an unlisted test that fails fails the run. The [Gx.y] tags are the sections
# of c6-characterise-gaps.md (notes folder) where the register-level detail is.
# The gaps below are the state of the library revision the table was last
# measured on; an older library has more, so the test skips on it. The latest
# Revision 8 adds precise SPI edge deadlines. The separate I2C wire-engine
# draft needs revision 9; do not mistake the stable SPI build for that model.
GAPS_REVISION = 8
GAPS_AREA_REVISION = {'i2c_timing': 9}

GAPS: dict[str, list[tuple[str, str]]] = {
    'timers': [
        (r'^delayus_100$', 'cycle-counter minimum is about 99.8 us across three runs; board minima '
                           'are 100.58–100.76 us. Arduino polls an integer-microsecond esp_timer '
                           'deadline [G1.2]'),
    ],
    'rmt': [
        (r'^rmt_carrier_38k$', 'the first pulse is H87 instead of H83 in run 1, and runs 2 and 3 '
                               'capture 23 durations instead of 21 [G5.2]'),
    ],
    'mcpwm': [(r'^mcpwm_(\d+hz|deadtime)', 'MCPWM not modelled: no edges on the pads, capture sees none [G9]')],
    'spi': [
        (r'^spi_ard_freq_(8000000|10000000|20000000|26666666)$',
         'every SCLK edge reaches the capture (31 levels); the board RMT capture records 17 / 11 '
         '(it loses edges at these rates), and run 2 doubles 8 MHz [G6.5]'),
        (r'^spi_ard_freq_40000000$', 'at 40 MHz the board loses the data (31 mismatches, no SCLK '
                                     'captured); the emulator transfers it cleanly [G6.6]'),
        (r'_1mhz_sclk$', 'no gap between the two bytes: the board holds SCLK low 105 ticks between '
                         'them (low_ticks 40..105) [G6.7]'),
    ],
    'uart': [
        (r'^uart_9600_8N1$', 'intermittent: the first Serial1.begin() of a boot sometimes receives nothing '
                             '(0/100 at 9600 8N1 in run 1; every later case and run is exact). Worker now '
                             'feeds every UART reading the RX pad, which made it pass in some runs but '
                             'not all [G2.5]'),
        (r'^uart_bitwidth_921600_', 'TX pads now carry source-clock-quantised edges and RMT captures '
                                   'the full frame; at 921600 baud the fractional-divider phase '
                                   'differs from the board (86/88-tick pulses distributed differently). '
                                   'The per-pulse 1 % comparison still fails [G2.3]'),
    ],
    'i2c_timing': [
        (r'^i2c_1000khz_addr3C_nack$', 'SCL/SDA now carry the transaction and 100/400 kHz captures '
                                      'match. At 1 MHz the digital controller gives 56/24-tick '
                                      'low/high phases; the board with internal pull-ups and '
                                      'jumper loading gives 54-58/46-48. Open-drain rise time and '
                                      'SCL feedback/stretching remain unmodelled [G8.3]'),
    ],
    'twai': [(r'^twai_\d+_|^twai_125k_', 'TWAI not modelled: twai_driver_install() fails "hardware not in '
                                         'reset state" (MODE.RESET_MODE reads 0) [G10]')],
    'i2s': [(r'^i2s', 'I2S not modelled: i2s_channel_read() times out (0x107) [G11]')],
    'adc': [
        (r'^adc_11db_(pulldown_only|floating)_mv$',
         'released nets now settle to 0 mV, but ADC noise is not modelled: the board has maxima '
         '141-144 mV with a pull-down and 209-234 mV floating (means 10.5-11.5 / 30.7-36.2 mV). '
         'The deterministic zero differs from those measured distributions [G7.4]'),
    ],
}


def intermittent(gap: str | None) -> bool:
    """A gap seen in some runs only: a match is not an error."""
    return bool(gap) and gap.startswith('intermittent:')


def gap_reason(area: str, test: str) -> str | None:
    if area == 'uart' and test.startswith('uart_bitwidth_921600_') and _lib_revision() >= 13:
        return None
    for rx, why in GAPS.get(area, []):
        if re.search(rx, test):
            return why
    return None


# ── Running an image ─────────────────────────────────────────────────────────

class CharRun:
    def __init__(self, image: Path, timeout: float) -> None:
        gate.need_lib()
        cfg = {'lib_path': str(gate.LIB), 'machine': gate.MACHINE, 'sensors': [],
               'firmware_b64': base64.b64encode(image.read_bytes().rstrip(b'\xff')).decode(),
               'board_nets': BOARD_NETS}
        self.lines: list[str] = []
        self.booted = False
        self.idle = threading.Event()
        self._buf: dict[int, bytearray] = {}
        proc = subprocess.Popen([sys.executable, str(gate.WORKER)], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        proc.stdin.write((json.dumps(cfg) + '\n').encode())
        proc.stdin.flush()
        threading.Thread(target=self._read, args=(proc,), daemon=True).start()
        self.idle.wait(timeout)
        self.alive = proc.poll() is None
        try:
            proc.stdin.write(b'{"cmd": "stop"}\n')
            proc.stdin.flush()
        except OSError:
            pass
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=10)

    def _read(self, proc) -> None:
        for raw in proc.stdout:
            i = raw.find(b'{"type":')
            if i < 0:
                continue
            try:
                e = json.loads(raw[i:])
            except ValueError:
                continue
            if e.get('type') != 'uart_tx':
                continue
            u, b = int(e.get('uart', 0)), int(e.get('byte', 0))
            buf = self._buf.setdefault(u, bytearray())
            if b != 10:
                buf.append(b)
                continue
            line = buf.decode(errors='replace').rstrip('\r')
            buf.clear()
            self.lines.append(line)
            if line.startswith('VELXIO-CHAR'):
                self.booted = True
            if line.strip() == 'IDLE':
                self.idle.set()


_runs: dict[str, CharRun] = {}
_rev: list = []


def _lib_revision() -> int:
    if not _rev:
        gate.need_lib()
        probe = ('import ctypes, sys; '
                 'print(ctypes.c_int.in_dll(ctypes.CDLL(sys.argv[1]), "velxio_cap_c6").value)')
        out = subprocess.run([sys.executable, '-c', probe, str(gate.LIB)], capture_output=True,
                             text=True, timeout=60)
        try:
            _rev.append(int(out.stdout.strip()))
        except ValueError:
            _rev.append(0)
    return _rev[0]


# Keep room for older builds and slower hosts: pre-0030 ADC builds log a
# warning per mV read; the PCNT 1 MHz cases are expensive even on newer builds.
AREA_TIMEOUT = {'adc': 900.0, 'pcnt': 1500.0}   # pcnt: ~980 s to IDLE on 2b964328


def emu_run(area: str) -> CharRun:
    if area not in _runs:
        d = char_dir()
        img = d / area / f'{area}-c6.bin' if d else None
        if img is None or not img.is_file():
            gate.skip_or_fail(f'{area}-c6.bin not found (VELXIO_CHARACTERISE_DIR)')
        _runs[area] = CharRun(img, AREA_TIMEOUT.get(area, float(os.environ.get('VELXIO_CHARACTERISE_TIMEOUT', '240'))))
    return _runs[area]


def _cases():
    d = char_dir()
    if d is None:
        yield pytest.param('none', 'none', id='no-material')
        return
    for area in AREAS:
        if not (d / area / 'hw.log').is_file():
            continue
        for test in hw_results(area):
            yield pytest.param(area, test, id=f'{area}-{test}')


@pytest.mark.parametrize('area,test', list(_cases()))
def test_matches_the_board(area: str, test: str) -> None:
    if area == 'none':
        gate.skip_or_fail('characterisation material not found (VELXIO_CHARACTERISE_DIR)')
    required = GAPS_AREA_REVISION.get(area, GAPS_REVISION)
    if _lib_revision() < required:
        gate.skip_or_fail(f'{area} GAPS is measured on velxio_cap_c6 >= {required}; this library is '
                          f'revision {_lib_revision()}')
    run = emu_run(area)
    assert run.booted, f'{area}: the image never printed its start line: {run.lines[-10:]}'
    reference = hw_results(area)[test]
    observed = parse_results(run.lines).get(test, [])
    assert len(observed) >= len(reference), (
        f'{area}/{test}: captured {len(observed)} of {len(reference)} board occurrences; '
        f'emulator output tail: {run.lines[-10:]}'
    )
    ok, why = compare(test, reference, observed)
    gap = gap_reason(area, test)
    if gap:
        if ok and intermittent(gap):
            return
        if ok:
            pytest.fail(f'{area}/{test} is listed as a gap ({gap}) but matches the board: '
                        'remove it from GAPS and from c6-characterise-gaps.md')
        pytest.xfail(f'{gap} [{why}]')
    assert ok, f'{area}/{test}: {why}'


@pytest.mark.parametrize('area', [a for a in AREAS])
def test_runs_to_idle(area: str) -> None:
    """The image completes its three runs and prints IDLE, as on the board."""
    if char_dir() is None or not (char_dir() / area / 'hw.log').is_file():
        gate.skip_or_fail('characterisation material not found (VELXIO_CHARACTERISE_DIR)')
    required = GAPS_AREA_REVISION.get(area, GAPS_REVISION)
    if _lib_revision() < required:
        gate.skip_or_fail(f'{area} GAPS is measured on velxio_cap_c6 >= {required}')
    run = emu_run(area)
    gap = gap_reason(area, '__idle__')
    if gap:
        if run.idle.is_set():
            pytest.fail(f'{area} reaches IDLE but is listed as not reaching it ({gap})')
        pytest.xfail(gap)
    assert run.idle.is_set(), f'{area}: no IDLE within the time limit: {run.lines[-5:]}'


@pytest.mark.parametrize('test', ['adc_11db_pulldown_only_mv', 'adc_11db_floating_mv'])
def test_adc_released_net_is_low(test: str) -> None:
    """Guard pull settling even while the noise-distribution gap is xfailed.

    Both an ideal zero and the board's measured noise fit below the board's
    maxima/means plus 30 mV; a stale pull-up reads about 3.3 V and must fail.
    """
    if char_dir() is None:
        gate.skip_or_fail('characterisation material not found (VELXIO_CHARACTERISE_DIR)')
    if _lib_revision() < 6:
        gate.skip_or_fail('ADC net sampling requires velxio_cap_c6 >= 6')
    run = emu_run('adc')
    hw = hw_results('adc')[test]
    emu = parse_results(run.lines).get(test, [])
    assert len(emu) == len(hw), f'{test}: expected {len(hw)} RESULT lines, got {len(emu)}'
    for i, (h, e) in enumerate(zip(hw, emu), 1):
        for key in ('min', 'mean', 'max'):
            value = float(e[1][key])
            assert 0 <= value <= float(h[1][key]) + 30, f'{test} run {i}: {key}={value} mV'


# ── Report ───────────────────────────────────────────────────────────────────

# One line per area for the report's summary: does the image run to IDLE, and
# where the failures come from (QEMU model, worker, harness).
AREA_NOTES = {
    'timers': 'Runs to IDLE (USB-reset / esp_restart / TWDT-panic chain all reproduced). Q2 0022-0023 fixed '
              'the cycle counter in WFI, the TIMG alarm reload and SYSTIMER across a SW reset; left: '
              'delayMicroseconds(100) 0.2 us short in one run [G1.2].',
    'pcnt': 'Q2 0026 PCNT + internal nets carry LEDC edges in guest time. The full three-run sequence '
            'on 58c5d572 (through patch 0033) matches 18/18 and reaches IDLE in 990.9 s, including '
            'overflow/underflow/event rows after Q2 0028 fixed the event latch. Not rerun on 0034.',
    'rmt': 'Runs to IDLE; 14/15. Q2 0032 fixes the run-2 panic, 0031 preserves long USJ lines; '
           'pattern and WS2812 capture match. Left: carrier first-pulse timing [G5.2].',
    'mcpwm': 'Runs to IDLE. QEMU: no MCPWM model [G9].',
    'spi': 'Runs to IDLE; 64/71. Q2 0035 preserves fractional half periods and timestamps hardware '
           'edges at their deadlines, fixing the run-2 4 MHz request (actual 8 MHz) capture. '
           'The comparator follows the hardware clock-source switch for Arduino wire time and '
           'checks IDF wire time too. Left: capture/board-limit rows [G6.5, G6.6] and inter-byte '
           'gap [G6.7].',
    'uart': 'Q2 0034 adds watched TX pad edges, restores idle after the host direction callback, and '
            'resets the C6 FIFO thresholds to 96: 130-byte writes return at ~2.7 ms, not ~11 ms. '
            'Availability checks distinguish FIFO-full=1 and persisted timeout settings. '
            'Revision 13 models fractional divider placement on TX pads [G2.3]. '
            'Queued completion timing and the historical intermittent first receive [G2.5] remain open.',
    'i2c_timing': 'The separate I2C draft sequences the commands and their SCL/SDA edges in virtual time. '
                  '100/400 kHz captures match, 100 kHz scans take ~140 us/address (board 139.5), '
                  'and NACK/ACK/repeated-start transfers work. All three capture frequencies are '
                  'now checked. Left: open-drain rise time/SCL feedback at 1 MHz [G8.3].',
    'twai': 'Runs to IDLE (every test FAILs at driver install). QEMU: no TWAI model [G10].',
    'i2s': 'Runs to IDLE. QEMU: no I2S model [G11].',
    'gpio_electrical': 'Runs to IDLE; 13/13. Worker: an undriven jumper settles from the pulls, and an '
                       'open-drain output (GPIO_PINn.PAD_DRIVER, get_internals(9), revision 4) makes the '
                       'jumper a wired-AND. Q2 0025: glitch filters.',
    'adc': 'Runs to IDLE; 21/23. Q2 0030 and the worker mV path provide attenuation, calibration and '
           'conversion timing; netted PWM sampling matches. The worker now settles released nets '
           'when pulls or direction change, so ADC sees 0 V. Left: the board ADC noise distribution '
           'is not modelled [G7.4]; dedicated low-level guards cover the fixed stale-pull-up bug.',
    'misc': 'Runs to IDLE; all 9 match (MAC, heap, temperature, random are the emulator own values).',
}

def report(out: Path, emu_dir: Path | None, library_label: str | None = None) -> None:
    d = char_dir()
    if d is None:
        raise ValueError('characterisation material not found (VELXIO_CHARACTERISE_DIR)')
    if library_label is None:
        library_label = 'not recorded (replayed logs)'
        if emu_dir is None:
            gate.need_lib()
            digest = hashlib.sha256()
            with gate.LIB.open('rb') as lib:
                for chunk in iter(lambda: lib.read(1024 * 1024), b''):
                    digest.update(chunk)
            library_label = f'libqemu-riscv32 sha256:{digest.hexdigest()} (velxio_cap_c6 {_lib_revision()})'
    rows = ['# XIAO ESP32-C6: emulator vs real board (characterisation)', '']
    rows.append(f'Library: {library_label}. '
                'Generated by `test/backend/integration/test_esp32c6_characterise.py --report` '
                '(the comparator and tolerances of the regression test). Board: hw.log (3 runs); '
                'emulator: one headless run per image through esp32_worker.py with board_nets '
                'D0-D1, D2-D3, D6-D7.')
    rows.append('')
    summary = []
    body = []
    for area in AREAS:
        if not (d / area / 'hw.log').is_file():
            continue
        hw = hw_results(area)
        if emu_dir is not None:
            log = emu_dir / f'{area}.log'
            lines = log.read_text(encoding='utf-8', errors='replace').splitlines() if log.is_file() else []
            head = lines[0] if lines and lines[0].startswith('#') else ''
        else:
            r = emu_run(area)
            lines, head = r.lines, f'# idle={r.idle.is_set()}'
        emu = parse_results(lines)
        n_ok = 0
        body += [f'## {area}', '', f'Emulator run: `{head.lstrip("# ")}`', '',
                 '| test | board (run 1) | emulator (run 1) | result | why / suspected cause |',
                 '|---|---|---|---|---|']
        for test, hocc in hw.items():
            ok, why = compare(test, hocc, emu.get(test, []))
            gap = gap_reason(area, test) or ''
            if ok and gap and not intermittent(gap):
                why, ok = 'LISTED AS A GAP BUT MATCHES', False
            elif not ok and not gap:
                gap = 'UNLISTED FAILURE'
            n_ok += ok
            b = (hocc[0][0] + ' ' + hocc[0][2])[:110].replace('|', '/')
            e = ((emu[test][0][0] + ' ' + emu[test][0][2]) if test in emu else '(none)')[:110].replace('|', '/')
            body.append(f'| {test} | {b} | {e} | {"PASS" if ok else "FAIL"} | '
                        f'{"" if ok else (why[:140] + (" — " + gap if gap else "")).replace("|", "/")} |')
        body.append('')
        idle = 'idle=True' in head
        summary.append(f'| {area} | {n_ok}/{len(hw)} | {"IDLE" if idle else "timeout/hang"} | '
                       f'{AREA_NOTES.get(area, "")} |')
    rows += ['Cause tags: [Gx.y] = a QEMU model gap, detailed in the notes folder: '
             'c6-characterise-gaps.md for Q2. Worker-side gaps found this round are fixed (see the '
             'area notes); the one harness difference (first boot = power-on, on the board it is the '
             'USB-host reset) is accepted by the comparator.', '',
             '| area | tests passing comparison and gap checks | run | notes |', '|---|---|---|---|'] + summary + [''] + body
    out.write_text('\n'.join(rows) + '\n', encoding='utf-8')


if __name__ == '__main__':
    if len(sys.argv) >= 3 and sys.argv[1] == '--report':
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument('--report', type=Path, required=True)
        parser.add_argument('emu_log_dir', type=Path, nargs='?')
        parser.add_argument('--library-label', help='verified build identity for replayed logs')
        args = parser.parse_args()
        report(args.report, args.emu_log_dir, args.library_label)
    else:
        sys.exit(pytest.main([__file__, '-v', '-p', 'no:cacheprovider']))
