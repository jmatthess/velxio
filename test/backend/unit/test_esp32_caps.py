"""
test_esp32_caps.py: the one capability table (backend/app/services/esp32_caps.py).

Every chip family at every marker revision the table distinguishes, checked
against what the worker did before the table replaced its C6-only branches:

  - the classic ESP32 never gets internal nets (it must not call the C6 net
    exports, whatever the xtensa library grows);
  - the C3 keeps the shared-library LEDC waveform and its interrupt marker,
    and never gets internal nets or set_apin_mv;
  - the C6 gains each feature at the revision its patch bumped the marker to;
  - the S3 reads velxio_cap_s3, gets a "no radio model" notice for WiFi and a
    Rust-interrupts warning below the X0002 revision (the two new behaviours);
  - qemu_capabilities.py reads its marker lists and machines from the table.
"""
from __future__ import annotations

import unittest

from app.services import esp32_caps as caps
from app.services import esp32_worker as w
from app.services import qemu_capabilities as qc

CLASSIC, S3, C3, C6 = 'esp32-picsimlab', 'esp32s3-picsimlab', 'esp32c3-picsimlab', 'esp32c6-picsimlab'
ALL_FEATURES = set(caps.FEATURES)


class _Lib:
    """A stand-in library exporting `markers` ({name: value})."""

    def __init__(self, **markers: int) -> None:
        for name, value in markers.items():
            setattr(self, name, type('Sym', (), {'value': value})())


def features_at(machine: str, lib) -> set[str]:
    cc = caps.chip_caps(machine, lib)
    return {f for f in caps.FEATURES if getattr(cc, f)}


class TestTableShape(unittest.TestCase):
    def test_markers(self):
        self.assertEqual(caps.CAP_MARKER_BY_CHIP, {
            'esp32c3': 'velxio_cap_c3_intr_status',
            'esp32c6': 'velxio_cap_c6',
            'esp32s3': 'velxio_cap_s3',
        })

    def test_every_row_names_a_known_chip_and_feature(self):
        for chip, feature in caps.FEATURE_MIN_REV:
            self.assertIn(chip, caps.ARCH_BY_CHIP)
            self.assertIn(feature, caps.FEATURES)

    def test_radio(self):
        self.assertEqual(caps.RADIO_MODELLED,
                         {'esp32': True, 'esp32c3': True, 'esp32c6': False, 'esp32s3': False})

    def test_unknown_family(self):
        with self.assertRaises(ValueError):
            caps.caps_for_revision('esp32h2', 1)


class TestMarkerRevision(unittest.TestCase):
    def test_absent_present_and_valued(self):
        self.assertEqual(caps.lib_marker_revision(object(), 'velxio_cap_c6'), 0)
        self.assertEqual(caps.lib_marker_revision(object(), None), 0)

        class _Bare:
            velxio_cap_c6 = object()
        self.assertEqual(caps.lib_marker_revision(_Bare(), 'velxio_cap_c6'), 1)
        self.assertEqual(caps.lib_marker_revision(_Lib(velxio_cap_c6=7), 'velxio_cap_c6'), 7)
        self.assertEqual(caps.lib_marker_revision(_Lib(velxio_cap_c6=0), 'velxio_cap_c6'), 1)


class TestClassic(unittest.TestCase):
    def test_same_on_every_library(self):
        for lib in (object(), _Lib(velxio_cap_xtensa=1), _Lib(velxio_cap_s3=9),
                    _Lib(velxio_cap_c6=99)):
            cc = caps.chip_caps(CLASSIC, lib)
            self.assertEqual((cc.chip, cc.marker, cc.revision), ('esp32', None, 0))
            self.assertEqual(features_at(CLASSIC, lib), {'buses', 'rmt_tx'})

    def test_classic_never_gets_internal_nets(self):
        for rev in range(0, 50):
            cc = caps.caps_for_revision('esp32', rev)
            self.assertFalse(cc.internal_nets)
            # The worker's export gate: classic never calls the net exports.
            self.assertFalse(cc.allows('internal_nets'))
            self.assertFalse(cc.allows('set_apin_mv'))
            self.assertFalse(cc.allows('ledc_waveform'))
        for name in ('esp32', 'esp32-devkit-v1', 'esp32-cam', 'esp32-picsimlab', '', None):
            self.assertFalse(caps.chip_caps(name, _Lib(velxio_cap_c6=99, velxio_cap_s3=99))
                             .internal_nets)

    def test_no_notices(self):
        self.assertIsNone(caps.capability_notice(CLASSIC, object()))
        self.assertIsNone(caps.radio_notice(CLASSIC, True))
        self.assertIsNone(caps.rust_capability_warning(CLASSIC, True, object()))


