"""ESP32 GPIO Matrix output signal source IDs.

Lifted from the ESP32 Technical Reference Manual (Espressif ESP32 TRM
section 4.11, "IO_MUX and GPIO Matrix"). Each output GPIO has a
configuration register `GPIO_FUNCx_OUT_SEL_CFG_REG[x]` whose low 9
bits (`FUNCx_OUT_SEL`) select one of 256 internal peripheral signals
to drive the pin. The constants below name the signals that velxio
actually emulates today; add more here when a new peripheral wants
to participate in the SignalRouter.

The signal ID range mirrors the QEMU plugin's interpretation of
`gpio_out_sel`; the existing worker code at
`esp32_worker.py:_refresh_ledc_gpio_map` already reads these values
out of the matrix via `qemu_picsimlab_get_internals(2)`.
"""

from __future__ import annotations


# ── Chip family ───────────────────────────────────────────────────────────
# One switch for every chip-dependent decision the backend makes. It takes a
# QEMU machine name ('esp32c6-picsimlab') or a board type the frontend sends
# ('esp32-c6', 'xiao-esp32c6', 'xiao-esp32-c3') and answers one of four
# families. It replaced substring tests like `'c3' in machine`, which an
# `esp32c6-picsimlab` failed silently and fell through to the classic ESP32
# (40 GPIOs, an Xtensa radio, the classic signal numbers).
CHIP_FAMILIES = ('esp32', 'esp32s3', 'esp32c3', 'esp32c6')


class UnknownChipError(ValueError):
    """A name that is an ESP chip Velxio does not emulate (an H2, a C5, a P4,
    a C61, an S2...). Raised rather than answered with the nearest family:
    an ESP32-C61 is not a C6 and an H2 is not a classic ESP32."""


# Every spelling the backend is handed, after lower-casing and dropping '-'
# and '_': the QEMU machine names, the chip names, Velxio's board kinds (the
# frontend's BoardKind for every QEMU-backed ESP32 board) and the board ids of
# the FQBNs those boards compile with (esp32:esp32:<id>). Exact keys: a
# substring test is how 'esp32c61' read as a C6 and 'esp32h2' as the classic.
_FAMILY_BY_NAME = {
    # QEMU machines (esp32_lib_manager._MACHINE)
    'esp32picsimlab': 'esp32',
    'esp32s3picsimlab': 'esp32s3',
    'esp32c3picsimlab': 'esp32c3',
    'esp32c6picsimlab': 'esp32c6',
    # chip names / toQemuBoardType
    'esp32': 'esp32',
    'esp32s3': 'esp32s3',
    'esp32c3': 'esp32c3',
    'esp32c6': 'esp32c6',
    # board kinds (frontend/src/types/board.ts)
    'esp32devkitcv4': 'esp32',
    'esp32cam': 'esp32',
    'wemoslolin32lite': 'esp32',
    'xiaoesp32s3': 'esp32s3',
    'arduinonanoesp32': 'esp32s3',
    'xiaoesp32c3': 'esp32c3',
    'aitewinrobotesp32c3supermini': 'esp32c3',
    'xiaoc3': 'esp32c3',
    'c3supermini': 'esp32c3',
    'xiaoesp32c6': 'esp32c6',
    # FQBN board ids (esp32:esp32:<id>)
    'esp32dev': 'esp32',
    'esp32wrover': 'esp32',
    'nanonora': 'esp32s3',
    'esp32s3devkitc1': 'esp32s3',
    'esp32c3devkitm1': 'esp32c3',
    'esp32c6devkitc1': 'esp32c6',
}

# ESP chips that exist but are not emulated: a name carrying one of these is
# refused, never mapped to a neighbour.
_UNSUPPORTED_CHIPS = ('esp32c61', 'esp32c5', 'esp32c2', 'esp32h2', 'esp32h4', 'esp32p4',
                      'esp32s2', 'esp8266')

_warned_unknown: set = set()


def _family_key(name: str) -> str:
    key = name.strip().lower()
    if key.count(':') >= 2:            # an FQBN: vendor:arch:board[:options]
        key = key.split(':')[2]
    return key.replace('-', '').replace('_', '')


