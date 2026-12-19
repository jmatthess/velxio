"""
test_esp32c6_hw_loopback.py: the real-hardware loopback reference, headless.

`loopback-c6.bin` (E:\\GitRepos\\velxio-shared\\hw-tests\\loopback, sketch.ino
beside it) is the image a real XIAO ESP32-C6 with jumpers D0-D1, D2-D3 and
D6-D7 passes 5/5 on (hw-run1.log): GPIO loopback with a 50 us settle, RISING
interrupt count, pulseIn() of a 1 kHz 25 % LEDC PWM, UART1 TX->RX loopback and
delay(100). Here the same image runs through the production worker with the
three jumpers as same-board nets (`board_nets`, c6-loopback contract), the way
the tab sends them, and every RESULT line of the first complete RUN must PASS.

  * gpio_loopback, interrupt_rising: the worker relays the nets in the guest's
    pin-out callback (board_nets.py).
  * uart1_loopback: UART1's TX pad (FUNC_OUT_SEL = U1TXD) is netted to the pad
    its RX reads (FUNC_IN_SEL), so the worker feeds the byte to UART1 RX.
  * pwm_1khz_25pct: needs the C6 LEDC to drive its pad in virtual time
    (velxio_cap_c6 >= 3, qemu_picsimlab_set_ledc_waveform_pads). On an older
    library that one line is an expected failure, reported after the others
    were checked; on a library that has it, the PWM must PASS within the
    hardware tolerance the sketch applies (950-1050 Hz, 23-27 %).

Image: VELXIO_HW_LOOPBACK_IMAGE, else loopback-c6.bin in
../velxio-shared/hw-tests/loopback beside the repo or /tmp/m/hw. libqemu and
the worker are found like test_esp32c6_rust_emulation.py does
(VELXIO_LIBQEMU_RISCV32, /app/lib); VELXIO_REQUIRE_C6=1 turns a skip into a
failure.

    docker cp test/backend/integration/test_esp32c6_hw_loopback.py velxio-dev:/tmp/m/repo/test/backend/integration/
    docker exec -w /tmp/m/repo velxio-dev python -m pytest -v test/backend/integration/test_esp32c6_hw_loopback.py
"""
from __future__ import annotations

import base64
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
_spec = importlib.util.spec_from_file_location('_c6_gate_hw', HERE / 'test_esp32c6_rust_emulation.py')
gate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gate)  # type: ignore[union-attr]

# The XIAO's jumpers as GPIOs: D0=0-D1=1, D2=2-D3=21, D6=16-D7=17.
BOARD_NETS = [[0, 1], [2, 21], [16, 17]]
TESTS = ('gpio_loopback', 'interrupt_rising', 'pwm_1khz_25pct', 'uart1_loopback', 'delay_100ms')
RESULT_RE = re.compile(r'RESULT (\w+) (PASS|FAIL)(.*)')
LEDC_WAVEFORM_REVISION = 3
RUN_SECONDS = 90.0


def _image() -> bytes:
    cands = [os.environ.get('VELXIO_HW_LOOPBACK_IMAGE'),
             HERE.parents[3] / 'velxio-shared' / 'hw-tests' / 'loopback' / 'loopback-c6.bin'
             if len(HERE.parents) > 3 else None,
             '/tmp/m/hw/loopback-c6.bin']
    for c in cands:
        if c and Path(c).is_file():
            return Path(c).read_bytes()
    gate.skip_or_fail('loopback-c6.bin not found (VELXIO_HW_LOOPBACK_IMAGE)')
    raise AssertionError  # unreachable


def _c6_revision() -> int:
    probe = ('import ctypes, sys; '
             'print(ctypes.c_int.in_dll(ctypes.CDLL(sys.argv[1]), "velxio_cap_c6").value)')
    out = subprocess.run([sys.executable, '-c', probe, str(gate.LIB)], capture_output=True,
                         text=True, timeout=60)
    try:
        return int(out.stdout.strip())
    except ValueError:
        return 0


