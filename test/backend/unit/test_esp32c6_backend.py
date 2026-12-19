"""
test_esp32c6_backend.py: the backend side of local ESP32-C6 emulation.

What the C6 changes in the backend, checked without QEMU:
  - one chip_family() switch for every chip decision (it replaced
    `'c3' in machine`, which `esp32c6-picsimlab` failed silently);
  - the board types the frontend sends map to the esp32c6-picsimlab machine
    on libqemu-riscv32;
  - GPIO0-30 (31 pins), no WiFi NIC, the C3's -icount rules;
  - the USB Serial/JTAG (UART id 0x10) reaches the serial monitor as its own
    stream (`uart: 16, usb: true`), never the UART table; input reaches it
    only when the tab sends to uart 16 (a uart-0 send is never copied);
  - the GPIO-matrix signal tables carry the C6's own numbers (IDF v5.5
    components/soc/esp32c6/include/soc/gpio_sig_map.h), not the C3's.
"""
from __future__ import annotations

import asyncio
import base64
import inspect
import io
import json
import os
import tempfile
import unittest
from pathlib import Path

from app.services import esp32_lib_manager as m
from app.services import esp32_signals as sig
from app.services import esp32_worker as w
from app.services.esp32_signals import chip_family
from app.services.uart_bus_table import UartBusTable

C6 = 'esp32c6-picsimlab'
C3 = 'esp32c3-picsimlab'
DHT = [{'sensor_type': 'dht22', 'pin': 4}]


class TestChipFamily(unittest.TestCase):
    def test_machine_names(self):
        self.assertEqual(chip_family('esp32-picsimlab'), 'esp32')
        self.assertEqual(chip_family('esp32s3-picsimlab'), 'esp32s3')
        self.assertEqual(chip_family(C3), 'esp32c3')
        self.assertEqual(chip_family(C6), 'esp32c6')

    def test_board_types_and_spellings(self):
        for name in ('esp32-c6', 'xiao-esp32c6', 'esp32c6', 'ESP32_C6', 'esp32:esp32:XIAO_ESP32C6'):
            self.assertEqual(chip_family(name), 'esp32c6', name)
        for name in ('esp32-c3', 'xiao-esp32-c3', 'aitewinrobot-esp32c3-supermini'):
            self.assertEqual(chip_family(name), 'esp32c3', name)
        self.assertEqual(chip_family('esp32-s3'), 'esp32s3')

    def test_empty_and_the_classic_board_kinds_are_the_classic_esp32(self):
        self.assertEqual(chip_family(''), 'esp32')
        self.assertEqual(chip_family(None), 'esp32')
        for name in ('esp32-devkit-c-v4', 'esp32-cam', 'wemos-lolin32-lite', 'esp32:esp32:esp32'):
            self.assertEqual(chip_family(name), 'esp32', name)
        for name in ('xiao-esp32-s3', 'arduino-nano-esp32', 'esp32:esp32:XIAO_ESP32S3',
                     'esp32:esp32:esp32s3'):
            self.assertEqual(chip_family(name), 'esp32s3', name)
        self.assertEqual(chip_family('esp32:esp32:XIAO_ESP32C6:CDCOnBoot=cdc'), 'esp32c6')

    def test_chips_velxio_does_not_emulate_are_refused(self):
        """A C61 is not a C6 and an H2/C5/P4 is not a classic ESP32: the old
        substring match answered 'esp32c6' for 'esp32c61' and 'esp32' for the rest."""
        for name in ('esp32c61', 'esp32-c61', 'esp32h2', 'esp32-h2', 'esp32c5',
                     'esp32p4-picsimlab', 'esp32:esp32:esp32h2', 'esp32s2'):
            with self.assertRaises(sig.UnknownChipError, msg=name):
                chip_family(name)

    def test_other_unknown_names_are_logged_and_taken_as_classic(self):
        with self.assertLogs('app.services.esp32_signals', level='WARNING') as cm:
            self.assertEqual(chip_family('some-overlay-esp32-board'), 'esp32')
        self.assertIn('some-overlay-esp32-board', cm.output[0])

    def test_worker_has_no_substring_chip_tests_left(self):
        src = Path(w.__file__).read_text(encoding='utf-8')
        for needle in ("'c3' in machine", "'c3' not in machine", "'s3' in machine"):
            self.assertNotIn(needle, src)
        src = Path(sig.__file__).read_text(encoding='utf-8')
        self.assertNotIn("'c3' in machine:", src)