def chip_family(machine: str | None) -> str:
    """'esp32' | 'esp32s3' | 'esp32c3' | 'esp32c6' for a machine name, a board
    kind, a chip name or an FQBN.

    Empty or None is the classic ESP32 (the backend's default board). A name
    naming an ESP chip Velxio does not emulate raises UnknownChipError. Any
    other unknown name (an overlay's own board kind) is logged once and taken
    as the classic ESP32, which is what such a board ran as before.
    """
    if not machine:
        return 'esp32'
    key = _family_key(machine)
    fam = _FAMILY_BY_NAME.get(key)
    if fam is not None:
        return fam
    for chip in _UNSUPPORTED_CHIPS:
        if chip in key:
            raise UnknownChipError(f'{machine!r} is an {chip.upper()}, which Velxio does not emulate')
    if key not in _warned_unknown:
        _warned_unknown.add(key)
        import logging
        logging.getLogger(__name__).warning(
            'chip_family: unknown machine/board %r, taken as the classic ESP32', machine)
    return 'esp32'


# The UART id QEMU's C6 machine reports for the USB Serial/JTAG controller:
# picsimlab_uart_tx_event(0x10, byte) for TX, qemu_picsimlab_uart_receive(0x10,
# ...) for RX. It is the board's main console when the sketch prints through
# HWCDC (`Serial` on an XIAO_ESP32C6) but it has no pad: its bytes go to the
# serial monitor only, never to the UART0 TX pad or a chip on the UART table.
# The one backend definition (the worker and the lib manager import it).
USJ_UART_ID = 0x10

# GPIO pads per family: the identity pinmap's length (what picsimlab_wire_gpio
# iterates) and the length of the GPIO matrix's FUNC_OUT_SEL table. Classic
# ESP32 GPIO0-39, S3 GPIO0-48 (bank-1 named outputs in the widened esp32_gpio
# model), C3 GPIO0-21, C6 GPIO0-30.
GPIO_COUNT_BY_FAMILY = {'esp32': 40, 'esp32s3': 49, 'esp32c3': 22, 'esp32c6': 31}

# RTC-capable pads whose pull lives in the RTC_IO block rather than IO_MUX, per
# family: GPIO -> (rtcio word index, RUE bit, RDE bit), from the classic ESP32's
# rtc_gpio_desc table (TOUCH_PADn / PDAC / XTAL_32K pads). Only the classic
# machine exposes RTC_IO (get_internals(10)); the S3, C3 and C6 machines model
# no RTC_IO block of that shape (the C6's LP IO pulls are not modelled), so
# their rows are empty and the worker does not ask.
RTC_PULL_MAP_BY_FAMILY = {
    'esp32': {
        0: (0x98 >> 2, 27, 28), 2: (0x9c >> 2, 27, 28), 4: (0x94 >> 2, 27, 28),
        12: (0xa8 >> 2, 27, 28), 13: (0xa4 >> 2, 27, 28), 14: (0xac >> 2, 27, 28),
        15: (0xa0 >> 2, 27, 28), 25: (0x84 >> 2, 27, 28), 26: (0x88 >> 2, 27, 28),
        27: (0xb0 >> 2, 27, 28), 32: (0x8c >> 2, 22, 23), 33: (0x8c >> 2, 27, 28),
    },
    'esp32s3': {},
    'esp32c3': {},
    'esp32c6': {},
}


# The *_BY_CHIP tables below are keyed by the board-type spelling.
_TABLE_KEY = {
    'esp32': 'esp32',
    'esp32s3': 'esp32-s3',
    'esp32c3': 'esp32-c3',
    'esp32c6': 'esp32-c6',
}


def _chip_of(machine: str) -> str:
    """The *_BY_CHIP table key for a machine string."""
    return _TABLE_KEY[chip_family(machine)]


# ── LEDC (PWM peripheral) ─────────────────────────────────────────────────
# Per ESP32 Technical Reference Manual section 4.11, Table 4-3 (GPIO
# Matrix output signals):
#   71-78 → LEDC_HS_SIG_OUT[0..7]  (high-speed channels 0-7)
#   79-86 → LEDC_LS_SIG_OUT[0..7]  (low-speed  channels 0-7)
#
# The legacy worker code at esp32_worker.py:426 used the off-by-one
# range 72-87; that masked itself because the channel index encoded in
# the 0x5000 duty callback (0..15) was internally consistent with the
# bogus signal-id math, so single-servo demos still appeared to work.
# Multi-servo projects (e.g. solar-tracker, project 5218f9e3) exposed
# the bug — `ledcAttachPin(13, 0)` actually writes signal 71 to
# gpio_out_sel[13], which the off-by-one scan REJECTED, so channel 0
# resolved to GPIO 12 (the next servo's pin, whose signal 72 WAS in
# range and was misinterpreted as channel 0).
SIG_LEDC_HS_CH0_OUT_IDX = 71  # add N for HS channel N (0..7)
SIG_LEDC_HS_CH_LAST     = 78
SIG_LEDC_LS_CH0_OUT_IDX = 79  # add N for LS channel N (0..7)
SIG_LEDC_LS_CH_LAST     = 86


