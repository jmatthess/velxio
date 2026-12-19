"""
test_esp32c6_bus_events.py: the ESP32-C6's buses reach the tab as the same
worker events as on the other ESP32 chips (C6 component parity, 2026-11).

The worker runs unmodified on the board-buses rig (libqemu replaced at the
ctypes boundary, the guest played by calling the worker's own callbacks, see
fixtures/board_buses_worker/fake_libqemu.py) with machine esp32c6-picsimlab,
and each bus is driven the way the C6 QEMU models report it:

  LEDC   a pad carries LEDC_LS_SIG_OUTn (signal n, 0-5 on the C6, with OEN_SEL
         bit 9 set as IDF writes it), and the 0x5000 duty IRQ names channel n:
         the tab gets `gpio_routing` with the CLASSIC id 71+n (the numbering
         its mirror speaks) and `ledc_duty` {channel n}. Signal 71 is the C6's
         RMT_SIG_OUT0 and is never read as LEDC;
  I2C    I2CEXT0_SDA (46) on a pad puts a target the tab placed by pad on
         controller 0; a BMP280 answers its chip id;
  SPI    FSPICS0 (68) on a pad makes the controller's CS edge reach the tab as
         `spi_event` {bus: 2} (QEMU's id 0 is GP-SPI2), and the MOSI bytes go
         out as `spi_batch`;
  RMT    RMT_SIG_OUT0 (71) + channel on a pad: the WS2812 frame decoded from
         the items is a `ws2812_update` carrying that pad;
  ADC    `set_adc` reaches qemu_picsimlab_set_apin with the channel as sent
         (the tab's adcChannelForPin maps XIAO A0-A2 = GPIO0-2 to ADC1 CH0-2).

The same guest activity on the classic ESP32 (its own signal numbers) gives
the same events, which is what "same event shapes" means here. The rig needs
POSIX pipes (pass_fds), so it runs on Linux / in the container only.
"""
from __future__ import annotations

import sys

import pytest

if sys.platform == 'win32':  # pragma: no cover - the rig passes fds to the child
    pytest.skip('the board-buses worker rig needs POSIX pass_fds', allow_module_level=True)

try:
    from .test_board_buses_repro_worker import (  # noqa: F401  (worker fixture)
        I2C_FINISH,
        I2C_READ,
        I2C_START_RECV,
        I2C_START_SEND,
        I2C_WRITE,
        Worker,
        spi_chip,
    )
except pytest.skip.Exception as _no_rig:  # wasmtime missing: the rig module skips
    pytest.skip(str(_no_rig), allow_module_level=True)

C6 = 'esp32c6-picsimlab'
CLASSIC = 'esp32-picsimlab'

# The C6's FUNC_OUT_SEL word as IDF writes it: OEN_SEL (bit 9) set above the
# 8-bit signal field. Reset value of every pad: SIG_GPIO_OUT_IDX 128.
OEN = 0x200
C6_PLAIN = 0x80
CLASSIC_PLAIN = 0x100

# Per chip: the reset value of a pad and the signal numbers the guest writes
# (IDF v5.5 gpio_sig_map.h), plus the value the tab must see.
CHIPS = {
    CLASSIC: {'plain': CLASSIC_PLAIN, 'oen': 0, 'ledc': lambda ch: 71 + ch,
              'rmt0': 87, 'i2c0_sda': 30, 'spi_cs0': 11},
    C6: {'plain': C6_PLAIN, 'oen': OEN, 'ledc': lambda ch: ch,
         'rmt0': 71, 'i2c0_sda': 46, 'spi_cs0': 68},
}
# The S3 and the C3, for LEDC routing only (their LEDC_LS_SIG_OUTn are 73+n and
# 45+n; the worker masks their out_sel with 0x1FF, plain pad 256 / 128).
S3 = 'esp32s3-picsimlab'
C3 = 'esp32c3-picsimlab'
LEDC_ONLY = {
    S3: {'plain': CLASSIC_PLAIN, 'oen': 0, 'ledc': lambda ch: 73 + ch},
    C3: {'plain': C6_PLAIN, 'oen': 0, 'ledc': lambda ch: 45 + ch},
}
CHIPS.update(LEDC_ONLY)


@pytest.fixture
def chip_worker(tmp_path):
    made: list[Worker] = []

    def make(machine: str, **kw) -> Worker:
        w = Worker(tmp_path, machine=machine, **kw)
        made.append(w)
        w.boot()
        # The pads come out of reset as plain GPIOs, which on the C6 is 128,
        # NOT 0 (0 is LEDC channel 0 there).
        w.guest('matrix', fill=CHIPS[machine]['plain'], out_sel={})
        return w

    yield make
    for w in made:
        w.close()


