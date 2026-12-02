"""
test_board_nets_worker.py: same-board nets in the ESP32 worker (c6-loopback
contract items 1-3), on the board-buses rig (libqemu replaced at the ctypes
boundary, fixtures/board_buses_worker/fake_libqemu.py).

  1. `board_nets` in the start config, the bus map's `board_nets` half and
     `set_board_nets`: the guest's pin-out callback for one pad of a net puts
     the level on the other pads (qemu_picsimlab_set_pin, slot = gpio + 1)
     before the callback returns, so in guest time.
  2. A byte UART1 transmits on the pad its TX is routed to (FUNC_OUT_SEL =
     U1TXD) reaches qemu_picsimlab_uart_receive(1) when that pad is netted to
     the pad UART1's RX reads (FUNC_IN_SEL[U1RXD] = pad | SIG_IN_SEL), with the
     chip's own IN_SEL layout (C6 [5:0] + bit 7, C3 [4:0] + bit 6).
  3. The LEDC waveform pad mask goes to qemu_picsimlab_set_ledc_waveform_pads
     when the library has it; an edge on a masked pad that the matrix routes
     to LEDC is relayed but not sent to the tab.

Without nets nothing changes: no set_pin, no uart_receive, every edge reported.
POSIX only (the rig passes fds to the child).
"""
from __future__ import annotations

import os
import sys

import pytest

if sys.platform == 'win32':  # pragma: no cover
    pytest.skip('the board-buses worker rig needs POSIX pass_fds', allow_module_level=True)

try:
    from .test_board_buses_repro_worker import Worker
except pytest.skip.Exception as _no_rig:
    pytest.skip(str(_no_rig), allow_module_level=True)

C6 = 'esp32c6-picsimlab'
C3 = 'esp32c3-picsimlab'
CLASSIC = 'esp32-picsimlab'
PLAIN = {C6: 0x80, C3: 0x80, CLASSIC: 0x100}
# U1TXD / U1RXD signal ids and the IN_SEL "through the matrix" bit + pad field.
U1 = {C6: (9, 9, 0x80), C3: (9, 9, 0x40), CLASSIC: (17, 17, 0x80)}


@pytest.fixture
def make(tmp_path, monkeypatch):
    made: list[Worker] = []

    def _make(machine: str = C6, ledc_wave: bool = False, **kw) -> Worker:
        if ledc_wave:
            monkeypatch.setenv('BB_FAKE_LEDC_WAVE', '1')
        else:
            monkeypatch.delenv('BB_FAKE_LEDC_WAVE', raising=False)
        w = Worker(tmp_path, machine=machine, **kw)
        made.append(w)
        w.boot()
        w.guest('matrix', fill=PLAIN[machine], out_sel={})
        return w

    yield _make
    for w in made:
        w.close()


def calls(w: Worker, name: str) -> list[list]:
    return [c[1:] for c in w.guest('calls')['calls'] if c[0] == name]


def drive(w: Worker, gpio: int, level: int, output: bool = True) -> None:
    """The guest makes `gpio` an output (once) and writes `level`."""
    if output:
        w.guest('dir', slot=gpio + 1, value=1)
    w.guest('pin', slot=gpio + 1, value=level)


# ── 1. GPIO over a net ───────────────────────────────────────────────────────

