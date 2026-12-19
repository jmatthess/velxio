"""Helpers for ESP32 flash images shared between the in-process bridge and
the subprocess worker.

The ESP-IDF compiler in `espidf_compiler.py` builds a full 4 MB merged flash
image and then **trims the trailing 0xFF padding** before serializing the
binary into the JSON compile response (issue #101 — sending the full 4 MB
gave a ~5.5 MB base64 string that nginx / Cloudflare would buffer-fail with
"No response from server"). The frontend stores the trimmed bytes; this
module re-pads them on the receiving side just before QEMU attaches the
image as an MTD drive — QEMU rejects flash sizes that aren't a power-of-2
megabyte (2 / 4 / 8 / 16 MB).

This is a lossless round trip: bytes after `last_used` in the compiler's
merge are 0xFF by construction, so trim → pad reproduces the original
image byte-for-byte.
"""

from __future__ import annotations

import re

# Sizes QEMU's esp32-picsimlab MTD layer accepts. ESP32 / S3 / C3 builds
# all default to 4 MB (CONFIG_ESPTOOLPY_FLASHSIZE_4MB). We only ever
# round UP — never down.
_VALID_FLASH_SIZES = [s * 1024 * 1024 for s in (2, 4, 8, 16)]
_MIN_FLASH_BYTES = 4 * 1024 * 1024


def pad_to_flash_size(fw_bytes: bytes) -> bytes:
    """Pad `fw_bytes` with 0xFF up to the next valid QEMU flash size.

    Returns the input unchanged when it's already at or above a valid size.
    Raises `ValueError` if the firmware exceeds the largest size we accept
    (16 MB) — at that point something is wrong with the upstream merge.
    """
    target = next(
        (s for s in _VALID_FLASH_SIZES if s >= max(len(fw_bytes), _MIN_FLASH_BYTES)),
        None,
    )
    if target is None:
        raise ValueError(
            f'ESP32 firmware too large for QEMU: {len(fw_bytes)} bytes (max 16 MB)'
        )
    if len(fw_bytes) >= target:
        return fw_bytes
    return fw_bytes + b'\xff' * (target - len(fw_bytes))


_MICROPYTHON_BANNER = re.compile(rb'MicroPython v\d+\.\d+')


def firmware_is_micropython(image: bytes) -> bool:
    """True when a flash image carries a MicroPython app.

    The REPL banner ("MicroPython v1.28.0 on 2026-04-06; ...") is a string
    literal in every build's .rodata, so its prefix is the signature. The
    `esp_app_desc_t` every ESP-IDF app carries would be the principled place
    to look, but MicroPython builds leave its `version` and `project_name`
    fields all zeros (checked against ESP32_GENERIC v1.28.0: only `time`,
    `date` and `idf_ver` are filled in), so it says nothing there.
    """
    return _MICROPYTHON_BANNER.search(image) is not None


# A panic location inside the esp-hal crate: a crates.io registry checkout
# (".../esp-hal-1.2.2/src/gpio/mod.rs"), or a git / path / vendored copy,
# whose directory is the crate's own (".../esp-hal/src/gpio/mod.rs").
_ESP_HAL_SOURCE_PATH = re.compile(rb'esp-hal(?:-\d+\.\d+\.\d+[^/\x00]*)?/src/')


def firmware_is_esp_hal(image: bytes) -> bool:
    """True when a flash image carries a Rust esp-hal (no_std) app.

    rustc keeps the source path of every reachable panic location in
    .rodata, and every esp-hal build has some inside the esp-hal crate
    itself (its clock, GPIO and interrupt modules), so the crate's
    registry directory name is the signature. Checked against esp-generate
    2.0.0's blocking and embassy templates and the Phase 0 probe images;
    Arduino / ESP-IDF images carry no such path.

    This is the fallback for an image that arrives without a
    `firmware_kind` (an upload). A build that strips or remaps panic
    locations (`--remap-path-prefix`, `-Zlocation-detail=none`,
    panic_immediate_abort) leaves no path to find, and is then treated
    like a C/Arduino image.
    """
    return _ESP_HAL_SOURCE_PATH.search(image) is not None