# RMT_SIG_OUT0_IDX per chip, read from the IDF headers shipped in this image
# (components/soc/<chip>/include/soc/gpio_sig_map.h). Add the RMT TX channel
# number to get the signal a GPIO must carry for that channel to reach the pad.
#
# Needed because the WS2812 frames the RMT decoder produces are useless to the
# frontend without the GPIO they went out on: a NeoPixel PART on the canvas is
# keyed by its DIN pin, and an RMT channel number cannot reach one.
RMT_SIG_OUT0_IDX_BY_CHIP = {
    'esp32': 87,
    'esp32-s3': 81,
    'esp32-c3': 51,
    'esp32-c6': 71,
}


def rmt_signal_base(machine: str) -> int | None:
    """The chip's RMT_SIG_OUT0_IDX, from a machine string like 'esp32-s3'."""
    if not machine:
        return None
    return RMT_SIG_OUT0_IDX_BY_CHIP[_chip_of(machine)]


# I2CEXTn_SDA_OUT_IDX per chip, by controller (ESP-IDF
# components/soc/<chip>/include/soc/gpio_sig_map.h). The worker reads which
# controller a pad carries off the matrix, because on these chips any GPIO can
# be SDA: `Wire1.begin(25, 26)` is the whole of Wire1's pin assignment, and the
# tab has no table that could say it (project board-buses-2026-09, F5).
# The C6's LP_I2C is on the LP IO pads, not the GPIO matrix, so it has no
# entry: only the HP controller I2CEXT0 can be routed to any pad.
I2C_SDA_OUT_IDX_BY_CHIP = {
    'esp32': {30: 0, 96: 1},
    'esp32-s3': {90: 0, 92: 1},
    'esp32-c3': {54: 0},
    'esp32-c6': {46: 0},
}

def i2c_sda_signals(machine: str) -> dict[int, int]:
    """Matrix signal id -> I2C controller, for the chip a machine string names."""
    if not machine:
        return {}
    return I2C_SDA_OUT_IDX_BY_CHIP[_chip_of(machine)]


def ledc_signal_for_channel(channel: int) -> int:
    """Map a velxio-style unified LEDC channel index (0..15) to its
    GPIO Matrix signal source id.

    The ESP32 LEDC hardware has two channel groups: 8 high-speed (HS)
    and 8 low-speed (LS). velxio unifies them into a single 0..15
    space where ch 0-7 = HS, ch 8-15 = LS (matches the encoding the
    QEMU plugin emits on the 0x5000 duty callback).
    """
    if not 0 <= channel < 16:
        raise ValueError(f"ledc channel out of range: {channel}")
    if channel < 8:
        return SIG_LEDC_HS_CH0_OUT_IDX + channel
    return SIG_LEDC_LS_CH0_OUT_IDX + (channel - 8)


def channel_for_ledc_signal(signal_id: int) -> int | None:
    """Inverse of :func:`ledc_signal_for_channel`.  Returns None when
    the signal id is not an LEDC channel."""
    if SIG_LEDC_HS_CH0_OUT_IDX <= signal_id <= SIG_LEDC_HS_CH_LAST:
        return signal_id - SIG_LEDC_HS_CH0_OUT_IDX
    if SIG_LEDC_LS_CH0_OUT_IDX <= signal_id <= SIG_LEDC_LS_CH_LAST:
        return 8 + (signal_id - SIG_LEDC_LS_CH0_OUT_IDX)
    return None