class TestLibManagerMapping(unittest.TestCase):
    def test_board_types_map_to_the_c6_machine(self):
        for board in ('esp32-c6', 'xiao-esp32c6'):
            self.assertEqual(m._MACHINE[board], C6)
            self.assertIn(board, m._RISCV_BOARDS)

    def test_c3_and_xtensa_mappings_unchanged(self):
        self.assertEqual(m._MACHINE['esp32-c3'], C3)
        self.assertEqual(m._MACHINE['xiao-esp32-c3'], C3)
        self.assertEqual(m._MACHINE['esp32'], 'esp32-picsimlab')
        self.assertNotIn('esp32', m._RISCV_BOARDS)

    def test_subprocess_fallback_knows_the_c6(self):
        from app.services import esp_qemu_manager as q
        self.assertEqual(q._MACHINE['esp32-c6'][1], 'esp32c6')
        self.assertEqual(q._MACHINE['esp32-c6'][0], q.QEMU_RISCV32)


class TestPinmapAndRadio(unittest.TestCase):
    def tearDown(self):
        w._build_pinmap(40)

    def test_gpio_counts(self):
        self.assertEqual(w.GPIO_COUNT_BY_FAMILY,
                         {'esp32': 40, 'esp32s3': 49, 'esp32c3': 22, 'esp32c6': 31})

    def test_c6_pinmap_is_gpio0_to_30(self):
        w._build_pinmap(w.GPIO_COUNT_BY_FAMILY[chip_family(C6)])
        self.assertEqual(w._GPIO_COUNT, 31)
        self.assertEqual(list(w._PINMAP), [31, *range(31)])

    def test_no_nic_on_the_c6(self):
        self.assertIsNone(w.wifi_nic_arg(C6, False))
        self.assertIsNone(w.wifi_nic_arg(C6, True, 12345))

    def test_c3_and_classic_nic_unchanged(self):
        self.assertIsNone(w.wifi_nic_arg(C3, False))
        self.assertIn('model=esp32c3_wifi', w.wifi_nic_arg(C3, True))
        self.assertIn('model=esp32_wifi', w.wifi_nic_arg('esp32-picsimlab', False))
        self.assertIsNone(w.wifi_nic_arg('esp32s3-picsimlab', True))

    def test_riscv_families(self):
        self.assertEqual(w.RISCV_FAMILIES, {'esp32c3', 'esp32c6'})


class TestC6Icount(unittest.TestCase):
    """The C3 rules, one table entry per chip."""

    def test_arduino_and_idf_images_get_shift_3(self):
        self.assertEqual(w.icount_shift_for_run(C6, False, [], False), 3)
        self.assertEqual(w.icount_shift_for_run(C6, False, DHT, False), 3)
        # WiFi and MicroPython do not move it, as on the C3.
        self.assertEqual(w.icount_shift_for_run(C6, True, DHT, True), 3)

    def test_rust_image_runs_on_host_time(self):
        self.assertIsNone(w.icount_shift_for_run(C6, False, [], False, True))
        self.assertIsNone(w.icount_shift_for_run(C6, False, [{'sensor_type': 'ssd1306', 'pin': 200}],
                                                 False, True))

    def test_rust_with_a_line_sensor_gets_shift_6(self):
        self.assertEqual(w.icount_shift_for_run(C6, False, DHT, False, True), 6)
        self.assertEqual(w.icount_shift_for_run(C6, False, [{'sensor_type': 'hc-sr04', 'pin': 5}],
                                                False, True), 6)

    def test_compile_lane_kind_wins_over_the_scan(self):
        from app.services.esp32_flash_image import firmware_is_esp_hal
        hal = b'/x/esp-hal-1.2.2/src/gpio/mod.rs'
        is_rust, rule = w.rust_image_rule('arduino', hal, firmware_is_esp_hal)
        self.assertFalse(is_rust)
        self.assertEqual(w.icount_shift_for_run(C6, False, [], False, is_rust), 3)
        is_rust, _ = w.rust_image_rule(None, hal, firmware_is_esp_hal)
        self.assertIsNone(w.icount_shift_for_run(C6, False, [], False, is_rust))

    def test_log_lines(self):
        self.assertEqual(w.icount_reason(C6, 3, False, 'image scan: x', []),
                         '-icount 3: C6 default (image scan: x)')
        self.assertEqual(w.icount_reason(C3, 3, False, 'image scan: x', []),
                         '-icount 3: C3 default (image scan: x)')
        self.assertIn('-icount off: Rust esp-hal image', w.icount_reason(C6, None, True, 'r', []))
        self.assertIn('with a line sensor', w.icount_reason(C6, 6, True, 'r', DHT))
        self.assertEqual(w.icount_reason('esp32-picsimlab', None, False, 'r', []), '-icount off')

    def test_restart_note_for_a_sensor_added_mid_run(self):
        note = w.restart_needed_note(C6, False, DHT, False, True, None, 'dht22', 4)
        self.assertIsNotNone(note)
        self.assertIn('-icount 6', note)
        self.assertIsNone(w.restart_needed_note(C6, False, DHT, False, False, 3, 'dht22', 4))


