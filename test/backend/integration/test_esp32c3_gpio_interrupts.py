"""
test_esp32c3_gpio_interrupts.py: Arduino-ESP32 GPIO interrupts on the C3
emulator, against the C3 GPIO model in docs/qemu-patches (0002).

  * ONLOW + INPUT_PULLUP: no interrupt while nothing drives the pin (the pad
    reads its IO_MUX pull-up inside QEMU, before the host has injected
    anything), exactly one after the pin is pulled low (the ISR detaches
    itself), and the sketch reads the pin HIGH at idle.
  * FALLING: three presses count three, releases count none.
  * A Rust DHT22 driver (VELXIO_RUST_DHT_IMAGE, else rust-dht22-c3.bin in the
    probe directory): with a DHT22 on the board the worker picks -icount 6 and
    every frame decodes.

The sketches compile through the running backend (VELXIO_API_BASE, default
http://127.0.0.1:80 inside the container, else http://127.0.0.1:3080). libqemu
and the worker are found like test_esp32c3_rust_emulation.py does. Skipped when
any of them is missing.

    docker cp test/backend/integration/test_esp32c3_rust_emulation.py velxio-dev:/tmp/
    docker cp test/backend/integration/test_esp32c3_gpio_interrupts.py velxio-dev:/tmp/
    docker exec velxio-dev python -m pytest -v -p no:cacheprovider /tmp/test_esp32c3_gpio_interrupts.py
"""
from __future__ import annotations

import base64
import importlib.util
import json
import os
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

import pytest

pytestmark = pytest.mark.integration

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('_rust_gate', HERE / 'test_esp32c3_rust_emulation.py')
gate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gate)  # type: ignore[union-attr]

ONLOW_PIN = 5
FALL_PIN = 3

ONLOW_SKETCH = """
// ONLOW + INPUT_PULLUP: no interrupt until the pin is pulled low.
volatile int lows = 0;
void IRAM_ATTR onLow() { lows++; detachInterrupt(digitalPinToInterrupt(5)); }
void setup() {
  Serial.begin(115200);
  pinMode(5, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(5), onLow, ONLOW);
  Serial.println("C3 ONLOW ready");
}
void loop() {
  delay(250);
  Serial.print("lows="); Serial.print(lows);
  Serial.print(" level="); Serial.println(digitalRead(5));
}
"""

FALLING_SKETCH = """
volatile int falls = 0;
void IRAM_ATTR onFall() { falls++; }
void setup() {
  Serial.begin(115200);
  pinMode(3, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(3), onFall, FALLING);
  Serial.println("C3 FALLING ready");
}
void loop() { delay(250); Serial.print("falls="); Serial.println(falls); }
"""


def _api_base() -> str | None:
    for base in (os.environ.get('VELXIO_API_BASE'), 'http://127.0.0.1:80', 'http://127.0.0.1:3080'):
        if not base:
            continue
        try:
            urllib.request.urlopen(base.rstrip('/') + '/health', timeout=3)
            return base.rstrip('/')
        except Exception:  # noqa: BLE001
            continue
    return None


def _compile(sketch: str) -> bytes:
    base = _api_base()
    if base is None:
        pytest.skip('no Velxio backend to compile the sketch')
    body = json.dumps({'files': [{'name': 'sketch.ino', 'content': sketch}],
                       'board_fqbn': 'esp32:esp32:esp32c3'}).encode()
    req = urllib.request.Request(base + '/api/compile/', body, {'Content-Type': 'application/json'})
    res = json.loads(urllib.request.urlopen(req, timeout=900).read())
    assert res.get('success') and res.get('binary_content'), (res.get('error'), res.get('stderr', '')[-2000:])
    return base64.b64decode(res['binary_content'])