# LEDC output signals per chip, signal id -> velxio's unified LEDC channel
# (the 0..15 space of ledc_signal_for_channel: HS 0-7, LS 8-15 on the classic
# ESP32; the newer chips have one low-speed group, numbered 0..N-1 here, which
# is the channel the QEMU LEDC duty callback reports for them; ledc_route_signal
# applies these rows to every chip but the classic one). From the IDF
# gpio_sig_map.h headers: classic LEDC_HS_SIG_OUT0-7 = 71-78 and
# LEDC_LS_SIG_OUT0-7 = 79-86; S3 LEDC_LS_SIG_OUT0-7 = 73-80; C3
# LEDC_LS_SIG_OUT0-5 = 45-50; C6 LEDC_LS_SIG_OUT0-5 = 0-5.
LEDC_SIG_OUT_IDX_BY_CHIP = {
    'esp32': {**{71 + n: n for n in range(8)}, **{79 + n: 8 + n for n in range(8)}},
    # The S3 has 8 LS channels (73-80), but its QEMU machine instantiates the
    # C3 LEDC model, which has 6: channels 6-7 (signals 79-80) are mapped for
    # completeness and never receive a duty.
    'esp32-s3': {73 + n: n for n in range(8)},
    'esp32-c3': {45 + n: n for n in range(6)},
    'esp32-c6': {n: n for n in range(6)},
}


def ledc_route_signal(machine: str, signal_id: int) -> int | None:
    """The signal id to put in the SignalRouter for a pad carrying `signal_id`,
    or None when that signal is not an LEDC output.

    The router and the frontend's mirror speak one numbering, the classic
    ESP32's (ledc_signal_for_channel), and the 0x5000 duty IRQ names the
    chip's own LEDC channel. So on every chip but the classic one the pad's
    signal is looked up in that chip's row of LEDC_SIG_OUT_IDX_BY_CHIP and
    translated to the classic id of its channel:

      - C6: LEDC_LS_SIG_OUT0-5 = 0-5; its 71 is RMT_SIG_OUT0.
      - S3: LEDC_LS_SIG_OUT0-7 = 73-80. The classic window used to read
        ledcAttach's channel 0 (signal 73) as HS channel 2, so its duty landed
        on no pad; 71/72 (SPI3_CS0/1) and 81 (RMT_SIG_OUT0) were misread too.
      - C3: LEDC_LS_SIG_OUT0-5 = 45-50, outside the classic window, so no pad
        was ever routed; its 71-73 (FSPICS3-5) were misread as LEDC.

    The classic ESP32 keeps the window, which is its own table (71-86).
    """
    fam = chip_family(machine)
    if fam == 'esp32':
        if SIG_LEDC_HS_CH0_OUT_IDX <= signal_id <= SIG_LEDC_LS_CH_LAST:
            return signal_id
        return None
    ch = LEDC_SIG_OUT_IDX_BY_CHIP[_TABLE_KEY[fam]].get(signal_id)
    return None if ch is None else ledc_signal_for_channel(ch)


# Length of the float duty table libqemu exposes as get_internals(6)
# (LEDC_CHANNEL_DUTY), per chip. The classic model (hw/misc/esp32_ledc.c) has
# float duty[16]; the C3 model, which the S3 machine also instantiates
# (esp32c3_ledc.h), has float duty[6], and what follows it in the device state
# is NOT duty: reading 16 floats there produced ledc_duty events like
# {"channel": 7, "duty_pct": 1.7e+17} on a C3 sketch with no PWM at all. The C6
# model (esp32c6_ledc.h) pads its table to 16 slots, zeros past channel 5.
LEDC_DUTY_SLOTS_BY_CHIP = {
    'esp32': 16,
    'esp32-s3': 6,
    'esp32-c3': 6,
    'esp32-c6': 16,
}


def ledc_duty_slots(machine: str) -> int:
    """How many floats of the LEDC duty table may be read on this chip."""
    return LEDC_DUTY_SLOTS_BY_CHIP[_chip_of(machine or '')]


# The FUNC_OUT_SEL field of GPIO_FUNCn_OUT_SEL_CFG_REG, per chip. A raw
# register value carries more than the signal: on the C6 OUT_SEL is [7:0],
# OUT_INV_SEL bit 8 and OEN_SEL bit 9, and IDF sets OEN_SEL, so a pad the
# guest routes to plain GPIO reads 0x280, not 0x80 (SIG_GPIO_OUT_IDX 128).
# The classic ESP32 and the S3 have a 9-bit field (SIG_GPIO_OUT_IDX 256). The
# C3's real field is 8 bits too, but the worker has always masked it with
# 0x1FF; that is kept until the C3 is retested.
OUT_SEL_MASK_BY_CHIP = {
    'esp32': 0x1FF,
    'esp32-s3': 0x1FF,
    'esp32-c3': 0x1FF,
    'esp32-c6': 0xFF,
}

