"""
test_esp32c6_rust_emulation.py: the boot gate for Rust (esp-hal) on Velxio's
ESP32-C6 emulator (machine esp32c6-picsimlab, docs/qemu-patches 0006+).

It runs the seed template (backend/app/services/rust-template, cargo feature
`esp32c6`, espflash's merged image with its IDF 6.1 bootloader) through the
production worker (esp32_worker.py) and checks:

  1. the library exports `velxio_cap_c6` and has the machine;
  2. the image boots (ROM banner, 2nd-stage bootloader) and the template's
     text reaches the serial monitor. esp-println's `auto` mode writes to the
     USB-Serial-JTAG port when it sees a host (SOF), so the monitor stream is
     UART0 and the USJ port (uart id 0x10) merged;
  3. the LED (XIAO D10 = GPIO18) blinks at 2 Hz;
  4. pressing the button (set_pin on D1 = GPIO1) goes through the esp-hal
     `#[handler]` GPIO interrupt and switches to fast blink (~50 ms);
  5. no reset loop across the run.

Firmware: VELXIO_RUST_C6_IMAGE=<merged .bin>, else gate-template-c6.bin in
VELXIO_C6_PROBES (default ../velxio-shared/c6-probes beside the repo, then
/tmp/c6-probes), else the template is built here with cargo + espflash.
libqemu: VELXIO_LIBQEMU_RISCV32, else /app/lib, else backend/app/services
(esp32c6-rom.bin must sit beside it; prebuilt/qemu is not in git, see
docs/BUILD-QEMU.md section 5 for the ROM). Worker: VELXIO_ESP32_WORKER.
With VELXIO_REQUIRE_C6=1 a missing library, ROM, worker or image FAILS the
test instead of skipping it (use it wherever the C6 is expected to run).

    docker cp test/backend/integration/test_esp32c6_rust_emulation.py velxio-dev:/tmp/
    docker exec velxio-dev python -m pytest -v -p no:cacheprovider /tmp/test_esp32c6_rust_emulation.py
"""
from __future__ import annotations

import base64
import ctypes
import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import pytest

pytestmark = pytest.mark.integration

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent.parent
SERVICE_DIRS = [ROOT / 'backend' / 'app' / 'services', Path('/app/app/services')]

RUST_TOOLCHAIN = os.environ.get('VELXIO_RUST_TOOLCHAIN', '1.99.1')
TARGET = 'riscv32imac-unknown-none-elf'
MACHINE = 'esp32c6-picsimlab'
CAP = 'velxio_cap_c6'
USJ = 0x10

LED_GPIO = 18      # XIAO D10 on the ESP32-C6
BUTTON_GPIO = 1    # XIAO D1 on the ESP32-C6
RUN_SECONDS = 30.0
PRESS_AFTER_S = 5.0
PRESS_HOLD_S = 0.3
SLOW_HALF_PERIOD = 0.250
FAST_HALF_PERIOD = 0.050


def _first_file(cands) -> Path | None:
    for c in cands:
        if c and Path(c).is_file():
            return Path(c)
    return None


def _first_dir(cands) -> Path | None:
    for c in cands:
        if c and Path(c).is_dir():
            return Path(c)
    return None


def _find_lib(chip: str = 'esp32c6') -> Path | None:
    explicit = os.environ.get('VELXIO_LIBQEMU_RISCV32')
    candidates = [Path(explicit)] if explicit else [
        Path('/app/lib/libqemu-riscv32.so'),
        *(d / 'libqemu-riscv32.so' for d in SERVICE_DIRS),
    ]
    for lib in candidates:
        if lib.is_file() and (lib.parent / f'{chip}-rom.bin').is_file():
            return lib
    return None


WORKER = _first_file([os.environ.get('VELXIO_ESP32_WORKER'),
                      *(d / 'esp32_worker.py' for d in SERVICE_DIRS)])
TEMPLATE = next((d / 'rust-template' for d in SERVICE_DIRS
                 if (d / 'rust-template' / 'Cargo.toml').is_file()), None)
LIB = _find_lib()
PROBES = _first_dir([os.environ.get('VELXIO_C6_PROBES'),
                     HERE.parents[3] / 'velxio-shared' / 'c6-probes' if len(HERE.parents) > 3 else None,
                     '/tmp/c6-probes'])