def _ws_item(bit: int) -> int:
    """One WS2812 bit as an RMT item at 10 MHz: 8+4 ticks for a 1, 4+8 for a 0
    (duration0 [14:0], level0 bit 15, duration1 [30:16], level1 bit 31)."""
    hi, lo = (8, 4) if bit else (4, 8)
    return hi | (1 << 15) | (lo << 16)


def _pixel_items(r: int, g: int, b: int) -> list[int]:
    out = []
    for byte in (g, r, b):  # WS2812 wire order is GRB
        out += [_ws_item((byte >> (7 - i)) & 1) for i in range(8)]
    return out


def _flush(w: Worker, gpio: int = 20) -> None:
    """The rig's flush() on a pad the C6 has (its spare pin 32 is past GPIO30):
    the worker sends its SPI batch out before it announces a pin change."""
    n = len(w.events('gpio_change'))
    level = n % 2
    w.pin(gpio, level)
    assert w.wait_for(lambda: any(e['pin'] == gpio and e['state'] == level
                                  for e in w.events('gpio_change')[n:]))


# ── LEDC ─────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize('machine', [CLASSIC, C6, S3, C3])
def test_ledc_duty_and_routing_reach_the_tab(chip_worker, machine):
    c = CHIPS[machine]
    w = chip_worker(machine)
    w.guest('matrix', out_sel={'21': c['oen'] | c['ledc'](2)})
    w.guest('dir', slot=-1, value=0x5000 | (2 << 8) | 50)
    assert w.wait_for(lambda: w.events('ledc_duty'))
    assert w.events('ledc_duty')[0] == {'type': 'ledc_duty', 'channel': 2, 'duty_pct': 50}
    routes = {e['gpio']: e['signal_id'] for e in w.events('gpio_routing')}
    # The classic id of channel 2 on every chip: the mirror's numbering.
    assert routes == {21: 73}, routes


def test_c6_rmt_signal_is_not_ledc(chip_worker):
    """Signal 71 is RMT_SIG_OUT0 on the C6 (the classic LEDC HS ch0)."""
    w = chip_worker(C6)
    w.guest('matrix', out_sel={'8': OEN | 71, '9': OEN | 0})
    w.guest('dir', slot=-1, value=0x5000 | (0 << 8) | 10)
    assert w.wait_for(lambda: w.events('ledc_duty'))
    routes = {e['gpio']: e['signal_id'] for e in w.events('gpio_routing')}
    assert routes == {9: 71}, routes


@pytest.mark.parametrize('machine,others', [
    (S3, {'4': 71, '5': 72, '6': 81}),        # SPI3_CS0/1, RMT_SIG_OUT0
    (C3, {'4': 71, '5': 72, '6': 73}),        # FSPICS3-5
])
def test_s3_c3_non_ledc_signals_in_the_classic_window_route_nowhere(chip_worker, machine, others):
    w = chip_worker(machine)
    w.guest('matrix', out_sel={**others, '7': CHIPS[machine]['ledc'](0)})
    w.guest('dir', slot=-1, value=0x5000 | 40)
    assert w.wait_for(lambda: w.events('ledc_duty'))
    routes = {e['gpio']: e['signal_id'] for e in w.events('gpio_routing')}
    assert routes == {7: 71}, routes


def test_c6_plain_pads_are_not_ledc_channel_0(chip_worker):
    """With every pad at its C6 reset (128, OEN set or not) a duty change on
    channel 0 routes nowhere: no pad is announced."""
    w = chip_worker(C6)
    w.guest('matrix', out_sel={'3': OEN | C6_PLAIN})
    w.guest('dir', slot=-1, value=0x5000 | 25)
    assert w.wait_for(lambda: w.events('ledc_duty'))
    assert w.events('gpio_routing') == []


# ── RMT / WS2812 ─────────────────────────────────────────────────────────────

@pytest.mark.parametrize('machine', [CLASSIC, C6])
@pytest.mark.parametrize('channel', [0, 1])
def test_ws2812_frame_carries_its_pad(chip_worker, machine, channel):
    c = CHIPS[machine]
    w = chip_worker(machine)
    w.guest('matrix', out_sel={'8': c['oen'] | (c['rmt0'] + channel)})
    w.guest('rmt', channel=channel, items=_pixel_items(255, 16, 1) + [0])
    assert w.wait_for(lambda: w.events('ws2812_update'))
    ev = w.events('ws2812_update')[0]
    assert ev == {'type': 'ws2812_update', 'channel': channel, 'pin': 8,
                  'pixels': [{'r': 255, 'g': 16, 'b': 1}]}, ev


