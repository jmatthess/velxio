"""
esp32_caps.py: what each ESP32 chip can do on the QEMU library it runs on.

Velxio's QEMU libraries say what they carry through integer markers they
export (`const int velxio_cap_*`). Each chip reads one marker, whose value is
that chip's revision: the C6 marker counts docs/qemu-patches, 0 means the
marker is absent. Every feature the worker or the capability document gates on
is one row of FEATURE_MIN_REV:

    FEATURE_MIN_REV[(chip, feature)] = the lowest marker revision that has it

A missing row means the chip does not have the feature on any library this
server knows. A row with revision 0 means the chip has it on any library, and
only the export's presence (the worker's getattr) decides.

Features that arrive as a library export (ledc_waveform, internal_nets,
set_apin_mv) are gated in the worker by `ChipCaps.allows(feature)` and the
export itself: the row says which chips may use the export, and the export is
the authority on whether this library has it (a library has the export
exactly from the row's revision). The revision fields (`caps.internal_nets`
...) are what the capability document and the notices report. This one table
replaces the C6-only special cases the worker used to carry (review of the
S3 parity plan, Phase 1), so the ESP32-S3 can join as rows, not branches.

Features:
  buses               LEDC, I2C, SPI and RMT models, so PWM, Wire, SPI and
                      WS2812 reach the tab
  ledc_waveform       qemu_picsimlab_set_ledc_waveform_pads: the LEDC drives
                      a netted pad in virtual time
  internal_nets       qemu_picsimlab_set_internal_nets: same-board nets inside
                      QEMU, in guest time (never on the classic ESP32 or C3)
  pin_regs_open_drain get_internals(PIN_REGS_INTERNAL_BY_CHIP): GPIO_PINn per
                      pad, for open-drain nets
  set_apin_mv         qemu_picsimlab_set_apin_mv: a pad voltage through the
                      ADC's attenuation and calibration
  usj                 the USB Serial/JTAG console on UART id 0x10
  rmt_tx, rmt_rx      the RMT transmit and receive channels
  rust_boot           an esp-hal image reaches main() (the S3 needs the I2C
                      analog master: PLL bring-up polls BBPLL_CAL_DONE)
  rust_interrupts     esp-hal interrupt handlers and embassy dispatch (the
                      interrupt matrix reports INTR_STATUS)

Pure data and functions: no QEMU, no ctypes library loaded here. The worker
and qemu_capabilities.py both read it.
"""
from __future__ import annotations

import ctypes
import dataclasses

try:
    from app.services.esp32_signals import CHIP_FAMILIES, chip_family
except ImportError:
    # Loaded by file path from a worker run outside the app package: the
    # worker has put esp32_signals in sys.modules first.
    from esp32_signals import CHIP_FAMILIES, chip_family  # type: ignore[no-redef]

# chip family -> the marker that carries its revision. The classic ESP32 has
# none: it runs on the distributed xtensa library as it is.
CAP_MARKER_BY_CHIP: dict[str, str] = {
    'esp32c3': 'velxio_cap_c3_intr_status',
    'esp32c6': 'velxio_cap_c6',
    'esp32s3': 'velxio_cap_s3',
}

# chip family -> the libqemu it runs on ('xtensa' -> libqemu-xtensa).
ARCH_BY_CHIP: dict[str, str] = {
    'esp32': 'xtensa',
    'esp32s3': 'xtensa',
    'esp32c3': 'riscv32',
    'esp32c6': 'riscv32',
}

# Markers a library exports for itself rather than for one chip.
LIB_MARKERS_BY_ARCH: dict[str, tuple[str, ...]] = {
    'xtensa': ('velxio_cap_xtensa',),
    'riscv32': (),
}

# chip family -> (QEMU machine, ROM file next to the library).
MACHINE_BY_CHIP: dict[str, tuple[str, str]] = {
    'esp32': ('esp32-picsimlab', 'esp32-v3-rom.bin'),
    'esp32s3': ('esp32s3-picsimlab', 'esp32s3_rev0_rom.bin'),
    'esp32c3': ('esp32c3-picsimlab', 'esp32c3-rom.bin'),
    'esp32c6': ('esp32c6-picsimlab', 'esp32c6-rom.bin'),
}

# Chips whose machine exists only in a library carrying their marker: below
# this revision QEMU refuses -M. The C6 machine is Velxio's (0010).
MACHINE_MIN_REV: dict[str, int] = {
    'esp32c6': 1,
}

# Chips whose radio QEMU models (wifi_nic_arg attaches a NIC). The C6 and S3
# machines have none: a WiFi sketch boots, but WiFi.begin() never connects.
RADIO_MODELLED: dict[str, bool] = {
    'esp32': True,
    'esp32c3': True,
    'esp32c6': False,
    'esp32s3': False,
}

