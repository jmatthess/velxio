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
    c3_rust_capability_warning,
    lib_has_c3_intr_status,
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


if __name__ == '__main__':
    unittest.main()