class TestC3(unittest.TestCase):
    def test_without_the_marker(self):
        cc = caps.chip_caps(C3, object())
        self.assertEqual((cc.marker, cc.revision), ('velxio_cap_c3_intr_status', 0))
        self.assertEqual(features_at(C3, object()), {'ledc_waveform'})

    def test_with_the_marker(self):
        lib = _Lib(velxio_cap_c3_intr_status=1, velxio_cap_c6=8)
        self.assertEqual(features_at(C3, lib), {'ledc_waveform', 'rust_interrupts'})

    def test_never_internal_nets_or_apin_mv(self):
        for rev in range(0, 20):
            cc = caps.caps_for_revision('esp32c3', rev)
            self.assertFalse(cc.internal_nets or cc.set_apin_mv or cc.usj or cc.pin_regs_open_drain)
            self.assertFalse(cc.allows('internal_nets') or cc.allows('set_apin_mv'))
            self.assertTrue(cc.allows('ledc_waveform'))

    def test_notices(self):
        self.assertIsNone(caps.capability_notice(C3, object()))
        self.assertIsNone(caps.radio_notice(C3, True))
        self.assertIn('velxio_cap_c3_intr_status',
                      caps.rust_capability_warning(C3, True, _Lib(velxio_cap_c6=8)))
        self.assertIsNone(caps.rust_capability_warning(C3, True,
                                                       _Lib(velxio_cap_c3_intr_status=1)))


class TestC6(unittest.TestCase):
    # The features each C6 revision has (docs/BUILD-QEMU.md "Local patches").
    EXPECTED = {
        0: set(),
        1: {'usj', 'rust_interrupts'},
        2: {'usj', 'rust_interrupts', 'buses', 'rmt_tx'},
        3: {'usj', 'rust_interrupts', 'buses', 'rmt_tx', 'ledc_waveform'},
        4: {'usj', 'rust_interrupts', 'buses', 'rmt_tx', 'ledc_waveform',
            'pin_regs_open_drain'},
        5: {'usj', 'rust_interrupts', 'buses', 'rmt_tx', 'ledc_waveform',
            'pin_regs_open_drain', 'internal_nets'},
        6: ALL_FEATURES - {'rust_boot'},
        7: ALL_FEATURES - {'rust_boot'},
        8: ALL_FEATURES - {'rust_boot'},
    }

    def test_every_revision(self):
        for rev, want in self.EXPECTED.items():
            lib = _Lib(velxio_cap_c6=rev) if rev else object()
            self.assertEqual(features_at(C6, lib), want, f'revision {rev}')
            self.assertEqual(caps.chip_caps(C6, lib).machine_present, rev >= 1)

    def test_board_names_resolve(self):
        self.assertEqual(caps.chip_caps('xiao-esp32c6', _Lib(velxio_cap_c6=8)).chip, 'esp32c6')

    def test_export_gated_features_are_allowed_at_any_revision(self):
        # The worker's gate for these is the row plus the library's export.
        for rev in range(0, 9):
            cc = caps.caps_for_revision('esp32c6', rev)
            for f in ('ledc_waveform', 'internal_nets', 'set_apin_mv'):
                self.assertTrue(cc.allows(f))

    def test_notices_match_the_worker_wording(self):
        code, text = caps.capability_notice(C6, object())
        self.assertEqual(code, 'c6-no-machine')
        self.assertEqual(text, 'This server\'s QEMU library has no ESP32-C6 machine '
                               '(velxio_cap_c6 missing): the board cannot run here. Rebuild '
                               'libqemu-riscv32 per docs/BUILD-QEMU.md.')
        code, text = caps.capability_notice(C6, _Lib(velxio_cap_c6=1))
        self.assertEqual(code, 'c6-no-buses')
        self.assertEqual(text, 'This server\'s QEMU library is ESP32-C6 revision 1: PWM (LEDC), '
                               'I2C, SPI and RMT/NeoPixel are not modelled, so those parts '
                               'stay still.')
        self.assertIsNone(caps.capability_notice(C6, _Lib(velxio_cap_c6=2)))
        self.assertEqual(caps.radio_notice(C6, True),
                         ('c6-no-radio', 'No radio model on the ESP32-C6: WiFi and BLE are not '
                                         'emulated, so WiFi.begin() and BLE calls will not connect.'))
        self.assertIsNone(caps.radio_notice(C6, False))

    def test_rust_warning(self):
        self.assertEqual(
            caps.rust_capability_warning(C6, True, object()),
            'warning: this libqemu-riscv32 lacks velxio_cap_c6: esp-hal interrupt handlers and '
            'embassy will hang or storm; rebuild it with docs/qemu-patches (docs/BUILD-QEMU.md, '
            '"Local patches")')
        self.assertIsNone(caps.rust_capability_warning(C6, True, _Lib(velxio_cap_c6=1)))
        self.assertIsNone(caps.rust_capability_warning(C6, False, object()))


