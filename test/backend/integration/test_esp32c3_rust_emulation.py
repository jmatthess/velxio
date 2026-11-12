"""
test_esp32c3_rust_emulation.py: the Phase 0 boot gate for Rust (esp-hal) on
Velxio's ESP32-C3 emulator.

It runs the seed template (backend/app/services/rust-template) through the
production worker (esp32_worker.py, machine esp32c3-picsimlab; a Rust esp-hal
image without line sensors runs with `-icount` off, see icount_shift_for_run)
and checks:

  1. the image boots and prints the template's serial text on UART0;
  2. the LED (D10 = GPIO10) blinks at 2 Hz: >= 2 toggles, ~250 ms apart;
  3. pressing the button (set_pin on D1 = GPIO3) switches to fast blink
     (~50 ms) and prints "Button pressed: fast blink";
  4. no reset loop across 30 s: one ROM banner, one app banner, and the LED
     still toggling at the end.

Firmware: VELXIO_RUST_IMAGE=<merged .bin from `espflash save-image --merge`>,
else the template is built here with cargo + espflash (on PATH or in
~/.cargo/bin), RUSTUP_TOOLCHAIN=VELXIO_RUST_TOOLCHAIN (default 1.99.1).
libqemu: VELXIO_LIBQEMU_RISCV32, else /app/lib, else backend/app/services
(esp32c3-rom.bin must sit beside it). Skipped when either is missing.

Inside the dev container (the image ships no tests and no pytest):

    docker cp test/backend/integration/test_esp32c3_rust_emulation.py velxio-dev:/tmp/
    docker exec velxio-dev pip install -q pytest
    docker exec velxio-dev python -m pytest -v -p no:cacheprovider \\
        /tmp/test_esp32c3_rust_emulation.py

From a checkout with the libs in place: pytest test/backend/integration/test_esp32c3_rust_emulation.py -v
"""
from __future__ import annotations

import base64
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
TARGET = 'riscv32imc-unknown-none-elf'
MACHINE = 'esp32c3-picsimlab'

LED_GPIO = 10      # XIAO D10 on the ESP32-C3
BUTTON_GPIO = 3    # XIAO D1 on the ESP32-C3
RUN_SECONDS = 30.0
PRESS_AFTER_S = 5.0    # seconds after the first LED toggle
PRESS_HOLD_S = 0.3
SLOW_HALF_PERIOD = 0.250
FAST_HALF_PERIOD = 0.050


def _first_file(cands) -> Path | None:
    for c in cands:
        if c and Path(c).is_file():
            return Path(c)
    return None


def _find_lib() -> Path | None:
    lib = _first_file([os.environ.get('VELXIO_LIBQEMU_RISCV32'), '/app/lib/libqemu-riscv32.so',
                       *(d / 'libqemu-riscv32.so' for d in SERVICE_DIRS)])
    if lib and (lib.parent / 'esp32c3-rom.bin').is_file():
        return lib
    return None


WORKER = _first_file([os.environ.get('VELXIO_ESP32_WORKER'),
                      *(d / 'esp32_worker.py' for d in SERVICE_DIRS)])
TEMPLATE = next((d / 'rust-template' for d in SERVICE_DIRS
                 if (d / 'rust-template' / 'Cargo.toml').is_file()), None)
LIB = _find_lib()


def _tool(name: str) -> str | None:
    found = shutil.which(name) or _first_file([Path.home() / '.cargo' / 'bin' / name])
    return str(found) if found else None


