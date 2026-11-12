"""
test_esp32_component_matrix.py: the ESP32 component compatibility matrix.

Every ROW is one representative component of one bus, taken from the repo's
examples and component catalogue (the example and the part it stands for are
named on the row and checked to exist). Every COLUMN is one ESP32 board family
Velxio emulates in QEMU: esp32, esp32-s3, esp32-c3, esp32-c6. Each cell
compiles a small sketch for that family's FQBN, runs it headless through the
production worker (backend/app/services/esp32_worker.py, the process the
backend starts per browser tab), waits for the sketch's ready line, plays the
host side (a button press, a pot voltage, a sensor on the wire) and passes on
the FIRST worker event that shows the component reacted, the event the
frontend would draw it from:

  gpio_button    LED + pushbutton   gpio_change on the LED pad, FALLING interrupt count on serial
  ledc_servo     servo (LEDC PWM)   gpio_routing for the servo pad + ledc_duty ~7.5 % on its channel
  i2c_ssd1306    SSD1306 OLED       i2c_transaction {addr 0x3C, the init bytes}, endTransmission() == 0
  i2c_bmp280     BMP280             chip id 0x58 read back over Wire (serial)
  spi_ili9341    ILI9341 TFT        spi_batch stream carrying CASET + a 64-byte pixel write
  rmt_ws2812     WS2812 NeoPixel    ws2812_update {pin: the DIN pad, pixels: [the colour]}
  adc_pot        potentiometer      set_adc 1650 mV -> analogRead() ~2048 (serial)
  dht22_line     DHT22              worker line model -> "T=23.4 H=56.7" (serial)

A cell the emulator genuinely does not support is xfail(strict=True) with the
reason; strict means an unexpected pass FAILS the run, which is the signal to
flip the cell to supported (and to update docs/wiki/esp32-component-matrix.md).
A cell skips (never xfails) when the run cannot happen here: no libqemu / ROM,
no worker, no image and no backend to compile one, or a missing Arduino library.

Images are compiled once per (sketch, FQBN) through the backend's compile API
(VELXIO_API_BASE, default http://127.0.0.1:80 inside the container, else
:3080) and kept in a hash-keyed cache (VELXIO_MATRIX_CACHE, default
<tmp>/velxio-matrix-cache). VELXIO_MATRIX_PREBUILT names a directory of
prebuilt images (the same file names) looked at first, so a run can skip
compiling entirely. libqemu: VELXIO_LIBQEMU_XTENSA / VELXIO_LIBQEMU_RISCV32,
else /app/lib, else backend/app/services; the chip ROM must sit beside it.
Worker: VELXIO_ESP32_WORKER. VELXIO_MATRIX_STRICT=1 turns every skip into a
failure (for a host that is expected to run the whole matrix).

    docker cp test/backend/integration/test_esp32_component_matrix.py velxio-dev:/tmp/m/
    docker exec velxio-dev python -m pytest -v -p no:cacheprovider /tmp/m/test_esp32_component_matrix.py

`python test_esp32_component_matrix.py --prebuild [family ...]` compiles every
missing image into the cache without running anything.
"""
from __future__ import annotations

import base64
import dataclasses
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable

import pytest

pytestmark = pytest.mark.integration

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent.parent
SERVICE_DIRS = [ROOT / 'backend' / 'app' / 'services', Path('/app/app/services')]
LIB_DIRS = [Path('/app/lib'), *SERVICE_DIRS, ROOT / 'prebuilt' / 'qemu']

READY = 'MATRIX READY'
STRICT = os.environ.get('VELXIO_MATRIX_STRICT', '') not in ('', '0')


# ── Board families (the columns) ─────────────────────────────────────────────

@dataclasses.dataclass(frozen=True)
class Family:
    name: str       # Velxio's toQemuBoardType spelling
    fqbn: str       # what the board compiles as in Velxio
    machine: str    # QEMU machine the backend picks (esp32_lib_manager._MACHINE)
    arch: str       # 'xtensa' | 'riscv32'
    rom: str        # the chip ROM the machine loads from the library's directory