class _LibWithC6:
    velxio_cap_c6 = object()


class _LibWithC3Only:
    velxio_cap_c3_intr_status = object()


class TestC6Capability(unittest.TestCase):
    def test_marker_name(self):
        self.assertEqual(w.C6_CAP, 'velxio_cap_c6')
        self.assertTrue(w.lib_has_c6(_LibWithC6()))
        self.assertFalse(w.lib_has_c6(_LibWithC3Only()))

    def test_rust_warning_on_a_c6_library_without_the_marker(self):
        msg = w.c6_rust_capability_warning(C6, True, _LibWithC3Only())
        self.assertIn('velxio_cap_c6', msg)
        self.assertIsNone(w.c6_rust_capability_warning(C6, True, _LibWithC6()))
        self.assertIsNone(w.c6_rust_capability_warning(C6, False, _LibWithC3Only()))
        self.assertIsNone(w.c6_rust_capability_warning(C3, True, _LibWithC3Only()))

    def test_the_c3_check_does_not_fire_for_the_c6(self):
        self.assertIsNone(w.c3_rust_capability_warning(C6, True, _LibWithC6()))

    def test_dispatcher_picks_the_chip(self):
        self.assertIn('velxio_cap_c6', w.rust_capability_warning(C6, True, _LibWithC3Only()))
        self.assertIn('velxio_cap_c3_intr_status', w.rust_capability_warning(C3, True, _LibWithC6()))
        self.assertIsNone(w.rust_capability_warning('esp32-picsimlab', True, object()))

    def test_revision_of_the_marker(self):
        class _Rev:
            def __init__(self, v):
                self.velxio_cap_c6 = type('Sym', (), {'value': v})()
        self.assertEqual(w.lib_c6_revision(_LibWithC3Only()), 0)
        self.assertEqual(w.lib_c6_revision(_LibWithC6()), 1)
        self.assertEqual(w.lib_c6_revision(_Rev(2)), 2)
        self.assertEqual(w.C6_BUS_REVISION, 2)
        note = w.c6_library_warning(C6, _Rev(1))
        self.assertIn('revision 1', note)
        self.assertIn('LEDC, I2C, SPI or RMT', note)
        self.assertIsNone(w.c6_library_warning(C6, _Rev(2)))
        self.assertIsNone(w.c6_library_warning(C3, _Rev(1)))

    def test_any_c6_run_warns_on_a_library_without_the_marker(self):
        self.assertIn('esp32c6-picsimlab', w.c6_library_warning(C6, object()))
        self.assertIn('revision 1', w.c6_library_warning(C6, _LibWithC6()))
        self.assertIsNone(w.c6_library_warning(C3, object()))


# ── USB Serial/JTAG ──────────────────────────────────────────────────────────


class _FakeProcess:
    def __init__(self, lines: list[bytes]) -> None:
        self.stdout = io.BytesIO(b''.join(lines))
        self.returncode = 0

    def poll(self) -> int:
        return self.returncode


class _FakeInstance:
    def __init__(self, lines: list[bytes], machine: str) -> None:
        self.process = _FakeProcess(lines)
        self.uart_bufs = m._uart_bufs_for(machine)
        self.wifi_enabled = False
        self.running = False


def uart_tx(uart: int, data: bytes) -> list[bytes]:
    return [json.dumps({'type': 'uart_tx', 'uart': uart, 'byte': b}).encode() + b'\n'
            for b in data]


