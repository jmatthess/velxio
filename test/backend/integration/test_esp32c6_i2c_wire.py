"""Real Wire transfers across FIFO boundaries, alongside C6 pad timing tests.

Uses the component matrix's compiler/cache and production worker. No physical
device or wiring changes: the OLED sink and BMP280 are worker-hosted models.
"""
import importlib.util
import re
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.integration

_path = Path(__file__).with_name('test_esp32_component_matrix.py')
_spec = importlib.util.spec_from_file_location('_i2c_wire_matrix', _path)
matrix = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = matrix
_spec.loader.exec_module(matrix)

SKETCH = r'''
#include <Arduino.h>
#include <Wire.h>

bool readBlock(uint8_t reg, uint8_t *dst, size_t n) {{
  Wire.beginTransmission(0x76);
  Wire.write(reg);
  if (Wire.endTransmission(false) || Wire.requestFrom(0x76, (uint8_t)n) != n) return false;
  for (size_t i = 0; i < n; i++) dst[i] = Wire.read();
  return true;
}}

void setup() {{
  Serial.begin(115200);
  delay(1000);
  Serial.println("MATRIX READY");
  for (uint32_t hz : {{{rates}}}) {{
    Wire.begin({sda}, {scl}, hz);
    Wire.beginTransmission(0x3D);
    bool ok = Wire.endTransmission() == 2;  // absent device must still NACK
    uint8_t payload[96];
    for (size_t i = 0; i < sizeof payload; i++) payload[i] = i ? (uint8_t)i : 0x40;
    Wire.beginTransmission(0x3C);
    ok &= Wire.write(payload, sizeof payload) == sizeof payload;
    ok &= Wire.endTransmission() == 0;

    Wire.beginTransmission(0x76);
    Wire.write(0xF4); Wire.write(0x27);
    ok &= Wire.endTransmission() == 0;
    uint8_t control = 0;
    ok &= readBlock(0xF4, &control, 1) && control == 0x27;
    uint8_t burst[64] = {{}}, chunks[64] = {{}};
    ok &= readBlock(0x88, burst, sizeof burst);
    for (int i = 0; i < 4; i++) ok &= readBlock(0x88 + 16 * i, chunks + 16 * i, 16);
    ok &= memcmp(burst, chunks, sizeof burst) == 0;
    Serial.printf("I2C FIFO %lu %s\n", (unsigned long)hz, ok ? "PASS" : "FAIL");
    Wire.end();
  }}
}}
void loop() {{ delay(1000); }}
'''


@pytest.mark.parametrize('family_name', ['esp32-c3', 'esp32-c6'])
def test_fifo_bursts_and_repeated_start(family_name):
    family = matrix.FAMILIES[family_name]
    lib = matrix.find_lib(family)
    if lib is None or matrix.WORKER is None:
        matrix._skip('libqemu with chip ROM and production worker required')
    rates = (100000, 400000, 1000000) if family_name == 'esp32-c6' else (100000, 400000)
    pins = {family_name: {**matrix.PINS['i2c'][family_name],
                          'rates': ', '.join(f'{hz}u' for hz in rates)}}
    case = matrix.Case('i2c_fifo_bursts', None, None, 'I2C', SKETCH,
                       pins, lambda run, pins: False)
    firmware = matrix.image_for(case, family)
    sensors = [{'sensor_type': 'ssd1306', 'pin': 200, 'addr': 0x3C},
               {'sensor_type': 'bmp280', 'pin': 276, 'addr': 0x76}]
    run = matrix.Run(family, lib, matrix.WORKER, firmware, sensors=sensors)
    payload = [0x40, *range(1, 96)]

    def passed(r):
        return (all(matrix._line_with(r, f'I2C FIFO {hz} PASS') for hz in rates)
                and sum(e.get('addr') == 0x3C and e.get('data') == payload
                        for e in r.of('i2c_transaction')) >= len(rates))

    assert run.drive([], passed, boot_s=45, run_s=15), run.report()