def test_c6_ws2812_on_an_unrouted_channel_has_no_pad(chip_worker):
    w = chip_worker(C6)
    w.guest('matrix', out_sel={'8': OEN | 71})   # channel 0 on GPIO8
    w.guest('rmt', channel=1, items=_pixel_items(1, 2, 3) + [0])
    assert w.wait_for(lambda: w.events('ws2812_update'))
    assert w.events('ws2812_update')[0]['pin'] is None


# ── I2C ──────────────────────────────────────────────────────────────────────

BMP280 = {'sensor_type': 'bmp280', 'pin': 276, 'addr': 0x76, 'owner': 'bmp1'}
BMP280_CHIP_ID = 0x58


def _read_chip_id(w: Worker, bus: int) -> tuple[int, int]:
    ret = w.i2c(bus, 0x76, [I2C_START_SEND, I2C_WRITE | (0xD0 << 8), I2C_FINISH,
                            I2C_START_RECV, I2C_READ, I2C_FINISH])
    return ret[3], ret[4]


@pytest.mark.parametrize('machine', [CLASSIC, C6])
def test_i2c_target_placed_by_pad_answers_on_controller_0(chip_worker, machine):
    c = CHIPS[machine]
    w = chip_worker(machine, sensors=[BMP280],
                    bus_map={'spi': [], 'i2c': [{'owner': 'bmp1', 'bus_id': None,
                                                 'sda': 22, 'scl': 23, 'addresses': [0x76]}]})
    w.guest('matrix', out_sel={'22': c['oen'] | c['i2c0_sda']})
    assert _read_chip_id(w, 0) == (0, BMP280_CHIP_ID)


def test_c6_i2c_pad_without_the_controller_hears_nothing(chip_worker):
    """The C3's I2CEXT0_SDA (54) on a C6 pad is not the C6's controller."""
    w = chip_worker(C6, sensors=[BMP280],
                    bus_map={'spi': [], 'i2c': [{'owner': 'bmp1', 'bus_id': None,
                                                 'sda': 22, 'scl': 23, 'addresses': [0x76]}]})
    w.guest('matrix', out_sel={'22': OEN | 54})
    assert w.i2c(0, 0x76, [I2C_START_SEND, I2C_FINISH])[0] != 0


def test_c6_i2c_without_a_target_reports_i2c_event(chip_worker):
    w = chip_worker(C6)
    assert w.i2c(0, 0x3C, [I2C_START_SEND])[0] != 0   # NACK: nobody there
    assert w.wait_for(lambda: w.events('i2c_event'))
    ev = w.events('i2c_event')[0]
    assert (ev['bus'], ev['addr'], ev['event']) == (0, 0x3C, I2C_START_SEND)


# ── SPI ──────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize('machine', [CLASSIC, C6])
def test_spi_cs_edge_and_bytes_reach_the_tab(chip_worker, machine):
    c = CHIPS[machine]
    w = chip_worker(machine)
    w.guest('matrix', out_sel={'16': c['oen'] | c['spi_cs0']})
    w.cs(0, 0)
    w.spi([0x2A, 0x00, 0x00, 0x00, 0xEF])
    w.batch([0x11] * 32)
    w.cs(0, 1)
    assert w.wait_for(lambda: len(w.events('spi_event')) >= 2)
    evs = w.events('spi_event')
    assert [e['bus'] for e in evs] == [2, 2]
    assert [(e['event'] >> 8) & 1 for e in evs] == [0, 1]
    assert w.wait_for(lambda: len(w.spi_stream()) >= 37)
    assert w.spi_stream() == bytes([0x2A, 0, 0, 0, 0xEF] + [0x11] * 32)


def test_c6_spi_cs_on_no_pad_is_not_relayed(chip_worker):
    """The controller toggles CS0 around every transaction; with no pad routed
    to FSPICS0 (a sketch selecting the TFT with digitalWrite) the tab is not
    told, the same rule as on the classic ESP32."""
    w = chip_worker(C6)
    w.cs(0, 0)
    w.spi([0x01])
    w.cs(0, 1)
    _flush(w)
    assert w.events('spi_event') == []
    assert w.spi_stream() == b'\x01'


