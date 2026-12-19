"""
test_c3_rust_capability.py — how the QEMU worker recognises a Rust esp-hal
image, and the one-line warning it logs when the loaded libqemu-riscv32
cannot run esp-hal interrupt handlers (no `velxio_cap_c3_intr_status`).
"""

from __future__ import annotations

import unittest

from app.services.esp32_flash_image import firmware_is_esp_hal
from app.services.esp32_worker import (
    C3_INTR_STATUS_CAP,
    ICOUNT_SHIFT_C3,
    ICOUNT_SHIFT_RUST_LINE_SENSORS,
    c3_rust_capability_events,
    c3_rust_capability_warning,
    icount_reason,
    lib_has_c3_intr_status,
    restart_needed_note,
    rust_image_rule,
)

# Shapes taken from real images: an esp-generate 2.0.0 template keeps the
# esp-hal panic-location paths; an Arduino-ESP32 image has IDF paths only.
ESP_HAL_IMAGE = (b'\xe9\x03\x02\x20' + b'\x00' * 512
                 + b'/var/cache/cargo/registry/src/index.crates.io-1949cf8c6b5b557f/'
                   b'esp-hal-1.2.2/src/gpio/mod.rs\x00'
                 + b'\xff' * 256)
ARDUINO_IMAGE = (b'\xe9\x03\x02\x20' + b'\x00' * 512
                 + b'/IDF/components/esp_hw_support/port/esp32c3/rtc_clk.c\x00'
                 + b'Failed to read from DHT sensor!\x00')


class _LibWith:
    velxio_cap_c3_intr_status = object()


class _LibWithout:
    pass


class TestFirmwareIsEspHal(unittest.TestCase):
    def test_esp_hal_image(self):
        self.assertTrue(firmware_is_esp_hal(ESP_HAL_IMAGE))

    def test_prerelease_crate_version(self):
        self.assertTrue(firmware_is_esp_hal(b'.../esp-hal-1.0.0-rc.1/src/lib.rs'))

    def test_arduino_and_empty(self):
        self.assertFalse(firmware_is_esp_hal(ARDUINO_IMAGE))
        self.assertFalse(firmware_is_esp_hal(b''))

    def test_mention_without_crate_path(self):
        self.assertFalse(firmware_is_esp_hal(b'built with esp-hal, see README'))

    def test_git_path_and_vendored_checkouts(self):
        self.assertTrue(firmware_is_esp_hal(
            b'/var/cache/cargo/git/checkouts/esp-hal-3a1b2c/0f00ba4/esp-hal/src/gpio/mod.rs'))
        self.assertTrue(firmware_is_esp_hal(b'/work/vendor/esp-hal/src/interrupt/riscv.rs'))


class TestRustImageRule(unittest.TestCase):
    def test_compile_lane_wins_over_the_scan(self):
        self.assertEqual(rust_image_rule('rust', ARDUINO_IMAGE, firmware_is_esp_hal),
                         (True, 'firmware_kind=rust from the compile lane'))
        is_rust, rule = rust_image_rule('arduino', ESP_HAL_IMAGE, firmware_is_esp_hal)
        self.assertFalse(is_rust)
        self.assertIn('compile lane', rule)

    def test_scan_is_the_fallback(self):
        self.assertEqual(rust_image_rule(None, ESP_HAL_IMAGE, firmware_is_esp_hal)[0], True)
        is_rust, rule = rust_image_rule('', ARDUINO_IMAGE, firmware_is_esp_hal)
        self.assertFalse(is_rust)
        self.assertIn('image scan', rule)

    def test_reason_names_the_rule(self):
        line = icount_reason('esp32c3-picsimlab', None, True, 'firmware_kind=rust from the compile lane', [])
        self.assertIn('-icount off', line)
        self.assertIn('compile lane', line)
        line = icount_reason('esp32c3-picsimlab', 6, True, 'image scan: esp-hal source path found',
                             [{'sensor_type': 'dht22'}])
        self.assertIn('-icount 6', line)
        self.assertIn('slower', line)
        self.assertIn('C3 default', icount_reason('esp32c3-picsimlab', 3, False, 'image scan: x', []))