class TestS3(unittest.TestCase):
    def test_every_revision(self):
        for rev in range(0, 7):
            lib = _Lib(velxio_cap_s3=rev) if rev else object()
            cc = caps.chip_caps(S3, lib)
            self.assertEqual((cc.chip, cc.marker, cc.revision), ('esp32s3', 'velxio_cap_s3', rev))
            want = ({'buses'} | ({'rust_boot'} if rev >= 2 else set())
                    | ({'rust_interrupts'} if rev >= 5 else set()))
            self.assertEqual(features_at(S3, lib), want, f'revision {rev}')
            self.assertFalse(cc.internal_nets or cc.allows('internal_nets'))
            self.assertTrue(cc.machine_present)

    def test_board_names_resolve(self):
        for name in ('xiao-esp32-s3', 'arduino-nano-esp32', 'esp32-s3'):
            self.assertEqual(caps.chip_caps(name, object()).chip, 'esp32s3')

    def test_no_capability_notice(self):
        # The distributed library runs the S3 as before: nothing to badge yet.
        self.assertIsNone(caps.capability_notice(S3, object()))

    def test_new_radio_notice(self):
        code, text = caps.radio_notice(S3, True)
        self.assertEqual(code, 's3-no-radio')
        self.assertIn('No radio model on the ESP32-S3', text)
        self.assertIsNone(caps.radio_notice(S3, False))

    def test_new_rust_warning_at_every_revision(self):
        # 0 and 1: esp-hal hangs in PLL bring-up before main (no I2C analog
        # master, 0047); 2 and 3: it boots but handlers hang (no INTR_STATUS
        # matrix, 0048; no GPIO_STATUS latch, 0049; CPENABLE 0 at reset faults the
        # handler's FP save, 0050); 5: nothing to say.
        msg = caps.rust_capability_warning(S3, True, object())
        self.assertIn('libqemu-xtensa lacks velxio_cap_s3 (needs 2)', msg)
        self.assertIn('hangs in PLL bring-up before main()', msg)
        msg = caps.rust_capability_warning(S3, True, _Lib(velxio_cap_s3=1))
        self.assertIn('velxio_cap_s3 revision 1 (needs 2)', msg)
        self.assertIn('before main()', msg)
        for rev in (2, 3, 4):
            msg = caps.rust_capability_warning(S3, True, _Lib(velxio_cap_s3=rev))
            self.assertIn(f'velxio_cap_s3 revision {rev} (needs 5)', msg)
            self.assertIn('Rust interrupts/embassy need a newer QEMU library on this server', msg)
            self.assertNotIn('before main()', msg)
        self.assertIsNone(caps.rust_capability_warning(S3, True, _Lib(velxio_cap_s3=5)))
        for rev in (0, 1, 2, 3, 4, 5):
            lib = _Lib(velxio_cap_s3=rev) if rev else object()
            self.assertIsNone(caps.rust_capability_warning(S3, False, lib))

    def test_c3_c6_have_no_boot_row(self):
        for chip in ('esp32', 'esp32c3', 'esp32c6'):
            self.assertNotIn((chip, 'rust_boot'), caps.FEATURE_MIN_REV)


class TestWorkerUsesTheTable(unittest.TestCase):
    def test_worker_views(self):
        self.assertEqual(w.C6_CAP, 'velxio_cap_c6')
        self.assertEqual(w.C3_INTR_STATUS_CAP, 'velxio_cap_c3_intr_status')
        self.assertEqual(w.C6_BUS_REVISION, 2)
        self.assertIs(w.rust_capability_warning, caps.rust_capability_warning)
        self.assertIn('velxio_cap_s3', w.rust_capability_warning(S3, True, object()))
        self.assertEqual(w.radio_notice(S3, True)[0], 's3-no-radio')
        # The C6-only wrappers stay C6-only.
        self.assertIsNone(w.c6_radio_notice(S3, True))
        self.assertIsNone(w.c6_rust_capability_warning(S3, True, object()))

    def test_main_reads_caps_for_every_gate(self):
        import inspect
        src = inspect.getsource(w.main)
        self.assertIn('caps = chip_caps(machine, lib)', src)
        for gate in ('caps.pin_regs_open_drain', "caps.allows('ledc_waveform')",
                     "caps.allows('internal_nets')", "caps.allows('set_apin_mv')"):
            self.assertIn(gate, src)
        self.assertNotIn("chip_family(machine) != 'esp32c3' and", src)
        self.assertIn('radio_notice(machine, wifi_enabled)', src)

    def test_pin_regs_index(self):
        from app.services import esp32_signals as sig
        self.assertEqual(sig.PIN_REGS_INTERNAL_BY_CHIP, {'esp32-c6': 9})


class TestCapabilityDocument(unittest.TestCase):
    def test_symbols_come_from_the_table(self):
        self.assertEqual(qc.CAP_SYMBOLS, {
            'xtensa': ('velxio_cap_xtensa', 'velxio_cap_s3'),
            'riscv32': ('velxio_cap_c3_intr_status', 'velxio_cap_c6'),
        })

    def test_machines(self):
        self.assertEqual(qc._MACHINES, {
            'esp32-picsimlab': ('xtensa', 'esp32-v3-rom.bin'),
            'esp32s3-picsimlab': ('xtensa', 'esp32s3_rev0_rom.bin'),
            'esp32c3-picsimlab': ('riscv32', 'esp32c3-rom.bin'),
            'esp32c6-picsimlab': ('riscv32', 'esp32c6-rom.bin'),
        })
        self.assertEqual((qc.C6_BUS_REVISION, qc.C6_LEDC_WAVEFORM_REVISION), (2, 3))


if __name__ == '__main__':
    unittest.main()