# SIG_GPIO_OUT_IDX: "this pad is a plain GPIO", after the mask above.
SIG_GPIO_OUT_IDX_BY_CHIP = {
    'esp32': 256,
    'esp32-s3': 256,
    'esp32-c3': 128,
    'esp32-c6': 128,
}


def sig_gpio_out_idx(machine: str) -> int:
    """SIG_GPIO_OUT_IDX ("plain GPIO") of a masked FUNC_OUT_SEL on this chip."""
    return SIG_GPIO_OUT_IDX_BY_CHIP[_chip_of(machine or '')]


def out_sel_mask(machine: str) -> int:
    """The FUNC_OUT_SEL mask for a raw gpio_out_sel value on this chip."""
    return OUT_SEL_MASK_BY_CHIP[_chip_of(machine or '')]


# ── Sentinel for "GPIO not routed to any peripheral" ──────────────────────
# When `gpio_out_sel[N]` carries this value the pin is driven by
# normal GPIO output (the value in the GPIO_OUT_REG bit N), not a
# peripheral signal.
SIG_GPIO_DIRECT_OUT_IDX = 256


__all__ = [
    "SIG_LEDC_HS_CH0_OUT_IDX",
    "SIG_LEDC_HS_CH_LAST",
    "SIG_LEDC_LS_CH0_OUT_IDX",
    "SIG_LEDC_LS_CH_LAST",
    "SIG_GPIO_DIRECT_OUT_IDX",
    "CHIP_FAMILIES",
    "chip_family",
    "UnknownChipError",
    "RMT_SIG_OUT0_IDX_BY_CHIP",
    "LEDC_SIG_OUT_IDX_BY_CHIP",
    "ledc_route_signal",
    "LEDC_DUTY_SLOTS_BY_CHIP",
    "ledc_duty_slots",
    "OUT_SEL_MASK_BY_CHIP",
    "SIG_GPIO_OUT_IDX_BY_CHIP",
    "out_sel_mask",
    "rmt_signal_base",
    "ledc_signal_for_channel",
    "channel_for_ledc_signal",
]


# UnTXD_OUT_IDX per chip, by controller (the same gpio_sig_map.h files). The
# worker reads which UART a pad carries off the matrix so a chip's RX leg,
# wired to the pad the guest transmits on, follows a `Serial1.begin(9600,
# SERIAL_8N1, 16, 17)` that moved the port (project board-buses-2026-09, F6).
# Only the TX signals: a pad's input select (UnRXD_IN) is not in gpio_out_sel.
# The C6 numbers equal the C3's (U0TXD 6, U1TXD 9) by the headers, not by
# copying. The C6's LP_UART lives on the LP IO pads and its USB-Serial-JTAG has
# no matrix signal at all, so neither has an entry.
UART_TX_OUT_IDX_BY_CHIP = {
    'esp32': {14: 0, 17: 1, 198: 2},
    'esp32-s3': {12: 0, 15: 1, 18: 2},
    'esp32-c3': {6: 0, 9: 1},
    'esp32-c6': {6: 0, 9: 1},
}

# UnRXD_IN_IDX per chip, by controller. An INPUT signal: it selects which pad
# feeds the UART (GPIO_FUNCn_IN_SEL_CFG), which gpio_out_sel does not carry,
# so nothing reads it yet. Recorded so each chip row is complete.
UART_RX_IN_IDX_BY_CHIP = {
    'esp32': {14: 0, 17: 1, 198: 2},
    'esp32-s3': {12: 0, 15: 1, 18: 2},
    'esp32-c3': {6: 0, 9: 1},
    'esp32-c6': {6: 0, 9: 1},
}


def uart_rx_signals(machine: str) -> dict[int, int]:
    """Matrix RX input signal id -> UART controller, for a machine string."""
    if not machine:
        return {}
    return UART_RX_IN_IDX_BY_CHIP[_chip_of(machine)]