FAMILIES = {
    'esp32': Family('esp32', 'esp32:esp32:esp32', 'esp32-picsimlab', 'xtensa', 'esp32-v3-rom.bin'),
    'esp32-s3': Family('esp32-s3', 'esp32:esp32:esp32s3', 'esp32s3-picsimlab', 'xtensa',
                       'esp32s3_rev0_rom.bin'),
    'esp32-c3': Family('esp32-c3', 'esp32:esp32:esp32c3', 'esp32c3-picsimlab', 'riscv32',
                       'esp32c3-rom.bin'),
    # The XIAO is the C6 board Velxio ships: its Serial is HWCDC on the USB
    # Serial/JTAG (uart 16), which the merged line stream below reads too.
    'esp32-c6': Family('esp32-c6', 'esp32:esp32:XIAO_ESP32C6', 'esp32c6-picsimlab', 'riscv32',
                       'esp32c6-rom.bin'),
}


# ── Expectations ─────────────────────────────────────────────────────────────
# Why a cell is not supported. Keep these concrete: a reader must be able to
# tell from the reason what to build to flip the cell.
C3_NO_SPI = ('C3 picsimlab machine: GP-SPI2 is an unimplemented device (no picsimlab_spi shim, '
             'CS handler commented out; picsimlab_spi.c is built for CONFIG_XTENSA_ESP32 only)')
C3_NO_RMT = 'C3 picsimlab machine: RMT is an unimplemented device (esp32_rmt.c is Xtensa-only)'
C3_LEDC_ROUTING = ('C3: ledc_duty arrives with the exact duty, but no gpio_routing names the pad: the '
                   "C3's LEDC_LS_SIG_OUT0-5 are signals 45-50 and the worker still reads only the "
                   'classic 71-86 window on the C3 (esp32_signals.ledc_route_signal; a C3/S3 routing '
                   'fix is a behaviour change outside the C6 work), so the frontend cannot place the duty')
S3_LEDC_ROUTING = ('S3: ledc_duty arrives with the exact duty on channel 0, but the pad is announced as '
                   "signal 73, which the frontend mirror reads as classic HS channel 2: the S3's "
                   'LEDC_LS_SIG_OUT0-7 are signals 73-80 and the worker applies the classic 71-86 window '
                   'unchanged on the S3 (esp32_signals.ledc_route_signal), so the duty lands on no pad')
S3_NO_RMT = 'S3 picsimlab machine: no RMT model (esp32_rmt.c is the classic-ESP32 layout only)'


@dataclasses.dataclass(frozen=True)
class C6Pending:
    """A C6 cell that waits for a QEMU model. It is expected to PASS on a
    libqemu-riscv32 that exports `velxio_cap_c6_<key>` (or when
    VELXIO_MATRIX_C6_HAS lists the key, for a build without the markers), and
    is a strict xfail otherwise, so the same test is right on the library in
    /app/lib and on a newer one pointed at with VELXIO_LIBQEMU_RISCV32."""
    key: str     # 'ledc' | 'i2c' | 'spi' | 'rmt'
    label: str

    @property
    def symbol(self) -> str:
        return f'velxio_cap_c6_{self.key}'

    def reason(self) -> str:
        return (f'pending Q2 {self.label}: this libqemu-riscv32 has no {self.symbol}, i.e. the '
                f'esp32c6-picsimlab machine does not model it (c6-parity plan)')


def pending_q2(key: str, label: str) -> C6Pending:
    return C6Pending(key, label)


def _c6_caps() -> set[str]:
    """The C6 peripherals the library under test declares (see C6Pending)."""
    forced = os.environ.get('VELXIO_MATRIX_C6_HAS')
    if forced is not None:
        return {k.strip() for k in forced.split(',') if k.strip()}
    lib = find_lib(FAMILIES['esp32-c6'])
    if lib is None:
        return set()
    try:
        import ctypes
        handle = ctypes.CDLL(str(lib))
    except OSError:
        return set()
    caps = set()
    for key in ('ledc', 'i2c', 'spi', 'rmt'):
        try:
            getattr(handle, f'velxio_cap_c6_{key}')
            caps.add(key)
        except AttributeError:
            pass
    return caps