def _build_template(work: Path) -> bytes:
    """Build the template the way the backend will: no .cargo/config, no
    rust-toolchain file; --target and RUSTUP_TOOLCHAIN come from outside."""
    cargo, espflash = _tool('cargo'), _tool('espflash')
    if not (cargo and espflash and TEMPLATE):
        pytest.skip('no VELXIO_RUST_IMAGE and no cargo/espflash/template to build one')
    proj = work / 'project'
    shutil.copytree(TEMPLATE, proj, ignore=shutil.ignore_patterns('target', '*.md'))
    env = dict(os.environ, RUSTUP_TOOLCHAIN=RUST_TOOLCHAIN, CARGO_TERM_COLOR='never',
               CARGO_TARGET_DIR=os.environ.get('VELXIO_RUST_TARGET_DIR', str(work / 'target')))
    env['PATH'] = env.get('PATH', '') + os.pathsep + str(Path(cargo).parent)
    cmd = [cargo, 'build', '--release', '--target', TARGET]
    if (proj / 'Cargo.lock').is_file():
        cmd.append('--locked')
    t0 = time.monotonic()
    r = subprocess.run(cmd, cwd=proj, env=env, capture_output=True, text=True, timeout=900)
    assert r.returncode == 0, f'cargo build failed:\n{r.stderr[-4000:]}'
    print(f'cargo build: {time.monotonic() - t0:.1f} s')
    elf = Path(env['CARGO_TARGET_DIR']) / TARGET / 'release' / 'velxio_rust'
    out = work / 'merged.bin'
    r = subprocess.run([espflash, 'save-image', '--chip', 'esp32c3', '--merge', str(elf), str(out)],
                       env=env, capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, f'espflash save-image failed:\n{r.stderr[-4000:]}'
    return out.read_bytes()


class Run:
    """The worker on the firmware for RUN_SECONDS, with one button press."""

    def __init__(self, firmware: bytes) -> None:
        # Trim like the compile service does; the worker pads it back.
        cfg = {'lib_path': str(LIB), 'machine': MACHINE,
               'firmware_b64': base64.b64encode(firmware.rstrip(b'\xff')).decode()}
        self.toggles: list[tuple[float, int]] = []
        self.lines: list[tuple[float, str]] = []
        self.stderr: list[str] = []
        self.press_at: float | None = None
        self._uart = bytearray()
        self._proc = subprocess.Popen([sys.executable, str(WORKER)], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self._t0 = time.monotonic()
        self._send(cfg)
        threading.Thread(target=self._read_out, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()
        try:
            self._drive()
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
            if evt.get('type') == 'gpio_change' and evt.get('pin') == LED_GPIO:
                self.toggles.append((self._now(), int(evt.get('state', 0))))
            elif evt.get('type') == 'uart_tx' and evt.get('uart') == 0:
                b = int(evt.get('byte', 0))
                if b == 10:
                    self.lines.append((self._now(), self._uart.decode(errors='replace').rstrip()))
                    self._uart.clear()
                else:
                    self._uart.append(b)

    def _read_err(self) -> None:
        for raw in self._proc.stderr:
            self.stderr.append(raw.decode(errors='replace').rstrip())

    def _drive(self) -> None:
        self._send({'cmd': 'set_pin', 'pin': BUTTON_GPIO, 'value': 1})  # released (pull-up)
        while self._now() < RUN_SECONDS and self._proc.poll() is None:
            if self.press_at is None and self.toggles and \
                    self._now() > self.toggles[0][0] + PRESS_AFTER_S:
                self._send({'cmd': 'set_pin', 'pin': BUTTON_GPIO, 'value': 0})
                self.press_at = self._now()
                time.sleep(PRESS_HOLD_S)
                self._send({'cmd': 'set_pin', 'pin': BUTTON_GPIO, 'value': 1})
            time.sleep(0.05)

    def text(self) -> list[str]:
        return [line for _, line in self.lines]

    def half_periods(self, start: float, end: float) -> list[float]:
        ts = [t for t, _ in self.toggles if start <= t <= end]
        return [b - a for a, b in zip(ts, ts[1:])]


@pytest.fixture(scope='module')
def run() -> Run:
    if LIB is None:
        pytest.skip('libqemu-riscv32.so with esp32c3-rom.bin not found')
    if WORKER is None:
        pytest.skip('esp32_worker.py not found')
    image = os.environ.get('VELXIO_RUST_IMAGE')
    if image:
        firmware = Path(image).read_bytes()
    else:
        with tempfile.TemporaryDirectory(prefix='velxio-rust-gate-') as tmp:
            firmware = _build_template(Path(tmp))
    r = Run(firmware)
    print(f'{len(r.toggles)} LED toggles, press at {r.press_at}, {len(r.lines)} serial lines')
    if r.press_at is not None and r.toggles:
        slow = r.half_periods(r.toggles[0][0], r.press_at)
        fast = r.half_periods(r.press_at + 0.5, RUN_SECONDS)
        if slow and fast:
            print(f'median half-period: slow {statistics.median(slow) * 1000:.0f} ms, '
                  f'fast {statistics.median(fast) * 1000:.0f} ms')
    return r


def test_runs_on_host_time(run: Run) -> None:
    args = next((line for line in run.stderr if 'QEMU args:' in line), '')
    assert MACHINE in args and "'-icount'" not in args, args or run.stderr[:20]


def test_boots_and_prints(run: Run) -> None:
    text = run.text()
    assert 'Hello from Rust on esp32c3!' in text, text[:40]
    assert 'LED on GPIO10, button on GPIO3' in text
    assert 'LED ON' in text and 'LED OFF' in text


def test_led_blinks_at_2hz(run: Run) -> None:
    assert len(run.toggles) >= 2, f'LED never toggled; serial: {run.text()[-20:]}'
    assert run.press_at is not None
    halves = run.half_periods(run.toggles[0][0], run.press_at)
    assert len(halves) >= 8, halves
    med = statistics.median(halves)
    # Nominal 250 ms; the Arduino C3 blink measures ~275 ms here.
    assert 0.7 * SLOW_HALF_PERIOD <= med <= 1.6 * SLOW_HALF_PERIOD, (med, halves)
    states = [s for _, s in run.toggles]
    assert all(a != b for a, b in zip(states, states[1:])), 'GPIO events are not alternating'


def test_button_switches_to_fast_blink(run: Run) -> None:
    assert run.press_at is not None, 'never pressed: the LED did not start blinking'
    pressed = [t for t, line in run.lines if line == 'Button pressed: fast blink']
    assert pressed, f'no press message; serial after press: ' \
                    f'{[l for t, l in run.lines if t >= run.press_at][:10]}'
    assert run.press_at <= pressed[0] <= run.press_at + 1.0, (run.press_at, pressed)
    halves = run.half_periods(run.press_at + 0.5, RUN_SECONDS)
    assert len(halves) >= 20, halves
    med = statistics.median(halves)
    assert 0.5 * FAST_HALF_PERIOD <= med <= 2.5 * FAST_HALF_PERIOD, (med, halves[:20])


def test_no_reset_loop(run: Run) -> None:
    text = run.text()
    assert sum(line.startswith('ESP-ROM:') for line in text) == 1, 'the chip rebooted'
    assert text.count('Hello from Rust on esp32c3!') == 1, 'the app restarted'
    assert not any('rst:0x' in line and 'POWERON' not in line for line in text), \
        [line for line in text if 'rst:0x' in line]
    assert not any('panic' in line.lower() or 'exception' in line.lower() for line in text)
    assert run.alive_at_end, f'worker exited; stderr tail: {run.stderr[-10:]}'
    assert run.toggles and run.toggles[-1][0] > RUN_SECONDS - 2.0, \
        f'LED stopped toggling at {run.toggles[-1][0] if run.toggles else None}'
