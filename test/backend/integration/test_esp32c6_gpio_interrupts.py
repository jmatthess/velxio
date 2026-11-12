"""
test_esp32c6_gpio_interrupts.py: Arduino-ESP32 on the C6 emulator (machine
esp32c6-picsimlab): GPIO interrupts through the C6 interrupt matrix (GPIO
source 30), pad pulls, the XIAO's HWCDC Serial on the USB-Serial-JTAG port
(uart id 0x10), and a generic ESP32-C6 board on UART0.

  * ONLOW + INPUT_PULLUP on GPIO2 (XIAO D2): no interrupt while nothing drives
    the pin (the pad reads its IO_MUX pull-up), exactly one after the pin is
    pulled low (the ISR detaches itself), and the sketch reads the pin HIGH.
  * FALLING on GPIO23 (XIAO D5): three presses count three, releases none,
    while the sketch toggles GPIO22 (XIAO D4) as an output: both pads are
    past the C3's 22, so they need the C6's 31-pad GPIO.
  * Every pad GPIO0-30 except the USB pair (12, 13) toggles as an output.
  * HWCDC (XIAO ESP32-C6, USB CDC On Boot): `Serial.println` in setup() and
    in loop() reach the monitor on uart 16; bytes the host sends on uart 16
    come back through Serial.read(); Serial0 prints on UART0. The ROM and
    bootloader text is on UART0 only (no duplicate on the USB port).
  * esp32:esp32:esp32c6 (no CDC on boot): Serial is UART0, the LED pin toggles.
  * micropython-esp32c6.bin boots to a REPL on both ports.

Host events (presses, input) are timed from the sketch's "ready" line, not
from the worker start, so a slow host does not shift them into the boot.

The sketches compile through the running backend (VELXIO_API_BASE, default
http://127.0.0.1:80 inside the container, else http://127.0.0.1:3080), or come
from VELXIO_C6_PROBES (arduino-*-c6.bin). libqemu and the worker are found like
test_esp32c6_rust_emulation.py does.

    docker cp test/backend/integration/test_esp32c6_rust_emulation.py velxio-dev:/tmp/
    docker cp test/backend/integration/test_esp32c6_gpio_interrupts.py velxio-dev:/tmp/
    docker exec velxio-dev python -m pytest -v -p no:cacheprovider /tmp/test_esp32c6_gpio_interrupts.py
"""
from __future__ import annotations

import base64
import importlib.util
import json
import os
import urllib.request
from pathlib import Path

import pytest

pytestmark = pytest.mark.integration

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('_c6_gate', HERE / 'test_esp32c6_rust_emulation.py')
gate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gate)  # type: ignore[union-attr]

XIAO = 'esp32:esp32:XIAO_ESP32C6'
GENERIC = 'esp32:esp32:esp32c6'
ONLOW_PIN = 2
FALL_PIN = 23
OUT_PIN = 22
# Pads that toggle in the sweep: GPIO0-30 but the USB-Serial-JTAG pair
SWEEP_PADS = [p for p in range(31) if p not in (12, 13)]

ONLOW_SKETCH = """
volatile int lows = 0;
void IRAM_ATTR onLow() { lows++; detachInterrupt(digitalPinToInterrupt(2)); }
void setup() {
  Serial.begin(115200);
  pinMode(2, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(2), onLow, ONLOW);
  Serial.println("C6 ONLOW ready");
}
void loop() {
  delay(250);
  Serial.print("lows="); Serial.print(lows);
  Serial.print(" level="); Serial.println(digitalRead(2));
}
"""

FALLING_SKETCH = """
volatile int falls = 0;
void IRAM_ATTR onFall() { falls++; }
int n = 0;
void setup() {
  Serial.begin(115200);
  pinMode(23, INPUT_PULLUP);
  pinMode(22, OUTPUT);
  attachInterrupt(digitalPinToInterrupt(23), onFall, FALLING);
  Serial.println("C6 FALLING ready");
}
void loop() {
  delay(250);
  digitalWrite(22, n++ & 1);
  Serial.print("falls="); Serial.println(falls);
}
"""