# Names the user reads, and the short tag notice codes start with.
CHIP_LABEL: dict[str, str] = {
    'esp32': 'ESP32',
    'esp32s3': 'ESP32-S3',
    'esp32c3': 'ESP32-C3',
    'esp32c6': 'ESP32-C6',
}
CHIP_TAG: dict[str, str] = {
    'esp32': 'esp32',
    'esp32s3': 's3',
    'esp32c3': 'c3',
    'esp32c6': 'c6',
}

FEATURES: tuple[str, ...] = (
    'buses', 'ledc_waveform', 'internal_nets', 'pin_regs_open_drain',
    'set_apin_mv', 'usj', 'rmt_tx', 'rmt_rx', 'rust_boot', 'rust_interrupts',
)

# (chip, feature) -> minimum marker revision; see the module docstring.
# C6 revisions from docs/BUILD-QEMU.md "Local patches": 1 = machine,
# interrupts, USB Serial/JTAG (0010); 2 = LEDC, I2C, SPI, RMT TX (0014);
# 3 = LEDC pad waveform (0015); 4 = GPIO_PINn internals (0025); 5 = PCNT and
# internal nets (0026); 6 = RMT RX and pad waveform (0027), ADC mV (0030).
# S3 revisions (docs/qemu-patches, xtensa series): 1 = the bare marker, with
# velxio_cap_xtensa = 1 (0046); 2 = the S3 I2C analog master (0047), without
# which esp-hal hangs in PLL bring-up polling BBPLL_CAL_DONE at 0x6000E040 and
# a Rust image never reaches main; 3 = the interrupt matrix with OR'd CPU lines
# and PRO_/APP_INTR_STATUS_0..3 (0048); 4 = GPIO_STATUS latching as the
# hardware does (0049), which esp-hal GPIO handlers need: on 3 alone a GPIO
# #[handler] still livelocks; 5 = CPENABLE 0xff at core reset like the
# silicon (0050): below it the handler's FP context save (rur.fcr) faults
# into endless double exceptions. Its other features join as the xtensa
# series lands them. The C3 and C6 boot esp-hal on any library that runs them,
# so they have no rust_boot row.
FEATURE_MIN_REV: dict[tuple[str, str], int] = {
    # Classic ESP32: the distributed library's own models.
    ('esp32', 'buses'): 0,
    ('esp32', 'rmt_tx'): 0,
    # ESP32-S3.
    ('esp32s3', 'buses'): 0,
    ('esp32s3', 'rust_boot'): 2,
    ('esp32s3', 'rust_interrupts'): 5,
    # ESP32-C3: the waveform export is shared with the C6 in libqemu-riscv32
    # and used on the C3 whenever it is there.
    ('esp32c3', 'ledc_waveform'): 0,
    ('esp32c3', 'rust_interrupts'): 1,
    # ESP32-C6.
    ('esp32c6', 'usj'): 1,
    ('esp32c6', 'rust_interrupts'): 1,
    ('esp32c6', 'buses'): 2,
    ('esp32c6', 'rmt_tx'): 2,
    ('esp32c6', 'ledc_waveform'): 3,
    ('esp32c6', 'pin_regs_open_drain'): 4,
    ('esp32c6', 'internal_nets'): 5,
    ('esp32c6', 'rmt_rx'): 6,
    ('esp32c6', 'set_apin_mv'): 6,
}


def lib_marker_revision(lib, marker: str | None) -> int:
    """The marker's value in `lib`: 0 when absent (or no marker), 1 when
    present but unreadable (a stand-in object rather than a loaded library)."""
    if not marker:
        return 0
    try:
        sym = getattr(lib, marker)
    except AttributeError:
        return 0
    try:
        return int(ctypes.c_int.in_dll(lib, marker).value)
    except (TypeError, ValueError, AttributeError):
        value = getattr(sym, 'value', 1)
        return value if isinstance(value, int) and value > 0 else 1


def has_feature(chip: str, feature: str, revision: int) -> bool:
    """True when `chip` at marker `revision` has `feature`."""
    need = FEATURE_MIN_REV.get((chip, feature))
    return need is not None and revision >= need


@dataclasses.dataclass(frozen=True)
class ChipCaps:
    """One chip on one library. `revision` is its marker's value (0 absent)."""
    chip: str
    marker: str | None
    revision: int
    buses: bool
    ledc_waveform: bool
    internal_nets: bool
    pin_regs_open_drain: bool
    set_apin_mv: bool
    usj: bool
    rmt_tx: bool
    rmt_rx: bool
    rust_boot: bool
    rust_interrupts: bool

    def allows(self, feature: str) -> bool:
        """True when this chip may use `feature` at some library revision:
        the gate for features whose library export decides the rest."""
        return (self.chip, feature) in FEATURE_MIN_REV

    @property
    def label(self) -> str:
        return CHIP_LABEL[self.chip]

    @property
    def arch(self) -> str:
        return ARCH_BY_CHIP[self.chip]

    @property
    def machine_present(self) -> bool:
        """False when the library cannot have this chip's machine at all."""
        return self.revision >= MACHINE_MIN_REV.get(self.chip, 0)

    @property
    def radio(self) -> bool:
        return RADIO_MODELLED[self.chip]