class TestUsjOutput(unittest.TestCase):
    def _events(self, machine: str, *lines: bytes) -> list[tuple[str, dict]]:
        mgr = m.EspLibManager()
        got: list[tuple[str, dict]] = []
        mgr._dispatch = lambda inst, etype, data: got.append((etype, data))  # type: ignore[method-assign]
        mgr._thread_read_stdout(_FakeInstance(list(lines), machine), 'c1')
        return got

    def test_ids_agree(self):
        self.assertEqual(w.USJ_UART_ID, 0x10)
        self.assertEqual(m.USJ_UART_ID, w.USJ_UART_ID)

    def test_usj_bytes_reach_the_monitor_as_their_own_stream(self):
        got = self._events(C6, *uart_tx(0x10, b'hello\n'))
        self.assertEqual(got, [('serial_output', {
            'data': 'hello\n', 'uart': 16,
            'b64': base64.b64encode(b'hello\n').decode('ascii'),
            'usb': True,
        })])

    def test_uart0_and_usj_keep_separate_chunks(self):
        got = self._events(C6, *uart_tx(0, b'ro'), *uart_tx(0x10, b'app\n'), *uart_tx(0, b'm\n'))
        self.assertEqual([(d['uart'], d['data'], d.get('usb')) for _, d in got],
                         [(16, 'app\n', True), (0, 'rom\n', None)])

    def test_uart0_payload_unchanged(self):
        (_, d), = self._events(C6, *uart_tx(0, b'x\n'))
        self.assertEqual(set(d), {'data', 'uart', 'b64'})

    def test_other_machines_have_no_usj_buffer(self):
        self.assertNotIn(0x10, m._uart_bufs_for(C3))
        self.assertNotIn(0x10, m._uart_bufs_for('esp32-picsimlab'))
        self.assertIn(0x10, m._uart_bufs_for(C6))
        self.assertEqual(self._events(C3, *uart_tx(0x10, b'x\n')), [])

    def test_flush_on_stop_marks_the_usj_chunk(self):
        self.assertEqual(m._serial_output_payload(16, 'a'), {'data': 'a', 'uart': 16, 'usb': True})
        self.assertEqual(m._serial_output_payload(0, 'a'), {'data': 'a', 'uart': 0})

    def test_worker_returns_before_the_uart_table_and_crash_detection(self):
        """_on_uart_tx is nested in main(): read its body. The USJ return must
        come before the chip loop (the UART table) and the UART0 crash/reboot
        scan."""
        src = inspect.getsource(w.main)
        body = src[src.index('def _on_uart_tx('):]
        body = body[:body.index('\n    def ', 10)]
        usj = body.index('if uart_id == USJ_UART_ID:')
        self.assertLess(body.index("_emit({'type': 'uart_tx'"), usj)
        self.assertLess(usj, body.index('_uart_table.runtimes_on'))
        self.assertLess(usj, body.index('if uart_id == 0:'))
        self.assertIn('return', body[usj:body.index('_uart_table.runtimes_on')])

    def test_the_uart_table_never_places_a_chip_on_the_usj(self):
        class Chip:
            def feed_uart_byte(self, b):
                pass
        t = UartBusTable()
        a, b = Chip(), Chip()
        t.add(a, a, owner='a')
        t.add(b, b, owner='b')
        t.apply_map([{'owner': 'a', 'rx_uart': 0, 'tx_uart': 0},
                     {'owner': 'b', 'rx_uart': 1, 'tx_uart': 1}])
        self.assertEqual(t.runtimes_on(0), [a])
        self.assertEqual(t.runtimes_on(w.USJ_UART_ID), [])


class _FakeStdin:
    def __init__(self):
        self.buf = io.BytesIO()

    def write(self, b):
        self.buf.write(b)

    def flush(self):
        pass


class _RunningProcess:
    def __init__(self):
        self.stdin = _FakeStdin()
        self.returncode = None