SWEEP_SKETCH = """
const int pads[] = {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 14, 15, 16, 17, 18, 19, 20,
                    21, 22, 23, 24, 25, 26, 27, 28, 29, 30};
const int npads = sizeof(pads) / sizeof(pads[0]);
int n = 0;
void setup() {
  Serial.begin(115200);
  for (int i = 0; i < npads; i++) pinMode(pads[i], OUTPUT);
  Serial.println("C6 SWEEP ready");
}
void loop() {
  for (int i = 0; i < npads; i++) digitalWrite(pads[i], (n + i) & 1);
  n++;
  delay(200);
  Serial.print("sweep "); Serial.println(n);
}
"""

HWCDC_SKETCH = """
void setup() {
  Serial.begin(115200);
  Serial0.begin(115200);
  pinMode(15, OUTPUT);
  Serial.println("C6 Arduino setup (HWCDC)");
  Serial0.println("C6 Arduino setup (UART0)");
}
int n = 0;
void loop() {
  digitalWrite(15, n & 1);
  Serial.print("tick "); Serial.println(n);
  Serial0.print("u0 tick "); Serial0.println(n);
  n++;
  delay(250);
  while (Serial.available()) { int c = Serial.read(); Serial.print("echo:"); Serial.println((char)c); }
}
"""