def test_start_config_net_relays_inside_the_pin_callback(make):
    w = make(C6, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    drive(w, 0, 1)
    # The `pin` op returns after the callback did; the write is already there.
    assert [1 + 1, 1] in calls(w, 'set_pin')
    w.guest('pin', slot=1, value=0)
    assert calls(w, 'set_pin')[-1] == [2, 0]


def test_set_board_nets_command_and_clearing(make):
    w = make(C6)
    drive(w, 2, 1)
    assert calls(w, 'set_pin') == []          # no nets: nothing relayed
    w.send({'cmd': 'set_board_nets', 'nets': [[2, 3]]})
    assert w.guest('wait', call=['set_pin', 4, 1])['ok']   # settled at once
    w.guest('pin', slot=3, value=0)
    assert calls(w, 'set_pin')[-1] == [4, 0]
    w.send({'cmd': 'set_board_nets', 'nets': []})
    w.sync()
    before = [c for c in calls(w, 'set_pin') if c[0] == 4]
    w.guest('pin', slot=3, value=1)
    assert [c for c in calls(w, 'set_pin') if c[0] == 4] == before


def test_bus_map_half(make):
    w = make(CLASSIC)
    w.send({'cmd': 'bus_map', 'board_nets': [[4, 5]]})
    w.sync()
    drive(w, 4, 1)
    assert [6, 1] in calls(w, 'set_pin')


def test_netted_input_still_reported_and_output_edges_reach_the_tab(make):
    w = make(C6, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    drive(w, 0, 1)
    assert w.wait_for(lambda: any(e['pin'] == 0 and e['state'] == 1
                                  for e in w.events('gpio_change')))


# ── 2. UART over a net ───────────────────────────────────────────────────────

@pytest.mark.parametrize('machine', [C6, C3, CLASSIC])
def test_uart1_tx_pad_netted_to_its_rx_pad_feeds_uart1(make, machine):
    tx_sig, rx_sig, via_matrix = U1[machine]
    w = make(machine, bus_map={'spi': [], 'board_nets': [[16, 17]]})
    w.guest('matrix', out_sel={'16': tx_sig})
    w.guest('in_sel', in_sel={str(rx_sig): via_matrix | 17})
    for b in b'OK':
        w.guest('uart', uart=1, byte=b)
    assert calls(w, 'uart_receive') == [[1, [ord('O')]], [1, [ord('K')]]]


def test_uart_without_a_net_or_matrix_route_feeds_nothing(make):
    w = make(C6)
    w.guest('matrix', out_sel={'16': 9})
    w.guest('in_sel', in_sel={'9': 0x80 | 17})
    w.guest('uart', uart=1, byte=0x41)
    assert calls(w, 'uart_receive') == []
    # Netted, but RX taken from its IO_MUX pad (SIG_IN_SEL clear): not resolvable.
    w.send({'cmd': 'set_board_nets', 'nets': [[16, 17]]})
    w.sync()
    w.guest('in_sel', in_sel={'9': 17})
    w.guest('uart', uart=1, byte=0x41)
    assert calls(w, 'uart_receive') == []


def test_c3_in_sel_layout_is_five_bits(make):
    """On the C3 bit 5 is IN_INV and bit 6 SIG_IN_SEL; the C6 word 0x80|17
    means nothing there."""
    w = make(C3, bus_map={'spi': [], 'board_nets': [[6, 7]]})
    w.guest('matrix', out_sel={'6': 9})
    w.guest('in_sel', in_sel={'9': 0x80 | 7})
    w.guest('uart', uart=1, byte=0x41)
    assert calls(w, 'uart_receive') == []
    w.guest('in_sel', in_sel={'9': 0x40 | 7})
    w.guest('uart', uart=1, byte=0x42)
    assert calls(w, 'uart_receive') == [[1, [0x42]]]


def test_usj_bytes_never_go_over_a_net(make):
    w = make(C6, bus_map={'spi': [], 'board_nets': [[16, 17]]})
    w.guest('matrix', out_sel={'16': 6})
    w.guest('in_sel', in_sel={'6': 0x80 | 17})
    w.guest('uart', uart=0x10, byte=0x41)
    assert calls(w, 'uart_receive') == []
    w.guest('uart', uart=0, byte=0x41)
    assert calls(w, 'uart_receive') == [[0, [0x41]]]


# ── 3. LEDC waveform pads ────────────────────────────────────────────────────

def test_mask_is_the_netted_pads_when_the_library_has_it(make):
    w = make(C6, ledc_wave=True, bus_map={'spi': [], 'board_nets': [[2, 3], [16, 17]]})
    assert calls(w, 'ledc_wave_pads')[-1] == [(1 << 2) | (1 << 3) | (1 << 16) | (1 << 17)]
    w.send({'cmd': 'set_board_nets', 'nets': []})
    assert w.guest('wait', call=['ledc_wave_pads', 0])['ok']


def test_ledc_edges_on_a_masked_pad_are_relayed_not_reported(make):
    w = make(C6, ledc_wave=True, bus_map={'spi': [], 'board_nets': [[2, 3]]})
    w.guest('matrix', out_sel={'2': 0x200 | 0})       # LEDC channel 0 on GPIO2
    w.guest('dir', slot=3, value=1)
    for level in (1, 0, 1, 0):
        w.guest('pin', slot=3, value=level)
    assert [c for c in calls(w, 'set_pin') if c[0] == 4] == [[4, 1], [4, 0], [4, 1], [4, 0]]
    w.guest('matrix', out_sel={'2': 0x80})            # back to a plain GPIO
    w.guest('pin', slot=3, value=1)
    assert w.wait_for(lambda: any(e['pin'] == 2 for e in w.events('gpio_change')))
    assert [e['state'] for e in w.events('gpio_change') if e['pin'] == 2] == [1]


def test_no_mask_call_without_the_export(make):
    w = make(C6, bus_map={'spi': [], 'board_nets': [[2, 3]]})
    assert calls(w, 'ledc_wave_pads') == []


# ── The host never drives a netted pad ───────────────────────────────────────

def test_host_set_pin_on_a_netted_pad_is_ignored(make):
    """A same-board net is the worker's: a host level for one of its pads (a
    circuit solve echoing the net, late and out of guest time) must not
    overwrite what the net's driver put there. Other pads are untouched."""
    w = make(C6, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    drive(w, 0, 1)
    assert calls(w, 'set_pin')[-1] == [2, 1]
    w.send({'cmd': 'set_pin', 'pin': 1, 'value': 0})   # the stale echo
    w.send({'cmd': 'set_pin', 'pin': 5, 'value': 1})   # a button elsewhere
    w.sync()
    pins = calls(w, 'set_pin')
    assert [2, 0] not in pins
    assert [6, 1] in pins


# ── SPI MOSI jumpered to MISO ────────────────────────────────────────────────

@pytest.mark.parametrize('machine,d_sig,q_sig,via', [(C6, 65, 64, 0x80), (CLASSIC, 10, 9, 0x80)])
def test_spi_reads_back_its_mosi_over_a_jumper(make, machine, d_sig, q_sig, via):
    """The bus model bypasses the pads, so a MOSI->MISO jumper read 0xFF. The
    worker answers MISO = MOSI when the pad the controller's D signal leaves on
    is netted to the pad its Q signal reads (QEMU id 0 = unit 2)."""
    w = make(machine, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    assert w.spi([0x5A, 0xA5]) == [0xFF, 0xFF]         # nothing routed yet
    w.guest('matrix', out_sel={'0': (0x200 if machine == C6 else 0) | d_sig})
    w.guest('in_sel', in_sel={str(q_sig): via | 1})
    assert w.spi([0x5A, 0xA5, 0x00, 0xFF]) == [0x5A, 0xA5, 0x00, 0xFF]


def test_spi_without_the_jumper_is_unchanged(make):
    w = make(C6, bus_map={'spi': [], 'board_nets': [[2, 3]]})
    w.guest('matrix', out_sel={'0': 0x200 | 65})
    w.guest('in_sel', in_sel={'64': 0x80 | 1})
    assert w.spi([0x5A]) == [0xFF]



# ── Pulls and ADC on a net ───────────────────────────────────────────────────

def test_undriven_net_takes_the_pulls_at_the_next_read(make):
    """pinMode(B, INPUT_PULLDOWN) changes no direction, only IO_MUX: the net is
    settled when the guest samples its inputs (GPIO_IN read sync)."""
    w = make(C6, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    w.guest('iomux', iomux={'1': 1 << 8})            # B pull-up, A floating
    w.guest('sync')
    assert {(c[0], c[1]) for c in calls(w, 'set_pin')} >= {(1, 1), (2, 1)}
    w.guest('iomux', iomux={'1': 1 << 7, '0': 1 << 8})   # B pull-down, A pull-up
    w.guest('sync')
    assert calls(w, 'set_pin')[-2:] in ([[1, 0], [2, 0]], [[2, 0], [1, 0]])


def test_adc_pad_on_a_net_reads_the_driven_level(make):
    """D0 driven into D1 = ADC1 CH1 on the C6: full scale when HIGH, 0 when LOW."""
    w = make(C6, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    drive(w, 0, 1)
    assert [1, 4095] in calls(w, 'set_apin')
    w.guest('pin', slot=1, value=0)
    assert calls(w, 'set_apin')[-1] == [1, 0]


def test_pull_changes_settle_an_adc_net_without_a_digital_read(make, monkeypatch):
    """ADC reads do not issue GPIO_IN syncs: IO_MUX writes must settle the
    released jumper before analogRead samples the pad inside QEMU."""
    monkeypatch.setenv('BB_FAKE_INTERNAL_NETS', '1')
    w = make(C6, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    drive(w, 0, 1)
    w.guest('dir', slot=1, value=0)
    for word, expected in ((1 << 8, 1), (1 << 7, 0), (1 << 8, 1), (0, 0)):
        w.guest('iomux', iomux={'1': word})
        # IO_MUX's existing psync callback, not a GPIO_IN read.
        w.guest('dir', slot=-1, value=0x4000 | 1)
        last = dict(calls(w, 'set_pin'))
        assert last.get(1) == expected and last.get(2) == expected
    assert calls(w, 'set_apin') == []  # QEMU samples the netted ADC pad itself


def test_releasing_output_settles_adc_net_without_a_digital_read(make):
    """The pull is set while a driver holds the line high; releasing that
    output must expose the pull-down before an ADC conversion."""
    w = make(C6, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    drive(w, 0, 1)
    w.guest('iomux', iomux={'1': 1 << 7})
    w.guest('dir', slot=-1, value=0x4000 | 1)
    assert dict(calls(w, 'set_pin'))[2] == 1
    w.guest('dir', slot=1, value=0)
    assert dict(calls(w, 'set_pin')) == {1: 0, 2: 0}
    assert calls(w, 'set_apin')[-1] == [1, 0]



# ── UART0 on its IO_MUX pads, open drain from GPIO_PINn ──────────────────────

def test_uart0_on_its_iomux_pads_feeds_its_rx_over_the_jumper(make):
    """XIAO C6 D6/D7 = GPIO16/17 are UART0's IO_MUX pads (MCU_SEL 0): out_sel
    shows a plain GPIO and U0RXD's IN_SEL has SIG_IN_SEL clear, yet the bytes
    UART0 sends on D6 must reach its RX on D7."""
    w = make(C6, bus_map={'spi': [], 'board_nets': [[16, 17]]})
    w.guest('in_sel', in_sel={'6': 0x3C})            # U0RXD from IO_MUX
    w.guest('iomux', iomux={'16': 0 << 12, '17': 0 << 12})
    w.guest('uart', uart=0, byte=0x55)
    assert calls(w, 'uart_receive') == [[0, [0x55]]]
    # The pads given to GPIO (MCU_SEL 1): no UART there any more.
    w.guest('iomux', iomux={'16': 1 << 12, '17': 1 << 12})
    w.guest('uart', uart=0, byte=0x56)
    assert calls(w, 'uart_receive') == [[0, [0x55]]]


def test_uart1_on_a_pad_left_at_u0rxd_still_receives(make):
    """hw loopback uart1_loopback: Serial1 takes RX from GPIO17 through the
    matrix while the pad keeps its reset MCU_SEL (U0RXD). The pad feeds both
    UART0 (IO_MUX) and UART1 (matrix); UART1 must get the bytes."""
    tx_sig, rx_sig, via_matrix = U1[C6]
    w = make(C6, bus_map={'spi': [], 'board_nets': [[16, 17]]})
    w.guest('matrix', out_sel={'16': tx_sig})
    w.guest('in_sel', in_sel={'6': 0x3C, str(rx_sig): via_matrix | 17})
    w.guest('iomux', iomux={'16': 1 << 12, '17': 0 << 12})
    w.guest('uart', uart=1, byte=0x41)
    got = calls(w, 'uart_receive')
    assert [1, [0x41]] in got and len(got) == len({c[0] for c in got})


def test_open_drain_jumper_is_a_wired_and(make, monkeypatch):
    """With a revision-4 C6 library GPIO_PINn.PAD_DRIVER says open drain: an
    open-drain 1 on A releases the line, so B's 0 wins on both pads."""
    monkeypatch.setenv('BB_FAKE_C6_REV', '4')
    w = make(C6, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    w.guest('pinregs', pinregs={'0': 1 << 2, '1': 1 << 2})
    w.guest('iomux', iomux={'0': 1 << 8, '1': 1 << 8})   # pull-ups
    w.guest('dir', slot=1, value=1)
    w.guest('dir', slot=2, value=1)
    w.guest('pin', slot=1, value=1)                      # A releases
    w.guest('pin', slot=2, value=0)                      # B pulls low
    last = {}
    for slot, level in calls(w, 'set_pin'):
        last[slot] = level
    assert last.get(1) == 0 and last.get(2) == 0
    w.guest('pin', slot=2, value=1)                      # both released: pull-ups
    last = {}
    for slot, level in calls(w, 'set_pin'):
        last[slot] = level
    assert last.get(1) == 1 and last.get(2) == 1


def test_older_library_keeps_push_pull(make):
    """No revision 4: get_internals(9) is never asked and the relay is as before."""
    w = make(C6, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    w.guest('pinregs', pinregs={'0': 1 << 2})
    drive(w, 0, 1)
    assert [2, 1] in calls(w, 'set_pin')



# ── Same-board nets inside QEMU (velxio_cap_c6 6) ────────────────────────────

def test_internal_nets_replace_the_waveform_mask(make, monkeypatch):
    """With the library's internal-net API every net goes to QEMU as pairs,
    the LEDC waveform mask stays 0 (no per-edge host callbacks), and the GPIO
    latch relay goes on as before (plain levels are not carried by QEMU)."""
    monkeypatch.setenv('BB_FAKE_INTERNAL_NETS', '1')
    w = make(C6, ledc_wave=True, bus_map={'spi': [], 'board_nets': [[2, 21], [16, 17, 18]]})
    assert calls(w, 'clear_internal_nets') == [[]]
    assert calls(w, 'internal_net') == [[2, 21], [16, 17], [16, 18]]
    assert calls(w, 'ledc_wave_pads') == []
    drive(w, 2, 1)
    assert [22, 1] in calls(w, 'set_pin')               # GPIO21 = slot 22


def test_internal_nets_follow_set_board_nets(make, monkeypatch):
    monkeypatch.setenv('BB_FAKE_INTERNAL_NETS', '1')
    w = make(C6, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    w.send({'cmd': 'set_board_nets', 'nets': [[4, 5]]})
    assert w.guest('wait', call=['internal_net', 4, 5])['ok']
    assert calls(w, 'clear_internal_nets') == [[], []]
    w.send({'cmd': 'set_board_nets', 'nets': []})
    w.sync()
    assert len(calls(w, 'clear_internal_nets')) == 3
    assert calls(w, 'internal_net') == [[0, 1], [4, 5]]



def test_atomic_internal_nets_replace_the_set_in_one_call(make, monkeypatch):
    """Where the library has set_internal_nets(pairs, n) the whole set goes in
    one call (rewiring does not restart a netted LEDC wave); the per-pair
    calls are not used."""
    monkeypatch.setenv('BB_FAKE_INTERNAL_NETS', 'atomic')
    w = make(C6, bus_map={'spi': [], 'board_nets': [[2, 21], [16, 17, 18]]})
    assert calls(w, 'internal_nets') == [[[2, 21, 16, 17, 16, 18]]]
    assert calls(w, 'clear_internal_nets') == [] and calls(w, 'internal_net') == []
    w.send({'cmd': 'set_board_nets', 'nets': []})
    assert w.guest('wait', call=['internal_nets', []])['ok']


# ── ADC voltages in mV (0030) ────────────────────────────────────────────────

def test_set_adc_hands_the_library_millivolts(make, monkeypatch):
    """With set_apin_mv the library applies attenuation, saturation and the
    eFuse calibration; the worker no longer turns mV into a code."""
    monkeypatch.setenv('BB_FAKE_APIN_MV', '1')
    w = make(C6)
    w.send({'cmd': 'set_adc', 'channel': 3, 'millivolts': 2500})
    assert w.guest('wait', call=['set_apin_mv', 3, 2500])['ok']
    w.send({'cmd': 'set_adc', 'channel': 3, 'millivolts': -5})
    assert w.guest('wait', call=['set_apin_mv', 3, 0])['ok']
    assert calls(w, 'set_apin') == []


def test_set_adc_without_millivolts_export_is_a_linear_code(make, monkeypatch):
    monkeypatch.delenv('BB_FAKE_APIN_MV', raising=False)
    w = make(C6)
    w.send({'cmd': 'set_adc', 'channel': 3, 'millivolts': 2500})
    assert w.guest('wait', call=['set_apin', 3, int(2500 * 4095 / 3300)])['ok']
    w.send({'cmd': 'set_adc', 'channel': 3, 'millivolts': 5000})
    assert w.guest('wait', call=['set_apin', 3, 4095])['ok']


def test_netted_adc_pad_is_left_to_qemu_with_internal_nets(make, monkeypatch):
    """QEMU samples an ADC1 pad on an internal net from its level (0030); a
    code from the worker would override that."""
    monkeypatch.setenv('BB_FAKE_INTERNAL_NETS', '1')
    w = make(C6, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    drive(w, 0, 1)
    assert [2, 1] in calls(w, 'set_pin')
    assert calls(w, 'set_apin') == []


def test_c3_relays_adc_when_shared_library_exports_c6_native_nets(make, monkeypatch):
    monkeypatch.setenv('BB_FAKE_INTERNAL_NETS', 'atomic')
    w = make(C3, bus_map={'spi': [], 'board_nets': [[0, 1]]})
    drive(w, 0, 1)
    assert [2, 1] in calls(w, 'set_pin')
    assert [1, 4095] in calls(w, 'set_apin')
    assert calls(w, 'internal_nets') == []