# GPIO_FUNCn_IN_SEL_CFG_REG per chip, the word get_internals(1) holds per input
# signal: (pad field mask, SIG_IN_SEL bit). SIG_IN_SEL set = the signal comes
# through the GPIO matrix from the pad in the field; clear = from its IO_MUX
# pad (or a constant), which the worker does not resolve. Classic ESP32 and S3:
# IN_SEL [5:0], IN_INV_SEL 6, SIG_IN_SEL 7. C3: [4:0], 5, 6. C6: [5:0], 6, 7.
IN_SEL_FIELD_BY_CHIP = {
    'esp32': (0x3F, 0x80),
    'esp32-s3': (0x3F, 0x80),
    'esp32-c3': (0x1F, 0x40),
    'esp32-c6': (0x3F, 0x80),
}


# UARTs that can reach a pad through IO_MUX directly (no GPIO matrix): unit ->
# (TX pad, RX pad, MCU_SEL function), from soc/<chip>/uart_pins.h and
# io_mux_reg.h. A UART on these pads shows nothing in FUNC_OUT_SEL and its RX
# IN_SEL has SIG_IN_SEL clear; the pad's IO_MUX MCU_SEL (bits 14:12) says it.
# Classic U0 1/3 func 0, U1 10/9 func 4; S3 U0 43/44 func 0, U1 17/18 func 2;
# C3 U0 21/20 func 0; C6 U0 16/17 func 0 (the XIAO's D6/D7). The C3/C6 UART1
# has no IO_MUX pads.
UART_IOMUX_PADS_BY_CHIP = {
    'esp32': {0: (1, 3, 0), 1: (10, 9, 4)},
    'esp32-s3': {0: (43, 44, 0), 1: (17, 18, 2)},
    'esp32-c3': {0: (21, 20, 0)},
    'esp32-c6': {0: (16, 17, 0)},
}
IOMUX_MCU_SEL_SHIFT = 12
IOMUX_MCU_SEL_MASK = 0x7


# Where a library exposes GPIO_PINn per pad (PAD_DRIVER bit 2 = open drain):
# chip -> get_internals index. Which library revision has it is the
# `pin_regs_open_drain` row of esp32_caps.FEATURE_MIN_REV (the C6 from
# velxio_cap_c6 4, docs/qemu-patches 0025). No other machine has it.
PIN_REGS_INTERNAL_BY_CHIP = {
    'esp32-c6': 9,
}


def uart_iomux_pads(machine: str) -> dict[int, tuple[int, int, int]]:
    """UART unit -> (TX pad, RX pad, IO_MUX function) for a machine string."""
    return UART_IOMUX_PADS_BY_CHIP[_chip_of(machine or '')]


def in_sel_field(machine: str) -> tuple[int, int]:
    """(pad mask, SIG_IN_SEL bit) of an input-select word on this chip."""
    return IN_SEL_FIELD_BY_CHIP[_chip_of(machine or '')]


def uart_tx_signals(machine: str) -> dict[int, int]:
    """Matrix signal id -> UART controller, for the chip a machine string names."""
    if not machine:
        return {}
    return UART_TX_OUT_IDX_BY_CHIP[_chip_of(machine)]


# ── SPI: one numbering at the worker's boundary (project board-buses-2026-09) ─
# The bus map the tab sends names each controller by the SoC's own unit, the
# number the pin tables, the in-browser engines and the datasheets use: GP-SPI2
# (HSPI / FSPI) = 2, GP-SPI3 (VSPI) = 3. QEMU names it otherwise: its
# picsimlab_spi host shim numbers controllers in ATTACH order
# (hw/ssi/picsimlab_spi.c `spi_id++`), and the classic machine attaches spi[2]
# first (esp32_picsimlab.c), so HSPI reports 0 and VSPI 1; the CS irq handler
# reports `n >> 2` over the same two. The S3 machine models only GP-SPI2 and
# attaches one shim (id 0). The C3 machine attaches none today; the entry is
# what it would report. The worker translates QEMU's id into the unit here and
# nowhere else, before anything compares it with the map.
SPI_UNIT_BY_QEMU_ID_BY_CHIP = {
    'esp32': {0: 2, 1: 3},
    'esp32-s3': {0: 2},
    'esp32-c3': {0: 2},
    'esp32-c6': {0: 2},
}