def _run(firmware: bytes, seconds: float, presses=(), sensors=None) -> tuple[list, list]:
    """Run the worker; `presses` = [(t, pin, level)]. Returns (lines, stderr)."""
    if gate.LIB is None or gate.WORKER is None:
        pytest.skip('libqemu-riscv32.so (+ esp32c3-rom.bin) or esp32_worker.py not found')
    cfg = {'lib_path': str(gate.LIB), 'machine': 'esp32c3-picsimlab',
           'firmware_b64': base64.b64encode(firmware.rstrip(b'\xff')).decode(),
           'sensors': sensors or []}
    proc = subprocess.Popen([sys.executable, str(gate.WORKER)], stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    proc.stdin.write((json.dumps(cfg) + '\n').encode())
    proc.stdin.flush()
    t0 = time.monotonic()
    lines: list[tuple[float, str]] = []
    err: list[str] = []
    buf = bytearray()

    def rd() -> None:
        for raw in proc.stdout:
            i = raw.find(b'{"type":')
            if i < 0:
                continue
            try:
                evt = json.loads(raw[i:])
            except ValueError:
                continue
            if evt.get('type') == 'uart_tx' and evt.get('uart') == 0:
                b = int(evt.get('byte', 0))
                if b == 10:
                    lines.append((time.monotonic() - t0, buf.decode(errors='replace').rstrip()))
                    buf.clear()
                else:
                    buf.append(b)

    def er() -> None:
        for raw in proc.stderr:
            err.append(raw.decode(errors='replace').rstrip())

    threading.Thread(target=rd, daemon=True).start()
    threading.Thread(target=er, daemon=True).start()
    todo = sorted(presses)
    try:
        while time.monotonic() - t0 < seconds:
            while todo and time.monotonic() - t0 >= todo[0][0]:
                _, pin, level = todo.pop(0)
                proc.stdin.write((json.dumps({'cmd': 'set_pin', 'pin': pin, 'value': level}) + '\n').encode())
                proc.stdin.flush()
            time.sleep(0.02)
    finally:
        try:
            proc.stdin.write(b'{"cmd":"stop"}\n')
            proc.stdin.flush()
        except OSError:
            pass
        time.sleep(0.5)
        proc.kill()
        proc.wait(timeout=10)
    return lines, err


def _last(lines, prefix: str, before: float | None = None) -> str | None:
    hits = [l for t, l in lines if l.startswith(prefix) and (before is None or t < before)]
    return hits[-1] if hits else None


@pytest.fixture(scope='module')
def onlow_run():
    fw = _compile(ONLOW_SKETCH)
    return _run(fw, 9.0, presses=[(5.0, ONLOW_PIN, 0), (5.3, ONLOW_PIN, 1)])


def test_onlow_pullup_does_not_fire_at_attach(onlow_run) -> None:
    lines, _ = onlow_run
    idle = [l for t, l in lines if l.startswith('lows=') and t < 4.9]
    assert idle, [l for _, l in lines][:20]
    assert all(l == 'lows=0 level=1' for l in idle), idle


def test_onlow_fires_once_on_a_press(onlow_run) -> None:
    lines, _ = onlow_run
    assert _last(lines, 'lows=') in ('lows=1 level=1',), [l for _, l in lines][-10:]


def test_falling_counts_presses_only() -> None:
    fw = _compile(FALLING_SKETCH)
    presses = []
    for k in range(3):
        presses += [(4.0 + k, FALL_PIN, 0), (4.3 + k, FALL_PIN, 1)]
    lines, _ = _run(fw, 9.0, presses=presses)
    assert _last(lines, 'falls=', before=3.9) == 'falls=0', [l for _, l in lines][:20]
    assert _last(lines, 'falls=') == 'falls=3', [l for _, l in lines][-10:]


def test_rust_dht22_decodes_under_the_rust_line_sensor_shift() -> None:
    image = os.environ.get('VELXIO_RUST_DHT_IMAGE') or next(
        (str(p) for p in (Path(d) / 'rust-dht22-c3.bin' for d in
                          (os.environ.get('VELXIO_RUST_PROBES') or '/tmp/probes',
                           HERE.parents[3] / 'velxio-shared' / 'rust-probes'
                           if len(HERE.parents) > 3 else '/nonexistent'))
         if p.is_file()), None)
    if not image or not Path(image).is_file():
        pytest.skip('no Rust DHT22 image (VELXIO_RUST_DHT_IMAGE or rust-dht22-c3.bin in the probes)')
    lines, err = _run(Path(image).read_bytes(), 20.0,
                      sensors=[{'sensor_type': 'dht22', 'pin': 4, 'temperature': -12.3,
                                'humidity': 87.6}])
    args = next((l for l in err if 'QEMU args:' in l), '')
    assert "'-icount', '6'" in args, args
    frames = [l for _, l in lines if l.startswith('DHT')]
    assert frames and all(f == 'DHT T=-12.3 H=87.6' for f in frames), frames