class LoopbackRun:
    """The worker on the image with the jumpers as board_nets, until the first
    complete RUN (RUN begin .. RUN end) or the timeout. Lines merged from
    every UART (the XIAO's Serial is the USB Serial/JTAG, uart 16)."""

    def __init__(self, firmware: bytes, board_nets, echo: bool = False) -> None:
        gate.need_lib()
        cfg = {'lib_path': str(gate.LIB), 'machine': gate.MACHINE,
               'firmware_b64': base64.b64encode(firmware.rstrip(b'\xff')).decode(),
               'sensors': [], 'board_nets': board_nets}
        self.lines: list[str] = []
        self.stderr: list[str] = []
        self.pin_events: dict[int, int] = {}
        self._buf: dict[int, bytearray] = {}
        self._done = threading.Event()
        # `echo`: replay every D0 edge onto D1 as a host set_pin a few ms of
        # host time later, as the tab's circuit solve did before same-board
        # nets were the worker's alone (browser run 2: 18-19 of 20).
        self._echo = echo
        self._stdin_lock = threading.Lock()
        self._proc = subprocess.Popen([sys.executable, str(gate.WORKER)], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self._proc.stdin.write((json.dumps(cfg) + '\n').encode())
        self._proc.stdin.flush()
        threading.Thread(target=self._read_out, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()
        self._done.wait(RUN_SECONDS)
        self._send({'cmd': 'stop'})
        try:
            self._proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self._proc.kill()
            self._proc.wait(timeout=10)

    def _read_out(self) -> None:
        begun = False
        for raw in self._proc.stdout:
            i = raw.find(b'{"type":')
            if i < 0:
                continue
            try:
                evt = json.loads(raw[i:])
            except ValueError:
                continue
            if evt.get('type') == 'gpio_change':
                pin = int(evt.get('pin', -1))
                self.pin_events[pin] = self.pin_events.get(pin, 0) + 1
                if self._echo and pin == 0:
                    threading.Timer(0.003, self._send, args=(
                        {'cmd': 'set_pin', 'pin': 1, 'value': int(evt.get('state', 0))},)).start()
            if evt.get('type') != 'uart_tx':
                continue
            uart, b = int(evt.get('uart', 0)), int(evt.get('byte', 0))
            buf = self._buf.setdefault(uart, bytearray())
            if b != 10:
                buf.append(b)
                continue
            line = buf.decode(errors='replace').rstrip('\r')
            buf.clear()
            self.lines.append(line)
            if line == 'RUN begin':
                begun = True
            elif line == 'RUN end' and begun:
                self._done.set()

    def _send(self, obj: dict) -> None:
        try:
            with self._stdin_lock:
                self._proc.stdin.write((json.dumps(obj) + '\n').encode())
                self._proc.stdin.flush()
        except (OSError, ValueError):
            pass

    def _read_err(self) -> None:
        for raw in self._proc.stderr:
            self.stderr.append(raw.decode(errors='replace').rstrip())

    def results(self) -> dict[str, tuple[str, str]]:
        """The RESULT lines of the first complete RUN: name -> (verdict, rest)."""
        out: dict[str, tuple[str, str]] = {}
        in_run = False
        for line in self.lines:
            if line == 'RUN begin':
                in_run, out = True, {}
            elif line == 'RUN end' and in_run:
                return out
            elif in_run and (m := RESULT_RE.match(line)):
                out[m.group(1)] = (m.group(2), m.group(3).strip())
        return out


@pytest.fixture(scope='module')
def run() -> LoopbackRun:
    gate.need_lib()
    r = LoopbackRun(_image(), BOARD_NETS)
    print('\n'.join(l for l in r.lines if l.startswith(('RESULT', 'RUN', 'VELXIO'))))
    return r


def test_a_complete_run(run: LoopbackRun) -> None:
    res = run.results()
    assert set(res) == set(TESTS), (res, run.lines[-20:])


@pytest.mark.parametrize('name', ['gpio_loopback', 'interrupt_rising', 'uart1_loopback',
                                  'delay_100ms'])
def test_result_passes(run: LoopbackRun, name: str) -> None:
    verdict, rest = run.results().get(name, ('missing', ''))
    assert verdict == 'PASS', f'{name}: {verdict} {rest}'


def test_pwm_on_a_netted_input(run: LoopbackRun) -> None:
    verdict, rest = run.results().get('pwm_1khz_25pct', ('missing', ''))
    if verdict == 'PASS':
        m = re.search(r'freq_hz=([\d.]+) duty_pct=([\d.]+)', rest)
        assert m and 950 < float(m.group(1)) < 1050 and 23 < float(m.group(2)) < 27, rest
        return
    if _c6_revision() < LEDC_WAVEFORM_REVISION:
        pytest.xfail(f'library C6 revision < {LEDC_WAVEFORM_REVISION}: the LEDC does not drive '
                     f'its pad (contract item 3); got {verdict} {rest}')
    pytest.fail(f'pwm_1khz_25pct: {verdict} {rest}')


def test_the_tab_is_not_flooded_with_pwm_edges(run: LoopbackRun) -> None:
    """The 1 kHz waveform on D2 is relayed to D3 inside the worker; the tab
    draws the PWM from ledc_duty, not from 2000 gpio_change events a second."""
    assert run.pin_events.get(2, 0) < 200, run.pin_events


def test_a_late_host_echo_cannot_break_the_jumper() -> None:
    """The browser's circuit solve used to push D1's net level back as a host
    set_pin, late and out of guest time: gpio_loopback read 7-14 of 20 with
    such an echo on the worker before the fix. A same-board net's pads are the
    worker's, so the echo is ignored and the loop stays 20/20."""
    gate.need_lib()
    r = LoopbackRun(_image(), BOARD_NETS, echo=True)
    verdict, rest = r.results().get('gpio_loopback', ('missing', ''))
    assert verdict == 'PASS', f'gpio_loopback with a host echo: {verdict} {rest}'
