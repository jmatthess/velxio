"""
test_c6_capability_notices.py: a C6 the server cannot run fully is visible to
the user (review M5, M6).

  - The worker emits a `system` notice plus a serial-monitor line when the
    library has no C6 machine (velxio_cap_c6 missing), or only revision 1 (no
    LEDC/I2C/SPI/RMT), and when a WiFi/BLE sketch runs on the C6, which has no
    radio model. Nothing for a capable library, nothing for other chips.
  - `GET /api/simulation/capabilities` lists the machines with ROM presence and
    the C6 revision, read from the libraries in a child process.
"""
from __future__ import annotations

import os
import tempfile
import unittest
from unittest import mock

from app.services import esp32_worker as w
from app.services import qemu_capabilities as qc

C6 = 'esp32c6-picsimlab'
C3 = 'esp32c3-picsimlab'


class _Rev:
    def __init__(self, v: int) -> None:
        self.velxio_cap_c6 = type('Sym', (), {'value': v})()


class TestWorkerNotices(unittest.TestCase):
    def test_no_machine(self):
        code, text = w.c6_capability_notice(C6, object())
        self.assertEqual(code, 'c6-no-machine')
        self.assertIn('no ESP32-C6 machine', text)

    def test_revision_1_has_no_buses(self):
        code, text = w.c6_capability_notice(C6, _Rev(1))
        self.assertEqual(code, 'c6-no-buses')
        self.assertIn('revision 1', text)

    def test_capable_library_and_other_chips_are_quiet(self):
        self.assertIsNone(w.c6_capability_notice(C6, _Rev(2)))
        self.assertIsNone(w.c6_capability_notice(C6, _Rev(3)))
        self.assertIsNone(w.c6_capability_notice(C3, object()))
        self.assertIsNone(w.c6_capability_notice('esp32-picsimlab', object()))

    def test_radio_notice_only_for_wifi_on_the_c6(self):
        code, text = w.c6_radio_notice(C6, True)
        self.assertEqual(code, 'c6-no-radio')
        self.assertIn('No radio model on the ESP32-C6', text)
        self.assertIsNone(w.c6_radio_notice(C6, False))
        self.assertIsNone(w.c6_radio_notice(C3, True))

    def test_notice_reaches_the_tab_twice(self):
        sent: list = []
        with mock.patch.object(w, '_emit', sent.append):
            w._notice('c6-no-radio', 'hello')
        self.assertEqual(sent[0], {'type': 'system', 'event': 'notice', 'code': 'c6-no-radio',
                                   'message': 'hello'})
        self.assertEqual(sent[1], {'type': 'serial_output', 'data': '[Velxio] hello\n', 'uart': 0})

    def test_the_worker_calls_both_at_start(self):
        import inspect
        src = inspect.getsource(w.main)
        # The table-driven forms (esp32_caps.py) of the C6 notices.
        self.assertIn('capability_notice(machine, lib)', src)
        self.assertIn('radio_notice(machine, wifi_enabled)', src)


class TestCapabilities(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = self.tmp.name
        for name in ('libqemu-xtensa.so', 'libqemu-riscv32.so', 'esp32-v3-rom.bin',
                     'esp32c3-rom.bin', 'esp32c6-rom.bin'):
            open(os.path.join(d, name), 'wb').close()
        self.paths = {'xtensa': os.path.join(d, 'libqemu-xtensa.so'),
                      'riscv32': os.path.join(d, 'libqemu-riscv32.so')}

    def tearDown(self):
        self.tmp.cleanup()

    def _caps(self, riscv_caps):
        def fake(path, _symbols):
            return riscv_caps if path.endswith('riscv32.so') else {}
        with mock.patch.object(qc, 'read_caps', fake):
            return qc.capabilities(self.paths, {'xiao-esp32c6': C6, 'esp32': 'esp32-picsimlab'})

    def test_revision_3_library(self):
        doc = self._caps({'velxio_cap_c6': 3, 'velxio_cap_c3_intr_status': 1})
        c6 = doc['machines'][C6]
        self.assertEqual((c6['available'], c6['revision'], c6['buses'], c6['ledc_waveform']),
                         (True, 3, True, True))
        self.assertTrue(doc['machines']['esp32-picsimlab']['available'])
        # No S3 ROM beside the library: the S3 machine cannot boot here.
        self.assertFalse(doc['machines']['esp32s3-picsimlab']['available'])
        self.assertEqual(doc['boards']['xiao-esp32c6'], C6)

    def test_library_without_the_c6(self):
        c6 = self._caps({'velxio_cap_c3_intr_status': 1})['machines'][C6]
        self.assertFalse(c6['available'])
        self.assertEqual(c6['revision'], 0)

    def test_revision_1(self):
        c6 = self._caps({'velxio_cap_c6': 1})['machines'][C6]
        self.assertEqual((c6['available'], c6['buses'], c6['ledc_waveform']), (True, False, False))

    def test_unloadable_library(self):
        def fake(path, _symbols):
            return None
        with mock.patch.object(qc, 'read_caps', fake):
            doc = qc.capabilities(self.paths, {})
        self.assertFalse(doc['machines'][C3]['available'])
        self.assertFalse(doc['libraries']['riscv32']['loadable'])

    def test_missing_library_path(self):
        doc = qc.capabilities({'xtensa': '', 'riscv32': ''}, {})
        self.assertFalse(any(m['available'] for m in doc['machines'].values()))

    def test_route_is_on_the_simulation_router(self):
        from app.api.routes import simulation
        paths = {getattr(r, 'path', '') for r in simulation.router.routes}
        self.assertIn('/capabilities', paths)