# ── Host-side helpers for the checks ─────────────────────────────────────────

def ledc_channel_of(signal_id: int) -> int | None:
    """The frontend mirror's channel for a gpio_routing signal id (classic ids,
    esp32_signals.channel_for_ledc_signal)."""
    if 71 <= signal_id <= 78:
        return signal_id - 71
    if 79 <= signal_id <= 86:
        return 8 + signal_id - 79
    return None


class Run:
    """The worker on one image: config, events, serial lines per UART, all
    timestamped from the worker start. `drive()` waits for READY, plays the
    host actions (times count from READY) and stops at the first moment
    `check(run)` is true, or at the timeout."""

    def __init__(self, family: Family, lib: Path, worker: Path, firmware: bytes,
                 sensors: list | None = None) -> None:
        self.family = family
        self.events: list[tuple[float, dict]] = []
        self.lines: list[tuple[float, int, str]] = []
        self.stderr: list[str] = []
        self.ready_at: float | None = None
        self._buf: dict[int, bytearray] = {}
        self._lock = threading.Lock()
        cfg = {'lib_path': str(lib), 'machine': family.machine,
               'firmware_b64': base64.b64encode(firmware.rstrip(b'\xff')).decode(),
               'sensors': sensors or []}
        self._proc = subprocess.Popen([sys.executable, str(worker)], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self._t0 = time.monotonic()
        self.send(cfg)
        threading.Thread(target=self._read_out, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()

    # plumbing
    def now(self) -> float:
        return time.monotonic() - self._t0

    def send(self, obj: dict) -> None:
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
            t = self.now()
            with self._lock:
                self.events.append((t, evt))
                if evt.get('type') == 'uart_tx':
                    uart, b = int(evt.get('uart', 0)), int(evt.get('byte', 0))
                    buf = self._buf.setdefault(uart, bytearray())
                    if b == 10:
                        line = buf.decode(errors='replace').rstrip('\r')
                        self.lines.append((t, uart, line))
                        if self.ready_at is None and line == READY:
                            self.ready_at = t
                        buf.clear()
                    else:
                        buf.append(b)

    def _read_err(self) -> None:
        for raw in self._proc.stderr:
            self.stderr.append(raw.decode(errors='replace').rstrip())

    # what the checks read (everything since the worker start)
    def of(self, kind: str) -> list[dict]:
        with self._lock:
            return [e for _, e in self.events if e.get('type') == kind]

    def text(self) -> list[str]:
        with self._lock:
            return [line for _, _, line in self.lines]

    def after_ready(self) -> list[str]:
        with self._lock:
            ready = self.ready_at if self.ready_at is not None else 1e9
            return [line for t, _, line in self.lines if t >= ready]

    def pin_changes(self, gpio: int) -> list[int]:
        return [int(e.get('state', 0)) for e in self.of('gpio_change') if e.get('pin') == gpio]

    def spi_stream(self) -> bytes:
        return b''.join(base64.b64decode(e['b64']) for e in self.of('spi_batch') if e.get('b64'))

    def drive(self, actions: list, check: Callable[['Run'], bool], boot_s: float,
              run_s: float) -> bool:
        todo = sorted(actions, key=lambda a: a[0])
        ok = False
        try:
            while self._proc.poll() is None:
                if self.ready_at is None:
                    if self.now() > boot_s:
                        break
                    time.sleep(0.02)
                    continue
                since = self.now() - self.ready_at
                while todo and since >= todo[0][0]:
                    self.send(todo.pop(0)[1])
                if check(self):
                    ok = True
                    break
                if since > run_s:
                    break
                time.sleep(0.05)
        finally:
            self.close()
        return ok

    def close(self) -> None:
        try:
            self.send({'cmd': 'stop'})
        except OSError:
            pass
        try:
            self._proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self._proc.kill()
            self._proc.wait(timeout=10)

    def report(self) -> str:
        """What a failed cell shows: where the run got to and what it emitted."""
        with self._lock:
            counts: dict[str, int] = {}
            for _, e in self.events:
                counts[e.get('type', '?')] = counts.get(e.get('type', '?'), 0) + 1
            tail = [f'[u{u}] {line}' for _, u, line in self.lines[-15:]]
        errs = [line for line in self.stderr if 'rror' in line or 'arning' in line][-8:]
        return (f'\n  ready at: {self.ready_at}\n  events: {counts}\n  serial tail:\n    '
                + '\n    '.join(tail) + '\n  worker log (errors/warnings):\n    '
                + '\n    '.join(errs))


# ── The rows ─────────────────────────────────────────────────────────────────

@dataclasses.dataclass(frozen=True)
class Case:
    id: str
    component: str      # tagName / metadata id of the part it stands for
    example: str        # the example id in frontend/src/data the sketch mirrors
    bus: str
    sketch: str         # str.format template over the family's `pins`
    pins: dict          # family -> {name: value}
    check: Callable[[Run, dict], bool]
    sensors: Callable[[dict], list] = lambda p: []
    actions: Callable[[dict], list] = lambda p: []
    expect: dict = dataclasses.field(default_factory=dict)   # family -> xfail reason
    run_s: float = 12.0


def _line_with(run: Run, pattern: str) -> bool:
    rx = re.compile(pattern)
    return any(rx.fullmatch(line) for line in run.after_ready())


# 1. LED + pushbutton: plain GPIO out, GPIO in with a FALLING interrupt.
GPIO_SKETCH = """
volatile int presses = 0;
void IRAM_ATTR onPress() {{ presses++; }}
void setup() {{
  Serial.begin(115200);
  pinMode({led}, OUTPUT);
  pinMode({btn}, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt({btn}), onPress, FALLING);
  Serial.println("MATRIX READY");
}}
int n = 0;
void loop() {{
  digitalWrite({led}, n++ & 1);
  Serial.print("presses="); Serial.println(presses);
  delay(100);
}}
"""


def _gpio_check(run: Run, p: dict) -> bool:
    return len(run.pin_changes(p['led'])) >= 4 and _line_with(run, r'presses=1')


# 2. Servo on LEDC: 50 Hz, 14-bit, alternating 1.5 ms / 1.0 ms pulses.
LEDC_SKETCH = """
void setup() {{
  Serial.begin(115200);
  ledcAttach({servo}, 50, 14);
  Serial.println("MATRIX READY");
}}
int n = 0;
void loop() {{
  ledcWrite({servo}, (n++ & 1) ? 819 : 1229);   // 1.0 ms / 1.5 ms of 20 ms
  delay(200);
}}
"""


def _ledc_check(run: Run, p: dict) -> bool:
    """What the frontend needs to move the servo: the pad's routing names a
    channel, and that channel's duty is the 1.5 ms pulse."""
    chans = {ledc_channel_of(int(e['signal_id'])) for e in run.of('gpio_routing')
             if e.get('gpio') == p['servo']}
    chans.discard(None)
    return any(e.get('channel') in chans and abs(float(e.get('duty_pct', -1)) - 7.5) < 0.6
               for e in run.of('ledc_duty'))


# 3. SSD1306 over I2C: the start of the panel's init sequence.
OLED_INIT = [0x00, 0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0x8D, 0x14, 0xAF]
SSD1306_SKETCH = """
#include <Wire.h>
void setup() {{
  Serial.begin(115200);
  Wire.begin({sda}, {scl});
  Serial.println("MATRIX READY");
}}
void loop() {{
  const uint8_t init[] = {{0x00, 0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0x8D, 0x14, 0xAF}};
  Wire.beginTransmission(0x3C);
  Wire.write(init, sizeof init);
  uint8_t err = Wire.endTransmission();
  Serial.print("oled err="); Serial.println(err);
  delay(300);
}}
"""


def _ssd1306_check(run: Run, p: dict) -> bool:
    return any(e.get('addr') == 0x3C and list(e.get('data') or []) == OLED_INIT
               for e in run.of('i2c_transaction')) and _line_with(run, r'oled err=0')


# 4. BMP280 over I2C: register read with a repeated start.
BMP280_SKETCH = """
#include <Wire.h>
void setup() {{
  Serial.begin(115200);
  Wire.begin({sda}, {scl});
  Serial.println("MATRIX READY");
}}
void loop() {{
  Wire.beginTransmission(0x76);
  Wire.write(0xD0);
  uint8_t err = Wire.endTransmission(false);
  int id = -1;
  if (Wire.requestFrom(0x76, 1) == 1) id = Wire.read();
  Serial.printf("bmp280 err=%u id=0x%02X\\n", err, id);
  delay(300);
}}
"""


# 5. ILI9341 over SPI: GPIO CS and D/C as Adafruit's driver does, CASET with
# per-byte transfers, then a bulk pixel write.
ILI9341_SKETCH = """
#include <SPI.h>
static void cmd(uint8_t c) {{ digitalWrite({dc}, LOW); SPI.transfer(c); digitalWrite({dc}, HIGH); }}
void setup() {{
  Serial.begin(115200);
  pinMode({cs}, OUTPUT); pinMode({dc}, OUTPUT);
  digitalWrite({cs}, HIGH);
  SPI.begin({sck}, {miso}, {mosi}, -1);
  Serial.println("MATRIX READY");
}}
void loop() {{
  static uint8_t px[64];
  for (int i = 0; i < 64; i++) px[i] = 0xA5;
  uint8_t ca[] = {{0x00, 0x00, 0x00, 0xEF}};
  SPI.beginTransaction(SPISettings(20000000, MSBFIRST, SPI_MODE0));
  digitalWrite({cs}, LOW);
  cmd(0x2A); for (int i = 0; i < 4; i++) SPI.transfer(ca[i]);
  cmd(0x2C); SPI.writeBytes(px, sizeof px);
  digitalWrite({cs}, HIGH);
  SPI.endTransaction();
  Serial.println("tft frame");
  delay(200);
}}
"""
TFT_STREAM = bytes([0x2A, 0x00, 0x00, 0x00, 0xEF, 0x2C] + [0xA5] * 64)


# 6. WS2812 on RMT: arduino-esp32 3.x rgbLedWrite() drives one pixel over RMT.
WS2812_SKETCH = """
void setup() {{
  Serial.begin(115200);
  Serial.println("MATRIX READY");
}}
int n = 0;
void loop() {{
  if (n++ & 1) rgbLedWrite({neo}, 255, 0, 0); else rgbLedWrite({neo}, 0, 0, 255);
  Serial.println("neo");
  delay(200);
}}
"""


def _ws2812_check(run: Run, p: dict) -> bool:
    want = ({'r': 255, 'g': 0, 'b': 0}, {'r': 0, 'g': 0, 'b': 255})
    return any(e.get('pin') == p['neo'] and (e.get('pixels') or [None])[0] in want
               for e in run.of('ws2812_update'))


# 7. Potentiometer on ADC1: the tab's setAdc(channel, mV) -> analogRead().
ADC_SKETCH = """
void setup() {{
  Serial.begin(115200);
  analogReadResolution(12);
  Serial.println("MATRIX READY");
}}
void loop() {{
  Serial.print("adc="); Serial.println(analogRead({pot}));
  delay(100);
}}
"""


def _adc_check(run: Run, p: dict) -> bool:
    vals = [int(m.group(1)) for line in run.after_ready()
            if (m := re.fullmatch(r'adc=(\d+)', line))]
    return any(1850 <= v <= 2250 for v in vals)


# 8. DHT22: the worker's line model answers Adafruit's DHT library.
DHT_SKETCH = """
#include <DHT.h>
DHT dht({dht}, DHT22);
void setup() {{
  Serial.begin(115200);
  dht.begin();
  Serial.println("MATRIX READY");
}}
void loop() {{
  delay(1000);
  float h = dht.readHumidity();
  float t = dht.readTemperature();
  if (isnan(h) || isnan(t)) Serial.println("dht nan");
  else Serial.printf("dht T=%.1f H=%.1f\\n", t, h);
}}
"""

# Pins per family. The C6 column uses the XIAO's pads (D0-D10 = GPIO0, 1, 2,
# 21, 22, 23, 16, 17, 19, 20, 18; A0-A2 = GPIO0-2 = ADC1 CH0-2); the C3 keeps
# off the USB pair 18/19 and UART0 20/21. ADC channel = the ADC1 channel the
# tab's adcChannelForPin gives the pad (classic GPIO34 = CH6, S3 GPIO2 = CH1).
PINS = {
    'gpio': {'esp32': {'led': 2, 'btn': 4}, 'esp32-s3': {'led': 2, 'btn': 4},
             'esp32-c3': {'led': 5, 'btn': 4}, 'esp32-c6': {'led': 21, 'btn': 1}},
    'servo': {'esp32': {'servo': 13}, 'esp32-s3': {'servo': 13},
              'esp32-c3': {'servo': 6}, 'esp32-c6': {'servo': 21}},
    'i2c': {'esp32': {'sda': 21, 'scl': 22}, 'esp32-s3': {'sda': 8, 'scl': 9},
            'esp32-c3': {'sda': 8, 'scl': 9}, 'esp32-c6': {'sda': 22, 'scl': 23}},
    'spi': {'esp32': {'sck': 18, 'miso': 19, 'mosi': 23, 'cs': 5, 'dc': 2},
            'esp32-s3': {'sck': 12, 'miso': 13, 'mosi': 11, 'cs': 10, 'dc': 9},
            'esp32-c3': {'sck': 4, 'miso': 5, 'mosi': 6, 'cs': 7, 'dc': 10},
            'esp32-c6': {'sck': 19, 'miso': 20, 'mosi': 18, 'cs': 21, 'dc': 2}},
    'neo': {'esp32': {'neo': 18}, 'esp32-s3': {'neo': 18},
            'esp32-c3': {'neo': 8}, 'esp32-c6': {'neo': 2}},
    'adc': {'esp32': {'pot': 34, 'ch': 6}, 'esp32-s3': {'pot': 2, 'ch': 1},
            'esp32-c3': {'pot': 2, 'ch': 2}, 'esp32-c6': {'pot': 1, 'ch': 1}},
    'dht': {'esp32': {'dht': 4}, 'esp32-s3': {'dht': 4},
            'esp32-c3': {'dht': 3}, 'esp32-c6': {'dht': 2}},
}

CASES = [
    Case('gpio_button', 'wokwi-pushbutton', 'esp32-blink-led', 'GPIO + interrupt',
         GPIO_SKETCH, PINS['gpio'], _gpio_check,
         actions=lambda p: [(0.0, {'cmd': 'set_pin', 'pin': p['btn'], 'value': 1}),
                            (0.6, {'cmd': 'set_pin', 'pin': p['btn'], 'value': 0}),
                            (0.9, {'cmd': 'set_pin', 'pin': p['btn'], 'value': 1})]),
    Case('ledc_servo', 'wokwi-servo', 'esp32-servo', 'LEDC PWM',
         LEDC_SKETCH, PINS['servo'], _ledc_check,
         expect={'esp32-s3': S3_LEDC_ROUTING, 'esp32-c3': C3_LEDC_ROUTING, 'esp32-c6': pending_q2('ledc', 'LEDC')}),
    Case('i2c_ssd1306', 'wokwi-ssd1306', 'esp32-oled', 'I2C (write)',
         SSD1306_SKETCH, PINS['i2c'], _ssd1306_check,
         sensors=lambda p: [{'sensor_type': 'ssd1306', 'pin': 200, 'addr': 0x3C}],
         expect={'esp32-c6': pending_q2('i2c', 'I2C')}),
    Case('i2c_bmp280', 'bmp280', 'esp32-bmp280', 'I2C (register read)',
         BMP280_SKETCH, PINS['i2c'], lambda r, p: _line_with(r, r'bmp280 err=0 id=0x58'),
         sensors=lambda p: [{'sensor_type': 'bmp280', 'pin': 276, 'addr': 0x76,
                             'temperature': 24.0, 'pressure': 1013.25}],
         expect={'esp32-c6': pending_q2('i2c', 'I2C')}),
    Case('spi_ili9341', 'wokwi-ili9341', 'esp32s3-ili9341-hello', 'SPI',
         ILI9341_SKETCH, PINS['spi'], lambda r, p: TFT_STREAM in r.spi_stream(),
         expect={'esp32-c3': C3_NO_SPI, 'esp32-c6': pending_q2('spi', 'SPI (GPSPI2)')}),
    Case('rmt_ws2812', 'wokwi-neopixel', 'esp32-neopixel-colours', 'RMT',
         WS2812_SKETCH, PINS['neo'], _ws2812_check,
         expect={'esp32-s3': S3_NO_RMT, 'esp32-c3': C3_NO_RMT, 'esp32-c6': pending_q2('rmt', 'RMT')}),
    Case('adc_pot', 'wokwi-potentiometer', 'esp32-joystick', 'ADC1',
         ADC_SKETCH, PINS['adc'], _adc_check,
         actions=lambda p: [(0.3, {'cmd': 'set_adc', 'channel': p['ch'], 'millivolts': 1650})]),
    Case('dht22_line', 'wokwi-dht22', 'esp32-dht22', 'single-wire line model',
         DHT_SKETCH, PINS['dht'], lambda r, p: _line_with(r, r'dht T=23\.4 H=56\.7'),
         sensors=lambda p: [{'sensor_type': 'dht22', 'pin': p['dht'],
                             'temperature': 23.4, 'humidity': 56.7}],
         run_s=20.0),
]


# ── Environment: libraries, worker, images ───────────────────────────────────

def _skip(reason: str) -> None:
    if STRICT:
        pytest.fail(f'VELXIO_MATRIX_STRICT=1: {reason}')
    pytest.skip(reason)


def _first_file(cands) -> Path | None:
    for c in cands:
        if c and Path(c).is_file():
            return Path(c)
    return None


def find_lib(family: Family) -> Path | None:
    name = f'libqemu-{family.arch}.so'
    env = os.environ.get('VELXIO_LIBQEMU_XTENSA' if family.arch == 'xtensa'
                         else 'VELXIO_LIBQEMU_RISCV32')
    for lib in (env, *(d / name for d in LIB_DIRS)):
        if lib and Path(lib).is_file() and (Path(lib).parent / family.rom).is_file():
            return Path(lib)
    return None


WORKER = _first_file([os.environ.get('VELXIO_ESP32_WORKER'),
                      *(d / 'esp32_worker.py' for d in SERVICE_DIRS)])
CACHE = Path(os.environ.get('VELXIO_MATRIX_CACHE')
             or Path(tempfile.gettempdir()) / 'velxio-matrix-cache')
PREBUILT = Path(os.environ['VELXIO_MATRIX_PREBUILT']) if os.environ.get('VELXIO_MATRIX_PREBUILT') else None


def sketch_for(case: Case, family: Family) -> str:
    return case.sketch.format(**case.pins[family.name])


def image_name(case: Case, family: Family) -> str:
    """`<case>__<family>__<hash>.bin`, the hash over everything that decides
    the image: the sketch text and the FQBN."""
    key = hashlib.sha256(json.dumps({'fqbn': family.fqbn, 'sketch': sketch_for(case, family)},
                                    sort_keys=True).encode()).hexdigest()[:16]
    return f'{case.id}__{family.name}__{key}.bin'


def api_base() -> str | None:
    for base in (os.environ.get('VELXIO_API_BASE'), 'http://127.0.0.1:80', 'http://127.0.0.1:3080'):
        if not base:
            continue
        try:
            urllib.request.urlopen(base.rstrip('/') + '/health', timeout=3)
            return base.rstrip('/')
        except Exception:  # noqa: BLE001
            continue
    return None


class LibraryMissing(Exception):
    pass


def compile_image(case: Case, family: Family, base: str) -> bytes:
    body = json.dumps({'files': [{'name': 'sketch.ino', 'content': sketch_for(case, family)}],
                       'board_fqbn': family.fqbn}).encode()
    req = urllib.request.Request(base + '/api/compile/', body, {'Content-Type': 'application/json'})
    res = json.loads(urllib.request.urlopen(req, timeout=3600).read())
    if not (res.get('success') and res.get('binary_content')):
        text = f"{res.get('error')}\n{(res.get('stderr') or '')[-3000:]}"
        m = re.search(r'fatal error: ([\w./-]+\.h): No such file', text)
        if m:
            raise LibraryMissing(f'{m.group(1)} is not installed on this backend')
        raise AssertionError(f'compile failed for {case.id} on {family.fqbn}:\n{text}')
    return base64.b64decode(res['binary_content'])


def image_for(case: Case, family: Family, compile_missing: bool = True) -> bytes | None:
    name = image_name(case, family)
    for d in (PREBUILT, CACHE):
        if d is not None and (d / name).is_file():
            return (d / name).read_bytes()
    if not compile_missing:
        return None
    base = api_base()
    if base is None:
        _skip(f'no image {name} (VELXIO_MATRIX_PREBUILT / cache) and no backend to compile it')
    try:
        fw = compile_image(case, family, base)
    except LibraryMissing as e:
        _skip(str(e))
    CACHE.mkdir(parents=True, exist_ok=True)
    (CACHE / name).write_bytes(fw)
    return fw


# ── The matrix ───────────────────────────────────────────────────────────────

def _cells():
    caps = _c6_caps()
    for case in CASES:
        for fam in FAMILIES.values():
            reason = case.expect.get(fam.name)
            if isinstance(reason, C6Pending):
                reason = None if reason.key in caps else reason.reason()
            marks = [pytest.mark.xfail(strict=True, reason=reason)] if reason else []
            yield pytest.param(case, fam, id=f'{case.id}-{fam.name}', marks=marks)


@pytest.mark.parametrize('case,family', list(_cells()))
def test_component(case: Case, family: Family) -> None:
    lib = find_lib(family)
    if lib is None or WORKER is None:
        _skip(f'libqemu-{family.arch}.so with {family.rom} beside it, or esp32_worker.py, not found')
    fw = image_for(case, family)
    pins = case.pins[family.name]
    run = Run(family, lib, WORKER, fw, sensors=case.sensors(pins))
    ok = run.drive(case.actions(pins), lambda r: case.check(r, pins), boot_s=45.0, run_s=case.run_s)
    assert run.ready_at is not None, f'{case.id} on {family.name}: never printed {READY!r}' + run.report()
    assert ok, f'{case.id} on {family.name}: the {case.component} did not react' + run.report()


def test_rows_stand_for_real_examples_and_parts() -> None:
    """Each row names the example its sketch mirrors and the part it stands
    for; both must exist, so a renamed example or part shows up here."""
    data = ROOT / 'frontend' / 'src' / 'data'
    meta = ROOT / 'frontend' / 'public' / 'components-metadata.json'
    if not data.is_dir() or not meta.is_file():
        pytest.skip('frontend sources not present (container copy of the test)')
    examples = ''.join(p.read_text(encoding='utf-8') for p in data.glob('examples*.ts'))
    catalogue = meta.read_text(encoding='utf-8')
    for case in CASES:
        assert f"id: '{case.example}'" in examples, (case.id, case.example)
        assert f'"{case.component}"' in catalogue, (case.id, case.component)
        assert set(case.pins) == set(FAMILIES), (case.id, 'a pin row per family')


# ── Prebuild entry point ─────────────────────────────────────────────────────

def _prebuild(families: list[str]) -> int:
    base = api_base()
    if base is None:
        print('no backend reachable (VELXIO_API_BASE)', file=sys.stderr)
        return 2
    CACHE.mkdir(parents=True, exist_ok=True)
    bad = 0
    for case in CASES:
        for fam in FAMILIES.values():
            if families and fam.name not in families:
                continue
            name = image_name(case, fam)
            if image_for(case, fam, compile_missing=False) is not None:
                print(f'have    {name}', flush=True)
                continue
            t = time.monotonic()
            try:
                (CACHE / name).write_bytes(compile_image(case, fam, base))
                print(f'built   {name} ({time.monotonic() - t:.0f} s)', flush=True)
            except (LibraryMissing, AssertionError, urllib.error.URLError) as e:
                bad += 1
                print(f'FAILED  {name}: {str(e)[:400]}', flush=True)
    return 1 if bad else 0


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--prebuild':
        sys.exit(_prebuild(sys.argv[2:]))
    sys.exit(pytest.main([__file__, '-v', '-p', 'no:cacheprovider']))