class TestUsjInput(unittest.TestCase):
    def _sent(self, machine: str, uart: int) -> list[dict]:
        mgr = m.EspLibManager()
        inst = m._WorkerInstance(
            process=_RunningProcess(), stdin_lock=__import__('threading').Lock(),
            callback=None, board_type='x', uart_bufs=m._uart_bufs_for(machine),
            threads=[], loop=None)
        mgr._instances['c1'] = inst
        asyncio.run(mgr.send_serial_bytes('c1', b'hi', uart))
        lines = inst.process.stdin.buf.getvalue().decode().splitlines()
        return [json.loads(x) for x in lines]

    def test_a_uart0_send_is_never_copied_to_the_usj(self):
        """UART0 is a pad: a GPS or a peer board on D7 sends here too, and
        must not reach HWCDC `Serial`. The monitor names uart 16 itself."""
        sent = self._sent(C6, 0)
        self.assertEqual([c['uart'] for c in sent], [0])
        self.assertEqual(base64.b64decode(sent[0]['data']), b'hi')
        self.assertEqual(sent[0]['cmd'], 'uart_send')

    def test_an_explicit_usj_send_goes_to_the_usj_only(self):
        self.assertEqual([c['uart'] for c in self._sent(C6, 16)], [16])

    def test_other_uarts_and_other_chips_unchanged(self):
        self.assertEqual([c['uart'] for c in self._sent(C6, 1)], [1])
        self.assertEqual([c['uart'] for c in self._sent(C3, 0)], [0])
        self.assertEqual([c['uart'] for c in self._sent('esp32-picsimlab', 0)], [0])


# ── GPIO matrix signals (IDF v5.5 soc/esp32c6/include/soc/gpio_sig_map.h) ───


