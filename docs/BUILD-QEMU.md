# Building QEMU from source for Velxio

The Velxio docker image ships with prebuilt `libqemu-xtensa` and
`libqemu-riscv32` libraries so ESP32 / ESP32-S3 / ESP32-C3 simulation
works out of the box. If you'd rather not use the prebuilts —
whether for licensing reasons, audit requirements, or simply because
you prefer to compile what you run — this guide tells you how to get
the source they were built from and how to build it.

QEMU is **GPL-2.0**, and so is every line Velxio adds to it. The
complete corresponding source for the binaries we distribute is
available to anyone who receives those binaries, with no additional
conditions attached — see [Getting the source](#1-getting-the-source).

## Read this first: upstream will not build what Velxio runs

Velxio's ESP32 support does **not** come from an unmodified upstream
checkout, and building [`lcgamboa/qemu`](https://github.com/lcgamboa/qemu)
will not produce a drop-in replacement. Concretely:

- Upstream's `picsimlab-esp32` branch does contain
  `hw/xtensa/esp32s3.c`, but it registers Espressif's plain
  `-M esp32s3` machine. Velxio instantiates `esp32s3-picsimlab`, a
  variant that wires the host-side GPIO/SPI/I2C/UART callbacks the
  Python worker binds to. Upstream has no such machine, so a stock
  build starts and then fails to find the machine Velxio asks for.
- Several device models Velxio depends on exist only in our tree:
  `hw/ssi/esp32s3_gpspi.c` (the S3's GPSPI2 controller — the plain
  machine leaves it unimplemented, so SPI displays have no controller
  to talk to), `hw/i2c/esp32_ov2640.c`, `hw/misc/esp32_i2s_cam.c` and
  `hw/misc/velxio_camera_export.c` (the ESP32-CAM path).

So: build from the source archive described below, not from an
upstream clone. Earlier revisions of this document told you to check
out a specific upstream commit and claimed the result would match our
prebuilts byte-for-byte. Both claims were wrong, and the commit id
they named never existed. Sorry — that was our error, and it cost
people real build cycles.

## Audience

This guide assumes a Linux or macOS workstation with a working C
toolchain. Windows builds go through MSYS2 / MinGW — see
`build_libqemu-esp32-win.sh` and the `windows` job in
`.github/workflows/build-libqemu.yml` inside the source archive.

## What you'll produce

| File | Architecture | Used for |
|---|---|---|
| `libqemu-xtensa.so` | Xtensa LX6 / LX7 | ESP32, ESP32-S3, ESP32-CAM, Arduino Nano ESP32 |
| `libqemu-riscv32.so` | RISC-V RV32IMC | ESP32-C3, XIAO ESP32-C3 |

The Velxio backend `dlopen`s these at runtime through
`backend/app/services/qemu_runtime.py`. Drop the freshly built files
into `/app/lib/` inside the container (or the host path that mounts to
it) and Velxio will use them on the next simulation start.

## 1. Getting the source

The corresponding source is published as a tarball alongside the
binaries themselves, on the same download endpoint:

```bash
# List what your key can fetch — source archives are named
# qemu-source-<commit>, matching the commit each binary was built from.
curl "https://velxio.dev/api/pro/license/downloads?key=$VELXIO_LICENSE_KEY"

# Fetch one.
curl -O -J \
  "https://velxio.dev/api/pro/license/downloads/qemu-source-83a944ce?key=$VELXIO_LICENSE_KEY"
```

Free personal keys are at
[`velxio.dev/license/signup`](https://velxio.dev/license/signup). The
listing reports a `sha256` for each asset — check it.

The archive contains the full tree, the build scripts, the release CI
workflow, and a `README.VELXIO-SOURCE.md` recording which binaries it
corresponds to and what the tree adds over upstream. It is GPL-2.0:
yours to study, modify and redistribute under those terms.

If you received a Velxio binary and cannot reach the endpoint for any
reason, open an issue — you are entitled to the source and we will get
it to you.

## 2. Install build dependencies

**Debian / Ubuntu**:

```bash
sudo apt-get update
sudo apt-get install -y --no-install-recommends \
    build-essential git wget curl \
    python3-pip python3-setuptools \
    ninja-build pkg-config flex bison \
    libglib2.0-dev libgcrypt-dev libslirp-dev \
    libpixman-1-dev libfdt-dev zlib1g-dev jq
pip3 install meson==1.2.3 tomli
```

`tomli` is not optional on Python older than 3.11: QEMU 9.2's `mkvenv`
needs it, and `configure` dies with *"found no usable tomli"* without
it.

On glibc, iconv lives in libc and there is no separate library, but
QEMU's configure adds `-liconv` regardless. An empty stub satisfies
the linker:

```bash
LIBDIR=$(dpkg-architecture -q DEB_HOST_MULTIARCH)
sudo ar rcs /usr/lib/${LIBDIR}/libiconv.a
```

**macOS** (Apple Silicon):

```bash
brew install gnu-sed coreutils ninja pkg-config meson \
             glib pixman libgcrypt libslirp
python3 -m pip install --user --break-system-packages distlib
export PYTHONPATH="$(python3 -c 'import site; print(site.getusersitepackages())')"
export PATH="$(brew --prefix gnu-sed)/libexec/gnubin:$PATH"
export OBJC=clang OBJCXX=clang++
```

GNU `sed` must come first on `PATH` — the build script relies on GNU
`sed -i` semantics. Homebrew's Python does not bundle `distlib`, which
QEMU's `mkvenv.py` requires.

## 3. Build

Both libraries come out of one script — the same one the release CI
runs:

```bash
tar xzf velxio-qemu-src-<commit>.tar.gz
cd velxio-qemu-<commit>
bash build_libqemu-esp32.sh
```

Do not try to hand-roll the configure line. QEMU has no
`--enable-shared-lib` option (earlier revisions of this document
invented one); the library is produced by building `qemu-system-*`
normally and then relinking the same objects without `system_main`,
which is exactly what the script does. It also sets the
`-DESP32_PICSIMLAB_SOFT_CACHE=1` flag the ESP32 machines expect.

On macOS the script still writes `libqemu-*.so`; rename to `.dylib`.

Verify:

```bash
file build/libqemu-xtensa.so
# ELF 64-bit LSB shared object, x86-64, dynamically linked

ls -lh build/libqemu-xtensa.so build/libqemu-riscv32.so
# ~45-50 MB each on Linux x86_64
```

## 4. Drop the binaries into Velxio

The worker passes `-L <directory of the .so>` to QEMU, so the boot ROM
blobs must sit **beside** the library, not elsewhere:

```
/app/lib/libqemu-xtensa.so      /app/lib/esp32-v3-rom.bin
/app/lib/libqemu-riscv32.so     /app/lib/esp32-v3-rom-app.bin
                                /app/lib/esp32c3-rom.bin
                                /app/lib/esp32s3_rev0_rom.bin
```

If you self-host via the official docker image:

```bash
docker cp build/libqemu-xtensa.so   velxio:/app/lib/libqemu-xtensa.so
docker cp build/libqemu-riscv32.so  velxio:/app/lib/libqemu-riscv32.so
```

Workers load the library on every run, so no restart is needed — the
next simulation start picks it up. Running from source instead, copy
into `backend/app/lib/`.

You can also skip the container copy entirely: drop your `.so` files
plus the four ROM blobs into `prebuilt/qemu/` before
`docker compose build`, and the image build will use them instead of
downloading anything.

## 5. ESP32 ROM blobs

The QEMU build does not produce the boot ROM dumps Velxio also needs
(`esp32-v3-rom.bin`, `esp32-v3-rom-app.bin`, `esp32c3-rom.bin`,
`esp32s3_rev0_rom.bin`). Those come from Espressif's open-source
toolchain and are redistributable verbatim. The image already includes
them at `/app/lib/`; you only need to replace them if you're working
from a custom esp-idf version.

## 6. Troubleshooting

**`found no usable tomli`** — Python < 3.11 without `tomli`. See the
dependencies step.

**`No such file or directory: glib-2.0`** — apt missed
`libglib2.0-dev`.

**Linker error mentioning `-liconv` on Linux** — create the empty
`libiconv.a` stub described above.

**`a usable distlib could not be found` on macOS** — Homebrew Python
without `distlib`; install it and export `PYTHONPATH`.

**`sed: -i may not be used with stdin` or similar on macOS** — BSD
`sed` is ahead of GNU `sed` on `PATH`.

**The library is only a few hundred KB** — the relink step didn't run.
Read `build/ninja-link-*.log`, which the script keeps.

**Velxio starts the simulation and QEMU reports an unknown machine
(`esp32s3-picsimlab`, `esp32-picsimlab`, `esp32c3-picsimlab`)** — you
built from an upstream clone rather than the source archive. See the
warning at the top of this document.

## 7. Local patches (libqemu-riscv32, ESP32-C3)

The Rust (esp-hal) lane needs ESP32-C3 interrupts that the distributed
`libqemu-riscv32` does not model. `docs/qemu-patches/` holds the patches. They
apply to Velxio's `qemu-source-83a944ce` archive (the one its listing names
for `libqemu-riscv32-amd64` 1.2.7), and the library Velxio uses is built from
**83a944ce + docs/qemu-patches**. It is not a rebuild of the distributed 1.2.7
binary (see "Reference build" below). The patches change only the RISC-V
library; `libqemu-xtensa` stays the distributed one.

| Patch | What it does | Origin |
|---|---|---|
| `0001-esp32c3-intmatrix-intr-status.patch` | `INTERRUPT_CORE0_INTR_STATUS_0/1` (0x600C20F8/FC) return the raw source levels instead of 0. esp-hal's trap dispatcher reads them to find the firing source; without them embassy / esp-rtos hang in `esp_rtos::start` and a `#[handler]` storms. | Espressif `cbf704f7e9ec` (esp-develop), unchanged |
| `0002-esp32c3-gpio-interrupts-and-pad-pulls.patch` | C3 GPIO per the TRM. The `INT_TYPE` event latches `GPIO_STATUS` whether or not `INT_ENA` is set; `STATUS_W1TC` clears it (a level that still holds sets it again). `GPIO_PCPU_INT` = `STATUS` & `INT_ENA` bit 0 and only that raises the GPIO source, so clearing `INT_ENA` (esp-hal's handler does) drops it; the NMI bit shows in `GPIO_PCPU_NMI_INT` only. The input sees the pad: a guest output's own edges go through the same latch, and an input pad that nothing drives reads its IO_MUX pull (`FUN_WPU`/`FUN_WPD`) as soon as IO_MUX is written, so `INPUT_PULLUP` + a low-level interrupt does not fire on the reset 0. Reset clears the pin configuration, status and PCPU registers. The ESP32 (Xtensa) GPIO path is unchanged. | Velxio |
| `0003-esp32c3-picsimlab-capability-marker.patch` | Exports `const int velxio_cap_c3_intr_status = 1`. The worker looks for it; a Rust run on a library without it logs a warning and prints it on the serial monitor (UART0) with a `capability_missing` system event. | Velxio |
| `0004-esp-systimer-carry-subtick-remainder.patch` | The SYSTIMER counter carries its sub-tick (62.5 ns) remainder between reads instead of dropping it on every read; the carry is zeroed on reset. | backport from Velxio `qemu-source-98580369` |
| `0005-esp-efuse-skip-reload-before-realize.patch` | Fixes a startup abort (`esp_efuse.c:141 assert(s->mirror)`) on every C3 run with `-nic` (a sketch that uses WiFi). The unmodified 83a944ce archive has this bug, the distributed 1.2.7 binary does not, so without it a rebuild does not behave like stock. | backport from Velxio `qemu-source-98580369` |

Espressif's `40edccac4156` (interrupts lost when MIE=0) is already in the
83a944ce tree (`esp32c3_intmatrix_update_line`, `EspRISCVCPU.irq_lines`), so
it is not repeated here.

> **Provenance caveat.** The patched library is *not* "the distributed 1.2.7
> binary plus five patches". The distributed binary was not built from the
> unmodified 83a944ce archive (0005 exists because that archive aborts where
> the binary does not), and build hashes do not reproduce, so nobody can
> check a shipped `libqemu-riscv32` against these sources. The patches also
> live outside any tree that compiles them, so a new source archive can
> silently stop accepting them (the dry run in step 2 is the only check).
> The fix is to keep them as commits on a QEMU fork branch that CI builds and
> publishes, and to send 0002 and 0004 upstream (0001 already is). Until
> then, treat a locally rebuilt library as a development artefact.

### Rebuild

On Ubuntu 22.04 (WSL works), with the dependencies from §2:

```bash
set -euo pipefail
VELXIO=/path/to/velxio            # this checkout

# 1. the source archive; check its sha256 against the listing
curl -fo qemu-source-83a944ce.tar.gz \
  "https://velxio.dev/api/pro/license/downloads/qemu-source-83a944ce?key=$VELXIO_LICENSE_KEY"
echo "65169f892030e5487ee5358280ce53dc89f89725d24ce795195df2fa771368a7  qemu-source-83a944ce.tar.gz" \
  | sha256sum -c -

# 2. unpack OUTSIDE any git checkout, dry-run every patch, then apply in order
mkdir -p ~/velxio-qemu && tar xzf qemu-source-83a944ce.tar.gz -C ~/velxio-qemu
cd ~/velxio-qemu/velxio-qemu-83a944ce
for p in "$VELXIO"/docs/qemu-patches/0*.patch; do patch -p1 --forward --batch --dry-run < "$p"; done
for p in "$VELXIO"/docs/qemu-patches/0*.patch; do patch -p1 --forward --batch < "$p"; done

# 3. the stock build script (about 1 min on 32 cores)
PATH=$HOME/.local/bin:$PATH bash build_libqemu-esp32.sh

# 4. check and install
nm -D --defined-only build/libqemu-riscv32.so | grep -E 'velxio_cap_c3_intr_status|qemu_picsimlab_'
cp build/libqemu-riscv32.so "$VELXIO"/prebuilt/qemu/libqemu-riscv32.so
```

Use `patch`, not `git apply`, unless the tree is its own repository: inside
another git checkout (say, the archive unpacked under the Velxio repo),
`git apply` resolves paths against that repository's root and silently skips
every file outside the current directory, so it can report success having
applied nothing. `--forward` refuses a patch that is already in, and the dry
run stops the loop before anything is half-applied. Keep `libqemu-xtensa.so`
and the ROM blobs from the distributed set. To try the library without
rebuilding the image: `docker cp build/libqemu-riscv32.so velxio-dev:/app/lib/`.

### Reference build

2026-11-12, Ubuntu 22.04 (WSL), GCC 11.4, glib 2.72:

| File | sha256 |
|---|---|
| distributed `libqemu-riscv32-amd64` 1.2.7 | `f11f7d894b6a6f7f90c62a289b646576ce7763d9baf4c4616dd3acd9f754c7e0` |
| 83a944ce, unmodified | `d21fe3201fa703421617faca0cf14f33465df4d98f402ae2713e30d4979d09a6` |
| 83a944ce + docs/qemu-patches 0001-0005 | `5933928178fbc1f60bfffe97d25543bc0caba51945bdf0299a08e9d8ef90a8df` |

These hashes do not reproduce on another machine: the library embeds build
paths and debug info, and links static glib/slirp from the build host. The
distributed 1.2.7 was built on Ubuntu 24.04 (GCC 13.3, glibc floor 2.38);
these builds need glibc 2.34. Compare the interface instead: the `NEEDED`
list (libgcrypt, libfdt, libz, libm, libc), the exported `qemu_picsimlab_*` /
`picsimlab_*` symbols (`nm -D --defined-only`; the patched build adds only
`velxio_cap_c3_intr_status`) and the machines (`esp32c3`, `esp32c3-picsimlab`).

### Tests

With the library under test as `VELXIO_LIBQEMU_RISCV32` (`esp32c3-rom.bin`
beside it), in the dev container or a throwaway one from the same image:

- `test/backend/integration/test_esp32c3_rust_interrupts.py`: the seed, the
  Phase 0 embassy and `#[handler]` + busy-wait probes and esp-generate 2.0.0
  `blocking` / `embassy` images (`VELXIO_RUST_PROBES`, the shared probe
  directory). 6/6 with the patched library; the embassy, `#[handler]` and
  esp-generate embassy cases fail on the distributed one.
- `test/backend/integration/test_esp32c3_gpio_interrupts.py`: Arduino
  `INPUT_PULLUP` + `ONLOW` does not fire at attach and fires once on a press;
  `FALLING` counts presses only; a Rust DHT22 driver decodes under the Rust
  line-sensor shift. The ONLOW-at-attach case fails on a library without the
  pad pulls of 0002.
- `test/backend/integration/test_esp32c3_rust_emulation.py` (the Rust gate).
- Arduino-ESP32 C3 sketches (blink, DHT22, HC-SR04, `attachInterrupt` FALLING
  and ONLOW with the pin host-driven) give the same results on the
  distributed, unmodified-rebuilt and patched libraries, and a WiFi (`-nic`)
  run boots.

### Busy-wait timing

esp-hal's `Delay` and `Instant::now()` poll SYSTIMER. Under `-icount`, every
MMIO read in the middle of a translation block exits and replays the block,
so that loop ran at about 10 M guest instructions/s on the reference host.
Measured on the probe that busy-waits 250 ms:

| `-icount` | half-period |
|---|---|
| 3 (the C3 default) | 2.99 s (3.35 s without patch 0004) |
| 4 / 5 / 6 | 1.53 / 0.74 / 0.37 s |
| `shift=auto` | 250 ms on average, but each period swings between 180 and 370 ms |
| off | 251 ms (253 ms without patch 0004) |

So the worker (`icount_shift_for_run`) runs a Rust esp-hal image on the C3
with `-icount` off. With a line sensor (DHT22, HC-SR04, IR) attached at start
it uses shift 6: a bit-banged Rust DHT22 driver decoded 12/12 frames at shift
6 (shift 7 broke the checksum, and with `-icount` off the response is never
seen), while its 250 ms `Delay` took ~0.40 s. A line sensor attached to a
running Rust image prints a `[velxio]` line in the serial monitor asking for a
restart, since `-icount` is fixed when QEMU starts. Arduino / ESP-IDF images
keep shift 3: their `delay()` sleeps in the idle task. The worker logs which
rule chose the setting on every C3 run: the compile lane's `firmware_kind`
(`'rust'` from the Rust lane, passed through the browser with the firmware),
else a scan of the image for an esp-hal source path.

## License notes

QEMU — including our modifications — is **GPL-2.0**. Velxio itself is
**AGPLv3**. The `dlopen` boundary keeps the two licenses orthogonal:
QEMU stays GPL'd, Velxio stays AGPL'd, neither contaminates the other.

If you redistribute the QEMU libraries, you owe your recipients the
corresponding source under GPL-2.0 (the archive above is exactly
that). If you deploy a modified Velxio over a network, you owe your
users the Velxio modifications under AGPLv3.

## Why use the prebuilts at all?

For most self-hosters the prebuilts are the path of least resistance —
already built, checksummed in their manifest, ready to drop in. The
build takes 15-30 minutes on a modern laptop and ~3 GB of disk.

Building from source matters when:

- You're auditing the supply chain for a regulated deployment.
- You need to patch QEMU — add a peripheral, fix a device model — and
  want to ship the patched library.
- You don't want third-party prebuilts on your machine.
- You're on a platform we don't ship a binary for (BSD, exotic libc).

All four are legitimate, and none of them require asking us first.