class TestRestartNeededNote(unittest.TestCase):
    C3 = 'esp32c3-picsimlab'

    def test_line_sensor_added_to_a_host_time_rust_run(self):
        note = restart_needed_note(self.C3, False, [{'sensor_type': 'dht22'}], False, True,
                                   None, 'dht22', 4)
        self.assertIsNotNone(note)
        self.assertIn('[velxio]', note)
        self.assertIn('Stop and start', note)
        self.assertIn(f'-icount {ICOUNT_SHIFT_RUST_LINE_SENSORS}', note)

    def test_no_note_when_the_run_already_has_the_right_shift(self):
        self.assertIsNone(restart_needed_note(self.C3, False, [{'sensor_type': 'dht22'}], False,
                                              True, ICOUNT_SHIFT_RUST_LINE_SENSORS, 'dht22', 4))
        self.assertIsNone(restart_needed_note(self.C3, False, [{'sensor_type': 'dht22'}], False,
                                              False, ICOUNT_SHIFT_C3, 'dht22', 4))

    def test_no_note_for_parts_that_are_not_timed(self):
        self.assertIsNone(restart_needed_note(self.C3, False, [{'sensor_type': 'bmp280'}], False,
                                              True, None, 'bmp280', 200))


class TestCapabilityWarning(unittest.TestCase):
    def test_marker_detected(self):
        self.assertTrue(lib_has_c3_intr_status(_LibWith()))
        self.assertFalse(lib_has_c3_intr_status(_LibWithout()))

    def test_rust_on_old_library_warns_once_line(self):
        msg = c3_rust_capability_warning('esp32c3-picsimlab', True, _LibWithout())
        self.assertIsNotNone(msg)
        self.assertIn(C3_INTR_STATUS_CAP, msg)
        self.assertNotIn('\n', msg)

    def test_no_warning_cases(self):
        self.assertIsNone(c3_rust_capability_warning('esp32c3-picsimlab', True, _LibWith()))
        self.assertIsNone(c3_rust_capability_warning('esp32c3-picsimlab', False, _LibWithout()))
        self.assertIsNone(c3_rust_capability_warning('esp32-picsimlab', True, _LibWithout()))


class TestCapabilityReachesTheUser(unittest.TestCase):
    """Review M3: the warning must reach the browser, not only worker stderr."""

    def test_serial_line_and_system_event(self):
        events = c3_rust_capability_events('esp32c3-picsimlab', True, _LibWithout())
        serial = [e for e in events if e['type'] == 'serial_output']
        system = [e for e in events if e['type'] == 'system']
        self.assertEqual(len(serial), 1)
        self.assertEqual(serial[0]['uart'], 0)
        self.assertIn(C3_INTR_STATUS_CAP, serial[0]['data'])
        self.assertTrue(serial[0]['data'].startswith('\r\n[velxio] '))
        self.assertTrue(serial[0]['data'].endswith('\r\n'))
        self.assertEqual(system[0]['event'], 'capability_missing')
        self.assertEqual(system[0]['capability'], C3_INTR_STATUS_CAP)

    def test_nothing_when_the_library_can_run_it(self):
        self.assertEqual(c3_rust_capability_events('esp32c3-picsimlab', True, _LibWith()), [])
        self.assertEqual(c3_rust_capability_events('esp32c3-picsimlab', False, _LibWithout()), [])

    def test_worker_emits_them(self):
        # main() sends the events through _emit right where it logs the warning.
        import inspect
        from app.services import esp32_worker
        src = inspect.getsource(esp32_worker.main)
        self.assertRegex(src, r'for _ev in c3_rust_capability_events\(.*\):\s*\n\s*_emit\(_ev\)')


if __name__ == '__main__':
    unittest.main()


class TestFirmwareKindReachesTheWorker(unittest.TestCase):
    """start_esp32 / load_firmware carry firmware_kind into the worker config."""

    def _config(self, **kw):
        import asyncio
        import json
        from unittest import mock

        from app.services.esp32_lib_manager import EspLibManager

        written = []
        proc = mock.MagicMock()
        proc.stdin.write.side_effect = written.append
        proc.stdout.__iter__.return_value = iter(())
        proc.stderr.__iter__.return_value = iter(())

        async def callback(*_a, **_k):
            return None

        async def go():
            mgr = EspLibManager()
            with mock.patch('app.services.esp32_lib_manager.subprocess.Popen', return_value=proc):
                await mgr.start_instance('client', 'esp32-c3', callback, 'AAAA', [], **kw)
            for t in mgr._instances['client'].threads:
                t.join(timeout=5)

        asyncio.run(go())
        return json.loads(written[0].decode())

    def test_rust_kind_is_in_the_config(self):
        self.assertEqual(self._config(firmware_kind='rust')['firmware_kind'], 'rust')

    def test_absent_kind_stays_absent(self):
        self.assertNotIn('firmware_kind', self._config())