class TestC6Signals(unittest.TestCase):
    def test_spot_checks_against_the_header(self):
        # U0TXD_OUT_IDX 6, U1TXD_OUT_IDX 9
        self.assertEqual(sig.uart_tx_signals(C6), {6: 0, 9: 1})
        self.assertEqual(sig.UART_RX_IN_IDX_BY_CHIP['esp32-c6'], {6: 0, 9: 1})
        # I2CEXT0_SDA_OUT_IDX 46, I2CEXT0_SCL_OUT_IDX 45
        self.assertEqual(sig.i2c_sda_signals(C6), {46: 0})
        self.assertEqual(sig.uart_rx_signals(C6), {6: 0, 9: 1})
        # RMT_SIG_OUT0_IDX 71
        self.assertEqual(sig.rmt_signal_base(C6), 71)
        # FSPICS0_OUT_IDX 68, FSPICS1..5_OUT_IDX 101..105
        self.assertEqual(sig.spi_cs_signals(C6), {2: (68, 101, 102, 103, 104, 105)})
        self.assertEqual(sig.spi_units(C6), {0: 2})
        # LEDC_LS_SIG_OUT0..5_IDX 0..5
        self.assertEqual(sig.LEDC_SIG_OUT_IDX_BY_CHIP['esp32-c6'], {n: n for n in range(6)})

    def test_board_type_spellings_reach_the_same_rows(self):
        for name in ('esp32-c6', 'xiao-esp32c6'):
            self.assertEqual(sig.rmt_signal_base(name), 71)
            self.assertEqual(sig.i2c_sda_signals(name), {46: 0})

    def test_not_the_c3_numbers(self):
        self.assertNotEqual(sig.rmt_signal_base(C6), sig.rmt_signal_base(C3))
        self.assertNotEqual(sig.i2c_sda_signals(C6), sig.i2c_sda_signals(C3))
        self.assertNotEqual(sig.spi_cs_signals(C6), sig.spi_cs_signals(C3))

    def test_other_chips_unchanged(self):
        self.assertEqual(sig.rmt_signal_base('esp32-picsimlab'), 87)
        self.assertEqual(sig.rmt_signal_base('esp32s3-picsimlab'), 81)
        self.assertEqual(sig.rmt_signal_base(C3), 51)
        self.assertEqual(sig.i2c_sda_signals('esp32-picsimlab'), {30: 0, 96: 1})
        self.assertEqual(sig.uart_tx_signals('esp32s3-picsimlab'), {12: 0, 15: 1, 18: 2})
        self.assertEqual(sig.spi_cs_signals(C3), {2: (68, 69, 70, 71, 72, 73)})
        self.assertIsNone(sig.rmt_signal_base(''))
        self.assertEqual(sig.uart_tx_signals(''), {})

    def test_ledc_routing_on_the_c6(self):
        # LS channel n is reported in the classic numbering the frontend mirrors.
        self.assertEqual(sig.ledc_route_signal(C6, 0), sig.ledc_signal_for_channel(0))
        self.assertEqual(sig.ledc_route_signal(C6, 5), sig.ledc_signal_for_channel(5))
        # 71 is RMT_SIG_OUT0 on the C6, not LEDC; 128 is SIG_GPIO_OUT_IDX.
        self.assertIsNone(sig.ledc_route_signal(C6, 71))
        self.assertIsNone(sig.ledc_route_signal(C6, 128))
        self.assertIsNone(sig.ledc_route_signal(C6, 6))

    def test_out_sel_field_masks(self):
        # C6 GPIO_FUNCn_OUT_SEL_CFG: OUT_SEL [7:0], OUT_INV_SEL 8, OEN_SEL 9.
        self.assertEqual(sig.out_sel_mask(C6), 0xFF)
        self.assertEqual(sig.out_sel_mask('xiao-esp32c6'), 0xFF)
        # IDF sets OEN_SEL: a plain-GPIO pad reads 0x280, U0TXD with OEN 0x206.
        self.assertEqual(0x280 & sig.out_sel_mask(C6), sig.SIG_GPIO_OUT_IDX_BY_CHIP['esp32-c6'])
        self.assertEqual(sig.uart_tx_signals(C6).get(0x206 & sig.out_sel_mask(C6)), 0)
        self.assertEqual(sig.i2c_sda_signals(C6).get(0x22E & sig.out_sel_mask(C6)), 0)
        # Unchanged elsewhere.
        for machine in ('esp32-picsimlab', 'esp32s3-picsimlab', C3, ''):
            self.assertEqual(sig.out_sel_mask(machine), 0x1FF)

    def test_worker_masks_every_out_sel_read(self):
        src = inspect.getsource(w.main)
        self.assertNotIn('& 0x1FF', src)
        self.assertIn("(signal_id & _sel_mask) == _sig_gpio_out", src)
        self.assertNotIn("signal_id == 0x80", src)
        self.assertNotIn("signal_id == 0x100", src)

    def test_plain_gpio_sentinel_per_chip(self):
        """m2: SIG_GPIO_OUT_IDX on the masked field for every chip. On the C6 a
        raw 0x100 is LEDC channel 0 with OUT_INV set, not a plain pad."""
        for machine, mask, plain in (('esp32-picsimlab', 0x1FF, 256), ('esp32s3-picsimlab', 0x1FF, 256),
                                     (C3, 0x1FF, 128), (C6, 0xFF, 128)):
            self.assertEqual(sig.sig_gpio_out_idx(machine), plain)
            self.assertEqual(sig.out_sel_mask(machine), mask)
        self.assertNotEqual(0x100 & sig.out_sel_mask(C6), sig.sig_gpio_out_idx(C6))
        self.assertEqual(0x280 & sig.out_sel_mask(C6), sig.sig_gpio_out_idx(C6))

    def test_no_family_branches_left_in_the_worker_main(self):
        src = inspect.getsource(w.main)
        self.assertNotIn("family == 'esp32c6'", src)
        self.assertNotIn("family != 'esp32c6'", src)
        self.assertIn('_route_scan_count = _GPIO_COUNT', src)
        self.assertEqual(w.RTC_PULL_MAP_BY_FAMILY['esp32c6'], {})
        self.assertEqual(len(w.RTC_PULL_MAP_BY_FAMILY['esp32']), 12)

    def test_spi_cs_index_decode_per_chip(self):
        def ev(cs, level=0):
            return ((((cs << 1) | level) << 8) | 0x01)
        for cs in range(6):
            self.assertEqual(sig.spi_cs_index(C6, ev(cs)), cs)
            self.assertEqual(sig.spi_cs_index('xiao-esp32c6', ev(cs, 1)), cs)
            self.assertEqual(sig.spi_cs_index(C3, ev(cs)), cs)
        # Classic and S3 keep the two-bit field exactly as before.
        for machine in ('esp32-picsimlab', 'esp32s3-picsimlab'):
            for cs in range(4):
                self.assertEqual(sig.spi_cs_index(machine, ev(cs)), cs)
            self.assertEqual(sig.spi_cs_index(machine, ev(4)), 0)

    def test_one_usj_uart_id(self):
        self.assertIs(m.USJ_UART_ID, sig.USJ_UART_ID)
        self.assertIs(w.USJ_UART_ID, sig.USJ_UART_ID)
        for mod in (w, m):
            self.assertNotIn('USJ_UART_ID = 0x10', Path(mod.__file__).read_text(encoding='utf-8'))

    def test_ledc_routing_on_the_classic_esp32_keeps_its_window(self):
        machine = 'esp32-picsimlab'
        self.assertEqual(sig.ledc_route_signal(machine, 71), 71)
        self.assertEqual(sig.ledc_route_signal(machine, 86), 86)
        self.assertIsNone(sig.ledc_route_signal(machine, 70))
        self.assertIsNone(sig.ledc_route_signal(machine, 87))

    def test_ledc_routing_on_the_s3(self):
        """S3 LEDC_LS_SIG_OUT0-7 = 73-80 name channels 0-7, the channel the
        duty IRQ reports; ledcAttach's channel 0 used to read as HS ch2."""
        s3 = 'esp32s3-picsimlab'
        for n in range(8):
            self.assertEqual(sig.ledc_route_signal(s3, 73 + n), sig.ledc_signal_for_channel(n))
        self.assertEqual(sig.ledc_route_signal('esp32-s3', 73), 71)
        # SPI3_CS0/1 (71, 72) and RMT_SIG_OUT0 (81) are not LEDC on the S3.
        for other in (71, 72, 81, 86, 0, 128, 256):
            self.assertIsNone(sig.ledc_route_signal(s3, other), other)

    def test_ledc_routing_on_the_c3(self):
        """C3 LEDC_LS_SIG_OUT0-5 = 45-50; its 71-73 are FSPICS3-5, not LEDC."""
        for machine in (C3, 'esp32-c3', 'xiao-esp32-c3'):
            for n in range(6):
                self.assertEqual(sig.ledc_route_signal(machine, 45 + n),
                                 sig.ledc_signal_for_channel(n))
            for other in (44, 51, 68, 71, 72, 73, 86, 128):
                self.assertIsNone(sig.ledc_route_signal(machine, other), other)

    def test_ledc_duty_table_length_per_chip(self):
        """get_internals(6) is float[16] on the classic and C6 models but
        float[6] on the C3 model the S3 machine also uses; reading 16 there
        turned the next device fields into ledc_duty events."""
        self.assertEqual(sig.ledc_duty_slots('esp32-picsimlab'), 16)
        self.assertEqual(sig.ledc_duty_slots(C6), 16)
        self.assertEqual(sig.ledc_duty_slots('esp32s3-picsimlab'), 6)
        self.assertEqual(sig.ledc_duty_slots(C3), 6)
        self.assertEqual(sig.ledc_duty_slots('xiao-esp32c6'), 16)

    def test_worker_reads_only_the_chips_duty_slots(self):
        src = inspect.getsource(w.main)
        self.assertNotIn('c_float * 16', src)
        self.assertIn('ctypes.c_float * _ledc_slots', src)
        self.assertIn('ledc_ch < _ledc_slots', src)