# The chip-select OUTPUT signals of each controller, CS0 first (gpio_sig_map.h:
# HSPICS0/1/2 = 11, 61, 62 and VSPICS0/1/2 = 68, 69, 70 on the ESP32; FSPICS0-5
# = 110-115 and SPI3_CS0-2 = 71, 72, 127 on the S3; FSPICS0-5 = 68-73 on the
# C3; FSPICS0 = 68 and FSPICS1-5 = 101-105 on the C6, NOT contiguous). A pad whose gpio_out_sel carries one of these is driven by that
# controller's own chip select; any other value (SIG_GPIO_DIRECT_OUT_IDX above
# all) means the pad is a GPIO, and the level the guest writes to it is what a
# device on the wire sees.
SPI_CS_OUT_IDX_BY_CHIP = {
    'esp32': {2: (11, 61, 62), 3: (68, 69, 70)},
    'esp32-s3': {2: (110, 111, 112, 113, 114, 115), 3: (71, 72, 127)},
    'esp32-c3': {2: (68, 69, 70, 71, 72, 73)},
    'esp32-c6': {2: (68, 101, 102, 103, 104, 105)},
}


# Width of the chip-select index in a picsimlab CS event, per chip. The event
# is ((((cs << 1) | level) << 8) | 0x01). The classic ESP32 and S3 machines
# report CS0-CS2 and the decode has always been `(event >> 9) & 0x3`; the C6
# GPSPI2 (docs/qemu-patches, round 3) reports CS0-CS5, and CS4/CS5 need the
# wider field: with `& 3` a CS4 edge read as CS0 and selected the wrong device.
# The C3 GPSPI2 shim also reports all six chip selects.
SPI_CS_INDEX_MASK_BY_CHIP = {
    'esp32': 0x3,
    'esp32-s3': 0x3,
    'esp32-c3': 0x7F,
    'esp32-c6': 0x7F,
}


def spi_cs_index(machine: str, event: int) -> int:
    """The chip-select index of a CS event (op 0x01) on this chip."""
    return (int(event) >> 9) & SPI_CS_INDEX_MASK_BY_CHIP[_chip_of(machine or '')]


# The data lines of each SPI unit, (Q = MISO input signal, D = MOSI output
# signal), from gpio_sig_map.h: the worker reads a MOSI->MISO jumper off the
# matrix with them. Classic HSPIQ/HSPID 9/10 and VSPIQ/VSPID 64/65; S3 FSPIQ/
# FSPID 102/103 and SPI3_Q/SPI3_D 67/68; C3 and C6 FSPIQ/FSPID 64/65.
SPI_DATA_SIGNALS_BY_CHIP = {
    'esp32': {2: (9, 10), 3: (64, 65)},
    'esp32-s3': {2: (102, 103), 3: (67, 68)},
    'esp32-c3': {2: (64, 65)},
    'esp32-c6': {2: (64, 65)},
}


def spi_data_signals(machine: str) -> dict[int, tuple[int, int]]:
    """SPI unit -> (MISO in signal, MOSI out signal) for a machine string."""
    if not machine:
        return {}
    return SPI_DATA_SIGNALS_BY_CHIP[_chip_of(machine)]


# ADC1 channel of each ADC-capable pad, per chip (the worker's set_apin slot):
# classic GPIO36-39 = CH0-3, GPIO32-35 = CH4-7; S3 GPIO1-10 = CH0-9; C3
# GPIO0-4 = CH0-4; C6 GPIO0-6 = CH0-6. The same maps the tab's
# adcChannelForPin uses for ADC1.
ADC1_CHANNEL_BY_GPIO_BY_CHIP = {
    'esp32': {36: 0, 37: 1, 38: 2, 39: 3, 32: 4, 33: 5, 34: 6, 35: 7},
    'esp32-s3': {g: g - 1 for g in range(1, 11)},
    'esp32-c3': {g: g for g in range(5)},
    'esp32-c6': {g: g for g in range(7)},
}


def adc1_channels(machine: str) -> dict[int, int]:
    """GPIO -> ADC1 channel for a machine string."""
    return ADC1_CHANNEL_BY_GPIO_BY_CHIP[_chip_of(machine or '')]


def spi_units(machine: str) -> dict[int, int]:
    """QEMU's picsimlab_spi id -> the SoC's SPI unit, for a machine string."""
    if not machine:
        return {}
    return SPI_UNIT_BY_QEMU_ID_BY_CHIP[_chip_of(machine)]


def spi_cs_signals(machine: str) -> dict[int, tuple[int, ...]]:
    """SPI unit -> its CS0, CS1... output signal ids, for a machine string."""
    if not machine:
        return {}
    return SPI_CS_OUT_IDX_BY_CHIP[_chip_of(machine)]