GENERIC_SKETCH = """
void setup() { Serial.begin(115200); pinMode(8, OUTPUT); Serial.println("generic C6 setup"); }
int n = 0;
void loop() { digitalWrite(8, n & 1); Serial.print("gen tick "); Serial.println(n++); delay(250); }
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


def _firmware(sketch: str, fqbn: str, probe_name: str) -> bytes:
    if gate.PROBES is not None and (gate.PROBES / probe_name).is_file() \
            and not os.environ.get('VELXIO_C6_RECOMPILE'):
        return (gate.PROBES / probe_name).read_bytes()
    base = _api_base()
    if base is None:
        gate.skip_or_fail(f'no Velxio backend to compile the sketch and no {probe_name}')
    body = json.dumps({'files': [{'name': 'sketch.ino', 'content': sketch}],
                       'board_fqbn': fqbn}).encode()
    req = urllib.request.Request(base + '/api/compile/', body, {'Content-Type': 'application/json'})
    res = json.loads(urllib.request.urlopen(req, timeout=1800).read())
    assert res.get('success') and res.get('binary_content'), (res.get('error'), res.get('stderr', '')[-2000:])
    return base64.b64decode(res['binary_content'])


def _last(lines: list[str], prefix: str) -> str | None:
    hits = [l for l in lines if l.startswith(prefix)]
    return hits[-1] if hits else None


@pytest.fixture(scope='module')
def onlow_run():
    fw = _firmware(ONLOW_SKETCH, XIAO, 'arduino-onlow-c6.bin')
    return gate.Run(fw, seconds=12.0, anchor='C6 ONLOW ready',
                    presses=[(3.0, ONLOW_PIN, 0), (3.3, ONLOW_PIN, 1)])


def test_onlow_pullup_does_not_fire_at_attach(onlow_run) -> None:
    idle = [l for l in onlow_run.after_anchor(0.0, 2.9) if l.startswith('lows=')]
    assert idle, onlow_run.text()[:20]
    assert all(l == 'lows=0 level=1' for l in idle), idle


def test_onlow_fires_once_on_a_press(onlow_run) -> None:
    after = onlow_run.after_anchor(3.5)
    assert after and _last(after, 'lows=') == 'lows=1 level=1', onlow_run.text()[-10:]


def test_falling_counts_presses_only_on_high_pads() -> None:
    fw = _firmware(FALLING_SKETCH, XIAO, 'arduino-falling23-c6.bin')
    presses = []
    for k in range(3):
        presses += [(2.0 + k, FALL_PIN, 0), (2.3 + k, FALL_PIN, 1)]
    r = gate.Run(fw, seconds=12.0, presses=presses, anchor='C6 FALLING ready', led_gpio=OUT_PIN)
    assert _last(r.after_anchor(0.0, 1.9), 'falls=') == 'falls=0', r.text()[:20]
    assert _last(r.after_anchor(5.5), 'falls=') == 'falls=3', r.text()[-10:]
    # GPIO22 as an output reaches the host, at the 250 ms loop rate (a ceiling too)
    assert len(r.toggles) >= 10, r.toggles
    assert len(r.toggles) <= gate.max_toggles(r.seconds, 0.25), len(r.toggles)


def test_every_pad_toggles_as_an_output() -> None:
    fw = _firmware(SWEEP_SKETCH, XIAO, 'arduino-sweep-c6.bin')
    r = gate.Run(fw, seconds=8.0, anchor='C6 SWEEP ready', led_gpio=-1)
    assert r.anchor_at is not None, r.text()[:20]
    dead = [p for p in SWEEP_PADS if len(r.pins.get(p, [])) < 4]
    assert not dead, {p: len(r.pins.get(p, [])) for p in SWEEP_PADS}


@pytest.fixture(scope='module')
def hwcdc_run():
    fw = _firmware(HWCDC_SKETCH, XIAO, 'arduino-blink-c6.bin')
    return gate.Run(fw, seconds=8.0, led_gpio=15, anchor='C6 Arduino setup (HWCDC)',
                    rx=[(2.0, gate.USJ, b'Z')])


def test_hwcdc_serial_on_the_usb_port(hwcdc_run) -> None:
    usb = hwcdc_run.uart_text(gate.USJ)
    assert usb and usb[0] == 'C6 Arduino setup (HWCDC)', usb[:5]
    ticks = [l for l in usb if l.startswith('tick ')]
    assert len(ticks) >= 10, usb[-5:]
    assert ticks == [f'tick {i}' for i in range(len(ticks))], 'bytes lost on the USB port'


def test_hwcdc_receives_from_the_host(hwcdc_run) -> None:
    assert 'echo:Z' in hwcdc_run.uart_text(gate.USJ), hwcdc_run.uart_text(gate.USJ)[-10:]


def test_serial0_and_boot_text_on_uart0_only(hwcdc_run) -> None:
    u0 = hwcdc_run.uart_text(0)
    assert any(l.startswith('ESP-ROM:esp32c6') for l in u0), u0[:5]
    assert 'C6 Arduino setup (UART0)' in u0 and 'u0 tick 5' in u0, u0[-5:]
    usb = hwcdc_run.uart_text(gate.USJ)
    assert not any(l.startswith(('ESP-ROM:', 'rst:', 'load:', 'entry ')) for l in usb), usb[:10]


def test_hwcdc_led_toggles(hwcdc_run) -> None:
    assert len(hwcdc_run.toggles) >= 10, hwcdc_run.toggles


def test_generic_board_serial_on_uart0() -> None:
    fw = _firmware(GENERIC_SKETCH, GENERIC, 'arduino-generic-c6.bin')
    r = gate.Run(fw, seconds=6.0, led_gpio=8)
    u0 = r.uart_text(0)
    assert 'generic C6 setup' in u0 and 'gen tick 5' in u0, u0[-10:]
    assert len(r.toggles) >= 6, r.toggles
    assert r.alive_at_end


def test_micropython_boots_to_a_repl_on_both_ports() -> None:
    """frontend/public/firmware/micropython-esp32c6.bin (IDF 5.5.1). Its app
    used to spin on APB_SARADC_INT_RAW (the RNG's one-shot ADC read) before the
    C6 machine had a SARADC. MicroPython's REPL runs on UART0 and on the USB
    port at once, so the banner appears on both; input on the USB port works."""
    fw = None
    for d in (gate.PROBES, gate.ROOT / 'frontend' / 'public' / 'firmware'):
        if d is not None and (Path(d) / 'micropython-esp32c6.bin').is_file():
            fw = (Path(d) / 'micropython-esp32c6.bin').read_bytes()
            break
    if fw is None:
        gate.skip_or_fail('micropython-esp32c6.bin not found')
    r = gate.Run(fw, seconds=12.0, anchor='Type "help()" for more information.',
                 rx=[(1.0, gate.USJ, b'print(6*7)\r')])
    for uart in (0, gate.USJ):
        assert any(l.startswith('MicroPython v') for l in r.uart_text(uart)), (uart, r.uart_text(uart)[:10])
    assert '42' in r.uart_text(gate.USJ), r.uart_text(gate.USJ)[-5:]
    assert r.alive_at_end