# ── Compile lanes ────────────────────────────────────────────────────────────


class TestRustLaneC6(unittest.TestCase):
    def test_xiao_c6_builds_for_the_c6(self):
        from app.services.rust_compiler import RustCompiler, chip_for_board
        self.assertEqual(chip_for_board('esp32:esp32:XIAO_ESP32C6'), 'esp32c6')
        self.assertEqual(RustCompiler().resolve_chip('esp32:esp32:XIAO_ESP32C6', None),
                         ('esp32c6', None))


XIAO_BOARDS_TXT = """\
XIAO_ESP32C3.build.board=XIAO_ESP32C3
XIAO_ESP32C3.build.cdc_on_boot=1
XIAO_ESP32C3.menu.CDCOnBoot.default=Enabled
XIAO_ESP32C3.menu.CDCOnBoot.default.build.cdc_on_boot=1
XIAO_ESP32C3.menu.CDCOnBoot.cdc=Disabled
XIAO_ESP32C3.menu.CDCOnBoot.cdc.build.cdc_on_boot=0
XIAO_ESP32C6.build.board=XIAO_ESP32C6
XIAO_ESP32C6.build.cdc_on_boot=1
XIAO_ESP32C6.menu.CDCOnBoot.cdc=Enabled
XIAO_ESP32C6.menu.CDCOnBoot.cdc.build.cdc_on_boot=1
XIAO_ESP32C6.menu.CDCOnBoot.default=Disabled
XIAO_ESP32C6.menu.CDCOnBoot.default.build.cdc_on_boot=0
"""