@pytest.mark.parametrize('address,payload,expected', [
    (0x76, 0xD0, 'SSP status=0 bytes=1 id=58'),
    (0x3C, -1, 'SP status=2 bytes=0 id=FFFFFFFF'),
    (0x3C, 0x00, 'SP status=4 bytes=0 id=FFFFFFFF'),
], ids=['repeated-start', 'address-probe-nack', 'write-nack'])
def test_i2c_start_stop_edges(address, payload, expected):
    family = matrix.FAMILIES['esp32-c6']
    lib = matrix.find_lib(family)
    if lib is None or matrix.WORKER is None or matrix.c6_revision(lib) < 9:
        matrix._skip('C6 I2C wire sequencer, ROM and worker required')
    source = r'''
#include <Arduino.h>
#include <Wire.h>

volatile unsigned count = 0;
volatile char edges[8];

void IRAM_ATTR onSda() {
  if (digitalRead(21) && count < sizeof edges) {
    edges[count++] = digitalRead(1) ? 'P' : 'S';
  }
}

void setup() {
  Serial.begin(115200);
  Wire.begin(0, 2, 10000);
  pinMode(1, INPUT);
  pinMode(21, INPUT);
  delay(20);
  attachInterrupt(1, onSda, CHANGE);
  Serial.println("MATRIX READY");
  Wire.beginTransmission(TEST_ADDRESS);
  if (TEST_PAYLOAD >= 0) Wire.write(static_cast<uint8_t>(TEST_PAYLOAD));
  // Wire defers the no-STOP write until requestFrom. Use a standalone
  // transaction for the absent address to capture its NACK and STOP.
  int status = Wire.endTransmission(TEST_ADDRESS != 0x76);
  int bytes = status == 0 ? Wire.requestFrom(TEST_ADDRESS, 1) : 0;
  delay(5);
  detachInterrupt(1);
  char trace[9] = {};
  for (unsigned i = 0; i < count; ++i) trace[i] = edges[i];
  Serial.printf("I2C TRACE %s status=%d bytes=%d id=%02X\n",
                trace, status, bytes, static_cast<unsigned>(Wire.read()));
}
void loop() { delay(1000); }
'''
    source = source.replace('TEST_ADDRESS', hex(address)).replace('TEST_PAYLOAD', str(payload))
    case = matrix.Case('i2c_start_stop_edges', None, None, 'I2C',
                       source.replace('{', '{{').replace('}', '}}'),
                       {'esp32-c6': {}}, lambda run, pins: False)
    run = matrix.Run(family, lib, matrix.WORKER, matrix.image_for(case, family),
                     sensors=[{'sensor_type': 'bmp280', 'pin': 276, 'addr': 0x76}],
                     board_nets=[[0, 1], [2, 21]])
    assert run.drive([], lambda r: any(line.startswith('I2C TRACE ') for line in r.after_ready()),
                     boot_s=45, run_s=5), run.report()
    assert f'I2C TRACE {expected}' in run.after_ready(), run.report()


def test_fractional_i2c_clock_does_not_accumulate_rounding_error():
    family = matrix.FAMILIES['esp32-c6']
    lib = matrix.find_lib(family)
    if lib is None or matrix.WORKER is None or matrix.c6_revision(lib) < 9:
        matrix._skip('C6 I2C wire sequencer, ROM and worker required')
    source = Path(__file__).with_name('fixtures').joinpath('i2c_fractional_clock_probe.ino')
    case = matrix.Case('i2c_fractional_clock', None, None, 'I2C',
                       source.read_text(encoding='utf-8').replace('{', '{{').replace('}', '}}'),
                       {'esp32-c6': {}}, lambda run, pins: False)
    run = matrix.Run(family, lib, matrix.WORKER, matrix.image_for(case, family),
                     board_nets=[[2, 21]])
    pattern = r'I2C FRACTIONAL nack=1 highs=(\d+) total=(\d+)'
    assert run.drive([], lambda r: matrix._line_with(r, pattern),
                     boot_s=45, run_s=5), run.report()
    capture = next(m for line in run.after_ready() if (m := re.fullmatch(pattern, line)))
    highs, total = map(int, capture.groups())
    assert highs == 9, run.report()
    assert abs(total / highs - 400 * 80 / 17.5) <= 1, run.report()


def test_received_ack_latches_at_write_response():
    family = matrix.FAMILIES['esp32-c6']
    lib = matrix.find_lib(family)
    if lib is None or matrix.WORKER is None or matrix.c6_revision(lib) < 10:
        matrix._skip('C6 received-ACK model, ROM and worker required')
    source = Path(__file__).with_name('fixtures') / 'i2c_received_ack_probe.ino'
    case = matrix.Case('i2c_received_ack', None, None, 'I2C',
                       source.read_text(encoding='utf-8').replace('{', '{{').replace('}', '}}'),
                       {'esp32-c6': {}}, lambda run, pins: False)
    run = matrix.Run(family, lib, matrix.WORKER, matrix.image_for(case, family),
                     sensors=[{'sensor_type': 'ssd1306', 'pin': 200, 'addr': 0x3C}])
    assert run.drive([], lambda r: sum(line.startswith('I2C ACK ') for line in r.after_ready()) >= 3,
                     boot_s=45, run_s=5), run.report()
    assert [line for line in run.after_ready() if line.startswith('I2C ACK ')] == [
        'I2C ACK 3C data=0 complete=1 nack=0 response=1',
        'I2C ACK 3D data=0 complete=0 nack=1 response=0',
        'I2C ACK 3C data=1 complete=1 nack=0 response=1',
    ], run.report()
