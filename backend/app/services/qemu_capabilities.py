"""
qemu_capabilities.py: what this server's QEMU libraries can run, for the tab.

A stock image can list the XIAO ESP32-C6 in the board picker while its
libqemu-riscv32 has no `esp32c6-picsimlab` machine; the user then compiled,
pressed Run and watched a dead board, the only trace a line in the worker's
stderr (review M5). `GET /api/simulation/capabilities` answers from the
libraries themselves so the frontend can badge or gate a board:

    {
      "machines": {
        "esp32-picsimlab":   {"available": true, "library": "xtensa", "rom": true},
        "esp32c6-picsimlab": {"available": true, "library": "riscv32", "rom": true,
                              "revision": 3, "buses": true, "ledc_waveform": true},
        ...
      },
      "boards": {"xiao-esp32c6": "esp32c6-picsimlab", ...},
      "libraries": {"riscv32": {"present": true, "caps": {"velxio_cap_c6": 3, ...}}, ...}
    }

The markers are read in a child process (ctypes in a throwaway interpreter),
never by loading libqemu into the API server, and cached per library path and
mtime.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import threading

# Integer markers the libraries export (const int), by library.
CAP_SYMBOLS = {
    'xtensa': (),
    'riscv32': ('velxio_cap_c3_intr_status', 'velxio_cap_c6'),
}

# C6 revisions (docs/qemu-patches): 1 = machine, interrupts, USB Serial/JTAG
# (0006-0009); 2 = + LEDC, I2C, SPI, RMT (0010-0013); 3 = + LEDC waveform on
# netted pads and the UART RX fix (0014-0015).
C6_BUS_REVISION = 2
C6_LEDC_WAVEFORM_REVISION = 3

_MACHINES = {
    'esp32-picsimlab': ('xtensa', 'esp32-v3-rom.bin'),
    'esp32s3-picsimlab': ('xtensa', 'esp32s3_rev0_rom.bin'),
    'esp32c3-picsimlab': ('riscv32', 'esp32c3-rom.bin'),
    'esp32c6-picsimlab': ('riscv32', 'esp32c6-rom.bin'),
}

_PROBE = (
    'import ctypes, json, sys\n'
    'lib = ctypes.CDLL(sys.argv[1])\n'
    'out = {}\n'
    'for name in sys.argv[2:]:\n'
    '    try:\n'
    '        out[name] = int(ctypes.c_int.in_dll(lib, name).value)\n'
    '    except ValueError:\n'
    '        pass\n'
    'print(json.dumps(out))\n'
)

_cache: dict = {}
_lock = threading.Lock()


def read_caps(lib_path: str, symbols) -> dict | None:
    """{symbol: value} for the markers the library exports; None when it
    cannot be loaded at all."""
    try:
        key = (lib_path, os.path.getmtime(lib_path), tuple(symbols))
    except OSError:
        return None
    with _lock:
        if key in _cache:
            return _cache[key]
    try:
        r = subprocess.run([sys.executable, '-c', _PROBE, lib_path, *symbols],
                           capture_output=True, text=True, timeout=60)
        caps = json.loads(r.stdout) if r.returncode == 0 else None
    except (OSError, ValueError, subprocess.SubprocessError):
        caps = None
    with _lock:
        _cache[key] = caps
    return caps


def capabilities(lib_paths: dict[str, str], board_machines: dict[str, str]) -> dict:
    """The capability document for `lib_paths` ({'xtensa': path, 'riscv32':
    path}, '' when absent) and the backend's board -> machine table."""
    libraries: dict = {}
    for arch, path in lib_paths.items():
        present = bool(path) and os.path.isfile(path)
        caps = read_caps(path, CAP_SYMBOLS.get(arch, ())) if present else None
        libraries[arch] = {'present': present, 'loadable': caps is not None, 'caps': caps or {}}

    machines: dict = {}
    for machine, (arch, rom) in _MACHINES.items():
        lib = libraries.get(arch) or {}
        path = lib_paths.get(arch) or ''
        rom_ok = bool(path) and os.path.isfile(os.path.join(os.path.dirname(path), rom))
        entry: dict = {'library': arch, 'rom': rom_ok,
                       'available': bool(lib.get('loadable')) and rom_ok}
        if machine == 'esp32c6-picsimlab':
            rev = int((lib.get('caps') or {}).get('velxio_cap_c6', 0))
            entry.update(revision=rev, buses=rev >= C6_BUS_REVISION,
                         ledc_waveform=rev >= C6_LEDC_WAVEFORM_REVISION)
            entry['available'] = entry['available'] and rev >= 1
        machines[machine] = entry

    return {'machines': machines, 'boards': dict(board_machines), 'libraries': libraries}