def test_c6_spi_cs1_is_signal_101_not_69(chip_worker):
    """FSPICS1-5 are 101-105 on the C6, not contiguous with FSPICS0."""
    w = chip_worker(C6)
    w.guest('matrix', out_sel={'5': OEN | 69})
    w.cs(1, 0)
    _flush(w)
    assert w.events('spi_event') == []
    w.guest('matrix', out_sel={'5': OEN | 101})
    w.cs(1, 1)
    assert w.wait_for(lambda: w.events('spi_event'))


@pytest.mark.parametrize('index,signal', [(4, 104), (5, 105)])
@pytest.mark.parametrize('machine', [C3, C6])
def test_c3_c6_cs4_cs5_decode_to_their_own_index(chip_worker, index, signal, machine):
    """The C6 GPSPI2 reports CS0-CS5; CS4/CS5 need more than the classic two
    bits ((event >> 9) & 3 read CS4 as CS0 and CS5 as CS1)."""
    w = chip_worker(machine)
    signal = 68 + index if machine == C3 else signal
    w.guest('matrix', out_sel={'7': CHIPS[machine]['oen'] | signal})
    w.cs(index, 0)
    w.cs(index, 1)
    assert w.wait_for(lambda: len(w.events('spi_event')) >= 2)
    evs = w.events('spi_event')
    assert [(e['cs'], e['level']) for e in evs] == [(index, 0), (index, 1)]
    assert all(e['bus'] == 2 and (e['event'] >> 9) == index for e in evs)


def test_c6_cs4_edge_is_not_cs0(chip_worker):
    """Only CS0 is routed (FSPICS0 on a pad). A CS4 edge must not read as CS0:
    with the two-bit decode it did, and the tab saw its CS0 device selected."""
    w = chip_worker(C6)
    w.guest('matrix', out_sel={'16': OEN | 68})
    w.cs(4, 0)
    w.cs(4, 1)
    _flush(w)
    assert w.events('spi_event') == []
    w.cs(0, 0)
    assert w.wait_for(lambda: w.events('spi_event'))
    assert [(e['cs'], e['level']) for e in w.events('spi_event')] == [(0, 0)]


@pytest.mark.parametrize('machine', [C3, C6])
def test_hardware_cs_reaches_legacy_custom_chip_watches(chip_worker, machine):
    w = chip_worker(machine, sensors=[spi_chip(100, 5, 0xA0, 'hw-probe')])
    w.guest('matrix', out_sel={'5': CHIPS[machine]['oen'] | 68})
    w.cs(0, 1)  # The controller establishes its idle level before the frame.
    w.cs(0, 0)
    assert w.spi([0x11, 0x22]) == [0xA0, 0xA1]
    w.cs(0, 1)
    assert w.wait_for(lambda: 'probe a0 rx=11 22' in w.chip_log())


def test_c6_unrouted_cs1_to_cs5_toggles_are_silent(chip_worker):
    """Arduino's SPIClass toggles every CS line around each transaction even
    when none is routed: no event reaches the tab for those, the bytes do."""
    w = chip_worker(C6)
    w.guest('matrix', out_sel={'16': OEN | 68})
    for cs in range(1, 6):
        w.cs(cs, 0)
    w.spi([0xAB])
    for cs in range(1, 6):
        w.cs(cs, 1)
    _flush(w)
    assert w.events('spi_event') == []
    assert w.spi_stream() == bytes([0xAB])


@pytest.mark.parametrize('cs', [0, 1, 2])
def test_classic_cs_decode_unchanged(chip_worker, cs):
    """The classic machine keeps (event >> 9) & 3: HSPI CS0-2 = 11, 61, 62."""
    w = chip_worker(CLASSIC)
    w.guest('matrix', out_sel={'15': (11, 61, 62)[cs]})
    w.cs(cs, 0)
    assert w.wait_for(lambda: w.events('spi_event'))
    e = w.events('spi_event')[0]
    # The classic event keeps its exact shape: no decoded fields added.
    assert e == {'type': 'spi_event', 'bus': 2, 'event': ((cs << 1) << 8) | 0x01}


# ── ADC ──────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize('channel', [0, 2, 6])
def test_c6_set_adc_reaches_the_adc1_channel(chip_worker, channel):
    w = chip_worker(C6)
    w.send({'cmd': 'set_adc', 'channel': channel, 'millivolts': 1650})
    raw = int(1650 * 4095 / 3300)
    assert w.guest('wait', call=['set_apin', channel, raw])['ok']