def caps_for_revision(chip: str, revision: int) -> ChipCaps:
    """ChipCaps for a chip family at a known marker revision."""
    if chip not in CHIP_FAMILIES:
        raise ValueError(f'unknown chip family {chip!r}')
    return ChipCaps(chip=chip, marker=CAP_MARKER_BY_CHIP.get(chip), revision=revision,
                    **{f: has_feature(chip, f, revision) for f in FEATURES})


def chip_caps(machine: str | None, lib) -> ChipCaps:
    """What `machine` (a machine, board kind, chip name or FQBN) can do on the
    loaded library `lib` (a ctypes CDLL, or any object with marker attributes)."""
    chip = chip_family(machine)
    return caps_for_revision(chip, lib_marker_revision(lib, CAP_MARKER_BY_CHIP.get(chip)))


def cap_symbols_by_arch() -> dict[str, tuple[str, ...]]:
    """arch -> every marker its library may export: its own, then each chip's
    in CHIP_FAMILIES order."""
    out: dict[str, tuple[str, ...]] = {}
    for arch, own in LIB_MARKERS_BY_ARCH.items():
        chips = tuple(CAP_MARKER_BY_CHIP[c] for c in CHIP_FAMILIES
                      if ARCH_BY_CHIP[c] == arch and c in CAP_MARKER_BY_CHIP)
        out[arch] = own + chips
    return out


# ── What the user is told ─────────────────────────────────────────────────

def capability_notice(machine: str | None, lib) -> tuple[str, str] | None:
    """(code, text) for a run on a library that cannot run this chip fully,
    else None. Only chips whose machine needs a marker are judged."""
    caps = chip_caps(machine, lib)
    if caps.chip not in MACHINE_MIN_REV:
        return None
    tag, arch = CHIP_TAG[caps.chip], caps.arch
    if not caps.machine_present:
        return (f'{tag}-no-machine',
                f'This server\'s QEMU library has no {caps.label} machine ({caps.marker} missing): '
                f'the board cannot run here. Rebuild libqemu-{arch} per docs/BUILD-QEMU.md.')
    if not caps.buses:
        return (f'{tag}-no-buses',
                f'This server\'s QEMU library is {caps.label} revision {caps.revision}: PWM (LEDC), '
                'I2C, SPI and RMT/NeoPixel are not modelled, so those parts stay still.')
    return None


def radio_notice(machine: str | None, wifi_enabled: bool) -> tuple[str, str] | None:
    """(code, text) when a WiFi/BLE sketch runs on a chip with no radio model."""
    if not wifi_enabled:
        return None
    chip = chip_family(machine)
    if RADIO_MODELLED[chip]:
        return None
    return (f'{CHIP_TAG[chip]}-no-radio',
            f'No radio model on the {CHIP_LABEL[chip]}: WiFi and BLE are not emulated, so '
            'WiFi.begin() and BLE calls will not connect.')


def rust_capability_warning(machine: str | None, firmware_is_rust: bool, lib) -> str | None:
    """One-line warning for a Rust run on a library that cannot boot esp-hal
    (no rust_boot) or whose interrupt matrix cannot dispatch esp-hal handlers
    (no rust_interrupts) for this chip, else None."""
    if not firmware_is_rust:
        return None
    caps = chip_caps(machine, lib)
    have = (f'lacks {caps.marker}' if caps.revision == 0
            else f'is {caps.marker} revision {caps.revision}')
    boot_need = FEATURE_MIN_REV.get((caps.chip, 'rust_boot'))
    if boot_need is not None and not caps.rust_boot:
        return (f'warning: this libqemu-{caps.arch} {have} (needs {boot_need}): esp-hal hangs '
                f'in PLL bring-up before main() on the {caps.label}, so a Rust image prints '
                'nothing; Rust needs a newer QEMU library on this server')
    need = FEATURE_MIN_REV.get((caps.chip, 'rust_interrupts'))
    if need is None or caps.rust_interrupts:
        return None
    arch = caps.arch
    if arch == 'riscv32':
        # The C3/C6 wording, which their gates and the tab already match.
        return ('warning: this libqemu-riscv32 lacks ' + caps.marker + ': esp-hal '
                'interrupt handlers and embassy will hang or storm; rebuild it with '
                'docs/qemu-patches (docs/BUILD-QEMU.md, "Local patches")')
    return (f'warning: this libqemu-{arch} {have} (needs {need}): Rust interrupts/embassy need a newer '
            f'QEMU library on this server, so esp-hal interrupt handlers on the '
            f'{caps.label} will hang')