REQUIRE_C6 = os.environ.get('VELXIO_REQUIRE_C6', '') not in ('', '0')


def skip_or_fail(reason: str) -> None:
    """Skip, or fail when VELXIO_REQUIRE_C6=1 says the C6 must be testable here."""
    if REQUIRE_C6:
        pytest.fail(f'VELXIO_REQUIRE_C6=1: {reason}')
    pytest.skip(reason)


def need_lib() -> None:
    if LIB is None or WORKER is None:
        skip_or_fail('libqemu-riscv32.so (+ esp32c6-rom.bin beside it) or esp32_worker.py not found')


def _tool(name: str) -> str | None:
    found = shutil.which(name) or _first_file([Path.home() / '.cargo' / 'bin' / name])
    return str(found) if found else None


def build_template(work: Path) -> bytes:
    """Build the template for the C6 the way the backend does."""
    cargo, espflash = _tool('cargo'), _tool('espflash')
    if not (cargo and espflash and TEMPLATE):
        skip_or_fail('no C6 image and no cargo/espflash/template to build one')
    proj = work / 'project'
    shutil.copytree(TEMPLATE, proj, ignore=shutil.ignore_patterns('target', '*.md'))
    env = dict(os.environ, RUSTUP_TOOLCHAIN=RUST_TOOLCHAIN, CARGO_TERM_COLOR='never',
               CARGO_TARGET_DIR=os.environ.get('VELXIO_RUST_TARGET_DIR', str(work / 'target')))
    env['PATH'] = env.get('PATH', '') + os.pathsep + str(Path(cargo).parent)
    cmd = [cargo, 'build', '--release', '--target', TARGET, '--no-default-features',
           '--features', 'esp32c6']
    if (proj / 'Cargo.lock').is_file():
        cmd.append('--locked')
    r = subprocess.run(cmd, cwd=proj, env=env, capture_output=True, text=True, timeout=900)
    assert r.returncode == 0, f'cargo build failed:\n{r.stderr[-4000:]}'
    elf = Path(env['CARGO_TARGET_DIR']) / TARGET / 'release' / 'velxio_rust'
    out = work / 'merged.bin'
    r = subprocess.run([espflash, 'save-image', '--chip', 'esp32c6', '--merge', str(elf), str(out)],
                       env=env, capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, f'espflash save-image failed:\n{r.stderr[-4000:]}'
    return out.read_bytes()


def probe(name: str) -> bytes:
    need_lib()
    if PROBES is None or not (PROBES / name).is_file():
        skip_or_fail(f'{name} not found (VELXIO_C6_PROBES)')
    return (PROBES / name).read_bytes()


class Run:
    """The worker on a C6 image for `seconds`, with timed set_pin events.

    `presses` = [(t, pin, level)] and `rx` = [(t, uart, bytes)]. Their times
    count from the moment the serial line `anchor` arrives (from the worker
    start without an anchor); nothing is sent before it. With `button=True`
    the button is pressed PRESS_AFTER_S after the first LED toggle (the Rust
    gate). Serial bytes are kept per UART id (0, 1, 0x10) and merged into
    `lines` in arrival order; every GPIO change is kept per pin in `pins`.
    """

    def __init__(self, firmware: bytes, seconds: float = RUN_SECONDS, presses=(),
                 button: bool = False, sensors=None, firmware_kind: str | None = None,
                 led_gpio: int = LED_GPIO, rx: list | None = None,
                 anchor: str | None = None, board_nets: list | None = None,
                 stop_line: str | None = None) -> None:
        need_lib()
        cfg = {'lib_path': str(LIB), 'machine': MACHINE,
               'firmware_b64': base64.b64encode(firmware.rstrip(b'\xff')).decode(),
               'sensors': sensors or []}
        if firmware_kind:
            cfg['firmware_kind'] = firmware_kind
        if board_nets:
            cfg['board_nets'] = board_nets
        self.led_gpio = led_gpio
        self.seconds = seconds
        self.toggles: list[tuple[float, int]] = []
        self.lines: list[tuple[float, str]] = []
        self.by_uart: dict[int, list[tuple[float, str]]] = {}
        self.raw: dict[int, bytearray] = {}
        self.stderr: list[str] = []
        self.i2c_transactions: list[dict] = []
        self.press_at: float | None = None
        self.pins: dict[int, list[tuple[float, int]]] = {}
        self.anchor = anchor
        self.stop_line = stop_line
        self.anchor_at: float | None = None if anchor else 0.0
        self._buf: dict[int, bytearray] = {}
        self._proc = subprocess.Popen([sys.executable, str(WORKER)], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self._t0 = time.monotonic()
        self._send(cfg)
        threading.Thread(target=self._read_out, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()
        try:
            self._drive(sorted(presses), button, list(rx or []))
        finally:
            self.alive_at_end = self._proc.poll() is None
            try:
                self._send({'cmd': 'stop'})
            except OSError:
                pass
            time.sleep(0.5)
            if self._proc.poll() is None:
                self._proc.kill()
            self._proc.wait(timeout=10)

    def _now(self) -> float:
        return time.monotonic() - self._t0

    def _send(self, obj: dict) -> None:
        self._proc.stdin.write((json.dumps(obj) + '\n').encode())
        self._proc.stdin.flush()

    def _read_out(self) -> None:
        for raw in self._proc.stdout:
            i = raw.find(b'{"type":')
            if i < 0:
                continue
            try:
                evt = json.loads(raw[i:])
            except ValueError:
                continue
            if evt.get('type') == 'gpio_change':
                change = (self._now(), int(evt.get('state', 0)))
                self.pins.setdefault(int(evt.get('pin', -1)), []).append(change)
                if evt.get('pin') == self.led_gpio:
                    self.toggles.append(change)
            elif evt.get('type') == 'i2c_transaction':
                self.i2c_transactions.append(evt)
            elif evt.get('type') == 'uart_tx':
                uart = int(evt.get('uart', 0))
                b = int(evt.get('byte', 0))
                self.raw.setdefault(uart, bytearray()).append(b)
                buf = self._buf.setdefault(uart, bytearray())
                if b == 10:
                    line = (self._now(), buf.decode(errors='replace').rstrip())
                    if self.anchor_at is None and line[1] == self.anchor:
                        self.anchor_at = line[0]
                    self.lines.append(line)
                    self.by_uart.setdefault(uart, []).append(line)
                    buf.clear()
                else:
                    buf.append(b)

    def _read_err(self) -> None:
        for raw in self._proc.stderr:
            self.stderr.append(raw.decode(errors='replace').rstrip())

    def _drive(self, todo: list, button: bool, rx: list) -> None:
        if button:
            self._send({'cmd': 'set_pin', 'pin': BUTTON_GPIO, 'value': 1})  # released
        while self._now() < self.seconds and self._proc.poll() is None:
            if self.stop_line is not None and any(line == self.stop_line for _, line in self.lines):
                break
            if self.anchor_at is None:
                time.sleep(0.02)
                continue
            while todo and self._now() >= self.anchor_at + todo[0][0]:
                _, pin, level = todo.pop(0)
                self._send({'cmd': 'set_pin', 'pin': pin, 'value': level})
            while rx and self._now() >= self.anchor_at + rx[0][0]:
                _, uart, data = rx.pop(0)
                self._send({'cmd': 'uart_send', 'uart': uart,
                            'data': base64.b64encode(data).decode()})
            if button and self.press_at is None and self.toggles and \
                    self._now() > self.toggles[0][0] + PRESS_AFTER_S:
                self._send({'cmd': 'set_pin', 'pin': BUTTON_GPIO, 'value': 0})
                self.press_at = self._now()
                time.sleep(PRESS_HOLD_S)
                self._send({'cmd': 'set_pin', 'pin': BUTTON_GPIO, 'value': 1})
            time.sleep(0.02)

    def after_anchor(self, start: float, end: float | None = None) -> list[str]:
        """Serial lines from `start` to `end` seconds after the anchor line."""
        assert self.anchor_at is not None, f'anchor {self.anchor!r} never arrived: {self.text()[:20]}'
        lo, hi = self.anchor_at + start, self.anchor_at + (end if end is not None else 1e9)
        return [l for t, l in self.lines if lo <= t < hi]

    def text(self) -> list[str]:
        return [line for _, line in self.lines]

    def uart_text(self, uart: int) -> list[str]:
        return [line for _, line in self.by_uart.get(uart, [])]

    def half_periods(self, start: float, end: float) -> list[float]:
        ts = [t for t, _ in self.toggles if start <= t <= end]
        return [b - a for a, b in zip(ts, ts[1:])]


@pytest.fixture(scope='module')
def run() -> Run:
    need_lib()
    image = os.environ.get('VELXIO_RUST_C6_IMAGE')
    if image:
        firmware = Path(image).read_bytes()
    elif PROBES is not None and (PROBES / 'gate-template-c6.bin').is_file():
        firmware = (PROBES / 'gate-template-c6.bin').read_bytes()
    else:
        with tempfile.TemporaryDirectory(prefix='velxio-rust-c6-') as tmp:
            firmware = build_template(Path(tmp))
    r = Run(firmware, button=True, firmware_kind='rust')
    print(f'{len(r.toggles)} LED toggles, press at {r.press_at}, '
          f'{len(r.lines)} serial lines ({ {k: len(v) for k, v in r.by_uart.items()} })')
    return r


def test_library_exports_capability_marker() -> None:
    need_lib()
    lib = ctypes.CDLL(str(LIB))
    assert ctypes.c_int.in_dll(lib, CAP).value >= 1


def test_runs_on_the_c6_machine(run: Run) -> None:
    args = next((line for line in run.stderr if 'QEMU args:' in line), '')
    assert MACHINE in args, args or run.stderr[:20]
    assert not any(CAP in line for line in run.stderr), 'worker warned about the library'


def test_boots_and_prints(run: Run) -> None:
    text = run.text()
    assert any(line.startswith('ESP-ROM:esp32c6') for line in text), text[:10]
    assert 'Hello from Rust on esp32c6!' in text, text[:40]
    assert 'LED on GPIO18, button on GPIO1' in text
    assert 'LED ON' in text and 'LED OFF' in text


def test_led_blinks_at_2hz(run: Run) -> None:
    assert len(run.toggles) >= 2, f'LED never toggled; serial: {run.text()[-20:]}'
    assert run.press_at is not None
    halves = run.half_periods(run.toggles[0][0], run.press_at)
    assert len(halves) >= 8, halves
    med = statistics.median(halves)
    assert 0.7 * SLOW_HALF_PERIOD <= med <= 1.6 * SLOW_HALF_PERIOD, (med, halves)
    states = [s for _, s in run.toggles]
    assert all(a != b for a, b in zip(states, states[1:])), 'GPIO events are not alternating'


def test_button_interrupt_switches_to_fast_blink(run: Run) -> None:
    assert run.press_at is not None, 'never pressed: the LED did not start blinking'
    pressed = [t for t, line in run.lines if line == 'Button pressed: fast blink']
    assert pressed, f'no press message; serial after press: ' \
                    f'{[l for t, l in run.lines if t >= run.press_at][:10]}'
    assert run.press_at <= pressed[0] <= run.press_at + 1.0, (run.press_at, pressed)
    halves = run.half_periods(run.press_at + 0.5, run.seconds)
    assert len(halves) >= 20, halves
    med = statistics.median(halves)
    assert 0.5 * FAST_HALF_PERIOD <= med <= 2.5 * FAST_HALF_PERIOD, (med, halves[:20])


def max_toggles(seconds: float, fastest_half_period: float) -> int:
    """Toggle ceiling: what the fastest blink could produce, with 50 % slack."""
    return int(seconds / fastest_half_period * 1.5) + 2


def assert_no_storm(run: Run) -> None:
    """One press gives one press message and the LED never toggles faster than
    the fast blink: an interrupt that stays pending (a storm) shows up as a
    repeated message, a stalled LED or a burst of toggles."""
    presses = [l for l in run.text() if l.startswith('Button pressed')]
    assert len(presses) == 1, presses
    assert len(run.toggles) <= max_toggles(run.seconds, FAST_HALF_PERIOD), len(run.toggles)


def test_no_interrupt_storm(run: Run) -> None:
    assert_no_storm(run)


def test_no_reset_loop(run: Run) -> None:
    text = run.text()
    assert sum(line.startswith('ESP-ROM:') for line in text) == 1, 'the chip rebooted'
    assert text.count('Hello from Rust on esp32c6!') == 1, 'the app restarted'
    assert not any('panic' in line.lower() or 'exception' in line.lower() for line in text)
    assert run.alive_at_end, f'worker exited; stderr tail: {run.stderr[-10:]}'
    assert run.toggles and run.toggles[-1][0] > run.seconds - 2.0, \
        f'LED stopped toggling at {run.toggles[-1][0] if run.toggles else None}'