class TestXiaoC6CdcOnBoot(unittest.TestCase):
    """Lines copied from arduino-esp32's boards.txt (3.x)."""

    def setUp(self):
        from app.services.espidf_compiler import ESPIDFCompiler
        self.cls = ESPIDFCompiler
        self.tmp = tempfile.TemporaryDirectory()
        Path(self.tmp.name, 'boards.txt').write_text(XIAO_BOARDS_TXT, encoding='utf-8')
        self._env = {k: os.environ.get(k) for k in ('ARDUINO_ESP32_V3_PATH', 'ARDUINO_ESP32_PATH')}
        os.environ['ARDUINO_ESP32_V3_PATH'] = self.tmp.name
        os.environ['ARDUINO_ESP32_PATH'] = self.tmp.name
        self._cache = dict(self.cls._board_flags_cache)
        self.cls._board_flags_cache.clear()

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.cls._board_flags_cache.clear()
        self.cls._board_flags_cache.update(self._cache)
        self.tmp.cleanup()

    def flags(self, fqbn):
        return self.cls._arduino_board_flags(self.cls.__new__(self.cls), fqbn)

    def test_xiao_c6_defaults_to_usb_serial_jtag(self):
        f = self.flags('esp32:esp32:XIAO_ESP32C6')
        self.assertTrue(f['cdc_on_boot'])
        self.assertEqual(f['board'], 'XIAO_ESP32C6')

    def test_cdconboot_default_is_the_uart0_fallback_on_the_c6(self):
        self.assertFalse(self.flags('esp32:esp32:XIAO_ESP32C6:CDCOnBoot=default')['cdc_on_boot'])
        self.assertTrue(self.flags('esp32:esp32:XIAO_ESP32C6:CDCOnBoot=cdc')['cdc_on_boot'])

    def test_option_names_are_read_per_board(self):
        # On the XIAO C3 the names mean the opposite.
        self.assertTrue(self.flags('esp32:esp32:XIAO_ESP32C3')['cdc_on_boot'])
        self.assertTrue(self.flags('esp32:esp32:XIAO_ESP32C3:CDCOnBoot=default')['cdc_on_boot'])
        self.assertFalse(self.flags('esp32:esp32:XIAO_ESP32C3:CDCOnBoot=cdc')['cdc_on_boot'])

    def test_fallback_without_a_board_menu(self):
        o = self.cls._apply_menu_overrides
        base = {'board': None, 'cdc_on_boot': False, 'cdc_menu': {}}
        self.assertTrue(o(base, {'CDCOnBoot': 'cdc'})['cdc_on_boot'])
        self.assertFalse(o({**base, 'cdc_on_boot': True}, {'CDCOnBoot': 'default'})['cdc_on_boot'])
        self.assertTrue(o({**base, 'cdc_on_boot': True}, {})['cdc_on_boot'])

    def test_the_cache_holds_no_override(self):
        self.flags('esp32:esp32:XIAO_ESP32C6:CDCOnBoot=default')
        self.assertTrue(self.flags('esp32:esp32:XIAO_ESP32C6')['cdc_on_boot'])


class TestArduinoCliBootloaderOffset(unittest.TestCase):
    def test_c6_is_riscv(self):
        from app.services.arduino_cli import ArduinoCLIService
        svc = ArduinoCLIService.__new__(ArduinoCLIService)
        self.assertTrue(svc._is_riscv_esp32_board('esp32:esp32:XIAO_ESP32C6'))
        self.assertTrue(svc._is_riscv_esp32_board('esp32:esp32:esp32c6'))
        self.assertTrue(svc._is_riscv_esp32_board('esp32:esp32:esp32c3'))
        self.assertFalse(svc._is_riscv_esp32_board('esp32:esp32:esp32'))
        self.assertFalse(svc._is_riscv_esp32_board('esp32:esp32:esp32s3'))

    def test_bootloader_offset_by_chip(self):
        from app.services.arduino_cli import ArduinoCLIService
        svc = ArduinoCLIService.__new__(ArduinoCLIService)
        for fqbn, want in (('esp32:esp32:esp32', 0x1000), ('esp32:esp32:esp32cam', 0x1000),
                           ('esp32:esp32:esp32s3', 0x0), ('esp32:esp32:XIAO_ESP32S3', 0x0),
                           ('esp32:esp32:nano_nora', 0x0), ('esp32:esp32:esp32c3', 0x0),
                           ('esp32:esp32:XIAO_ESP32C6', 0x0)):
            self.assertEqual(svc._esp32_bootloader_offset(fqbn), want, fqbn)


if __name__ == '__main__':
    unittest.main()
