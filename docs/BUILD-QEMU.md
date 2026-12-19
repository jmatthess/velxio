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
| `libqemu-riscv32.so` | RISC-V RV32IMC / RV32IMAC | ESP32-C3, XIAO ESP32-C3, ESP32-C6, XIAO ESP32-C6 |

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
                                /app/lib/esp32c6-rom.bin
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
plus the five ROM blobs into `prebuilt/qemu/` before
`docker compose build`, and the image build will use them instead of
downloading anything. Both shared libraries must match the Docker
target platform (`linux/amd64` or `linux/arm64`). For a multi-platform
build using the download endpoints, keep the ROMs in `prebuilt/qemu/`
and move any local `.so` files out of that directory so Docker fetches
the libraries for each target.

For Docker releases, set the GitHub Actions repository variables
`QEMU_RISCV32_SHA256_AMD64` and `QEMU_RISCV32_SHA256_ARM64` to the
lowercase SHA-256 values of the approved hosted RISC-V libraries. The
build verifies the library bytes for each target before packaging. A
change to either checksum also invalidates the download layer. Local
builds can pass the same values as optional Docker build arguments.
The release and packaged Rust workflows also set `QEMU_REQUIRE_C6=1`
so the build fails if the C6 boot ROM is missing or fails its checksum.

For a local standalone build using the gated download, export
`VELXIO_LICENSE_KEY` in the shell and run
`docker build --secret id=VELXIO_LICENSE_KEY -f Dockerfile.standalone .`.
BuildKit mounts the credential only for the download steps.

## 5. ESP32 ROM blobs

The QEMU build does not produce the boot ROM dumps Velxio also needs
(`esp32-v3-rom.bin`, `esp32-v3-rom-app.bin`, `esp32c3-rom.bin`,
`esp32c6-rom.bin`, `esp32s3_rev0_rom.bin`). Those come from Espressif's open-source
toolchain and are redistributable verbatim. `esp32c6-rom.bin` (327,680 bytes,
sha256 `91db14c2419391308b108bac0b15fe3442a9c411cdd7f3fb088767c9fbc4b713`)
is `pc-bios/esp32c6-rom.bin` from Espressif's QEMU (`esp-develop`, 7411393).
`prebuilt/qemu/` is not in git, so fetch it from Espressif and check it:

```bash
curl -fSLo esp32c6-rom.bin \
  https://raw.githubusercontent.com/espressif/qemu/7411393a2f61e6f0b05af00276d30780769e0839/pc-bios/esp32c6-rom.bin
echo "91db14c2419391308b108bac0b15fe3442a9c411cdd7f3fb088767c9fbc4b713  esp32c6-rom.bin" | sha256sum -c -
cp esp32c6-rom.bin "$VELXIO"/prebuilt/qemu/    # beside libqemu-riscv32.so
``` The image already includes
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
(`esp32s3-picsimlab`, `esp32-picsimlab`, `esp32c3-picsimlab`, `esp32c6-picsimlab`)** — you
built from an upstream clone rather than the source archive. See the
warning at the top of this document.

## 7. Local patches (libqemu-riscv32, ESP32-C3 and ESP32-C6)

> **Base change, 2026-12-08.** The series now applies to
> `qemu-source-98580369`, the archive `libqemu-xtensa` 1.2.10 comes from, and
> one tree builds both libraries (0045-0050 add the Xtensa side). Section 8
> has the build, the ESP32-S3 patches and their gates. This section keeps the
> C3/C6 history; where it says 83a944ce, read it as the base those patches
> were written and measured on. Only 0002 and 0004 changed on the new base
> (0002's context moved; 98580369 already has 0004's sub-tick carry, so only
> its reset hunk remains), and every patch applies with `--fuzz=0`.

See [ESP32-C6 characterisation status](ESP32C6_CHARACTERISATION.md) for the
latest hardware comparisons, confirmed fixes and remaining model gaps.

The Rust (esp-hal) lane needs ESP32-C3 interrupts that the distributed
`libqemu-riscv32` does not model. `docs/qemu-patches/` holds the patches. They
apply to Velxio's `qemu-source-83a944ce` archive (the one its listing names
for `libqemu-riscv32-amd64` 1.2.7), and the library Velxio uses is built from
**83a944ce + docs/qemu-patches**. It is not a rebuild of the distributed 1.2.7
binary (see "Reference build" below). The patches change only the RISC-V
library; `libqemu-xtensa` stays the distributed one (0007 touches
`hw/dma/esp_gdma.c`, which the Xtensa build also compiles, with the old
behaviour as default; the Xtensa library is not rebuilt or shipped from this
tree). 0006-0010 add the ESP32-C6 (`esp32c6`, `esp32c6-picsimlab`): 0006 is
Espressif's esp-develop 7411393 C6 files byte for byte, 0007 builds and
adapts them, so moving to a newer esp-develop is a copy of its files plus
0007. 0011-0020 add its LEDC (with an optional PWM waveform on the pads),
I2C, SPI and RMT for the host, the C6 UART register layout, the PCR clock
tree and the fixes after review; 0021-0023 make timers match a real XIAO C6
(alarm cadence, cycle counter, SYSTIMER reset, reset reasons). The C3 machines behave as before,
except that 0021 fixes the C3 timer-group alarm period too. The C6 peripherals are new files, or shared models compiled into the
RISC-V library unchanged (`esp32_i2c.c`, `esp32s3_gpspi.c`, `picsimlab_spi.c`),
with their meson lines under `CONFIG_RISCV_ESP32C6`; the one shared file they
touch, `esp32c3_picsimlab.c` (the host ABI), only gains optional SPI pieces
the C3 does not use.

| Patch | What it does | Origin |
|---|---|---|
| `0001-esp32c3-intmatrix-intr-status.patch` | `INTERRUPT_CORE0_INTR_STATUS_0/1` (0x600C20F8/FC) return the raw source levels instead of 0. esp-hal's trap dispatcher reads them to find the firing source; without them embassy / esp-rtos hang in `esp_rtos::start` and a `#[handler]` storms. | Espressif `cbf704f7e9ec` (esp-develop), unchanged |
| `0002-esp32c3-gpio-interrupts-and-pad-pulls.patch` | C3 GPIO per the TRM. The `INT_TYPE` event latches `GPIO_STATUS` whether or not `INT_ENA` is set; `STATUS_W1TC` clears it (a level that still holds sets it again). `GPIO_PCPU_INT` = `STATUS` & `INT_ENA` bit 0 and only that raises the GPIO source, so clearing `INT_ENA` (esp-hal's handler does) drops it; the NMI bit shows in `GPIO_PCPU_NMI_INT` only. The input sees the pad: a guest output's own edges go through the same latch, and an input pad that nothing drives reads its IO_MUX pull (`FUN_WPU`/`FUN_WPD`) as soon as IO_MUX is written, so `INPUT_PULLUP` + a low-level interrupt does not fire on the reset 0. Reset (after the ESP32 GPIO class's own reset phase, chained) clears the pin configuration, status, PCPU registers and the pad pulls (the IO_MUX resets with the chip); `GPIO_OUT`/`GPIO_ENABLE` and the host-driven levels are kept, as before. A pin that becomes an output reads its `GPIO_OUT` level at once (so `OUT=1; ENABLE=1` reads back 1 and an armed edge fires). `GPIO_PCPU_NMI_INT` reads the NMI-routed pins; the GPIO NMI interrupt source is not modelled. The ESP32 (Xtensa) GPIO path is unchanged. | Velxio |
| `0003-esp32c3-picsimlab-capability-marker.patch` | Exports `const int velxio_cap_c3_intr_status = 1`. The worker looks for it; a Rust run on a library without it logs a warning and prints it on the serial monitor (UART0) with a `capability_missing` system event. | Velxio |
| `0004-esp-systimer-carry-subtick-remainder.patch` | The SYSTIMER counter carries its sub-tick (62.5 ns) remainder between reads instead of dropping it on every read; the carry is zeroed on reset. | backport from Velxio `qemu-source-98580369` |
| `0005-esp32c3-picsimlab-wifi-mac-after-efuse.patch` | Fixes a startup abort (`esp_efuse.c:141 assert(s->mirror)`) on every C3 run with `-nic` (a sketch that uses WiFi): the C3 picsimlab machine read the WiFi MAC out of the eFuses (a cold reset of the device) before the eFuse device was realized. The machine now sets up OpenCores Ethernet and the WiFi MAC after the eFuse realization. The unmodified 83a944ce archive has this bug, the distributed 1.2.7 binary does not. (Velxio qemu-source-98580369 guards the eFuse reset instead; this patch fixes the order and leaves `esp_efuse.c`, which the Xtensa build also compiles, untouched.) | Velxio |
| `0006-esp32c6-espressif-import.patch` | The 45 new files of Espressif's ESP32-C6 support (machine, SoC models, headers) exactly as they are in esp-develop 7411393. Nothing builds them until 0007. | Espressif esp-develop `7411393`, unchanged |
| `0007-esp32c6-espressif-soc-models.patch` | Builds the imported ESP32-C6 SoC models and plain `-M esp32c6` machine (clock, interrupt matrix + PLIC with INTR_STATUS, INTPRI, PCR, LP, modem, cache, SPI0 MMU, eFuse, UART, TIMG, SYSTIMER, SPI1, GDMA, SHA/AES/RSA/ECC, USB-Serial-JTAG). Adapted to this tree: the CPU gets the C6-only `has-pma` (PMA CSRs) and `mie-as-bitmap` (mie as the per-line MXIE enable, WFI wake-up) properties and a per-CPU mstatus WARL mask, all inactive on the C3; the C6 subclasses get additive base-class fields with the C3 behaviour as default (UART `rxd_cnt_reg` for the C6 register layout, GDMA `ram_addr`, SPI1 `addr_phase_has_wb_mode`). The ROM blob is not in the patch (§5). | Espressif esp-develop `7411393`, adapted |
| `0008-esp32c3-gpio-pad-count-per-chip.patch` | 0002's GPIO model and the C3 IO_MUX take their pad count from the chip (22 on the C3, 31 on the C6) and, on the C6, reset `FUNCn_OUT_SEL` to 128 (`SIG_GPIO_OUT_IDX`) and `FUNCn_IN_SEL` to 60. Also stops the C3 IO_MUX reading/writing `muxgpios[-1]` on an `IO_MUX_PIN_CTRL` access. | Velxio |
| `0009-esp32c6-usb-serial-jtag-cdc.patch` | The USB-Serial-JTAG CDC port as a connected host sees it: SOF every millisecond (`SOF_INT_RAW`, `FRAM_NUM`), IN packets read on every flush or full 64-byte packet (`SERIAL_IN_EMPTY`), an OUT (host to guest) FIFO (`SERIAL_OUT_RECV_PKT`, `OUT_EP_DATA_AVAIL`; a drop is reported once), the interrupt registers and line; reset clears the FIFOs and sets `CONF0` to 0x4200. Arduino's HWCDC (`Serial` on the XIAO ESP32-C6), IDF's console and esp-println's `auto` mode then write to it. | Velxio |
| `0010-esp32c6-picsimlab-machine.patch` | `esp32c6-picsimlab`: GPIO (31 pads, source 30), IO_MUX, matrix sync, pin out/dir/in through the pinmap; UART0/1 on host uart ids 0/1 and the USB-Serial-JTAG port on id `0x10` (TX through `picsimlab_uart_tx_event(0x10, b)`, RX through `qemu_picsimlab_uart_receive(0x10, ...)`); APB_SARADC (the C3 model) on source 60 for `set_apin` and one-shot reads; eFuse `DIS_USB_SERIAL_JTAG_ROM_PRINT` set so ROM and bootloader text is on UART0 only; exports `velxio_cap_c6 = 1`. The `qemu_picsimlab_*` exports stay defined once, in `esp32c3_picsimlab.c`, and forward to the running machine (`esp_picsimlab_set_machine_ops`). | Velxio |
| `0011-esp32c6-ledc.patch` | C6 LEDC (`hw/misc/esp32c6_ledc.c`, new): 6 low-speed channels, 4 timers at 0x60007000 on source 45, with the C6 fields (5-bit `DUTY_RES`, `CLK_DIV` at bit 5, 25-bit duty, `LEDC_CONF` at 0x1F0, 16-range gamma RAM as storage), every register read back, `DUTY_START` self-clearing with `DUTY_CHNG_END`. It owns `PCR_LEDC_SCLK_CONF` (PCR + 0x38, mapped over the PCR, whose model drops writes; IDF aborts when it reads 0 there). The host sees it as the C3 LEDC: the duty in percent in a `float[16]` table (`get_internals(6)`, channels 0-5), then `picsimlab_dir_pin(-1, 0x5000 \| ch << 8 \| percent)`, raised when a channel's effective duty changes (DUTY / 2^res while `SIG_OUT_EN`, else the idle level); `get_internals(4)` / `(5)` are the channel `CONF0` values and timer frequencies. | Velxio |
| `0012-esp32c6-i2c.patch` | I2C_EXT0 at 0x60004000 on source 50: the ESP32 I2C model (`hw/i2c/esp32_i2c.c`, unchanged) as `I2C_MODEL_ESP32C3` (the C6 has the C3 register map and opcodes) with the `picsimlab_i2c` host slave on its bus, so the host gets `picsimlab_i2c_event(0, addr, event)` as from the C3. Arduino-ESP32 3.x `Wire` (IDF 5.5 `i2c_master`) scans, reads and writes as on the C3. | Velxio |
| `0013-esp32c6-gpspi2.patch` | GPSPI2 at 0x60081000 on source 72 (`C6_ETS_SPI2_INTR_SOURCE`): the ESP32-S3 GPSPI model (`hw/ssi/esp32s3_gpspi.c`, same register map, built into the RISC-V library unchanged) inside a C6 device (`hw/ssi/esp32c6_gpspi.c`) that adds `SPI_DMA_INT_ENA/CLR/RAW/ST/SET` with `TRANS_DONE` (IDF's `spi_master` polls and interrupts on it), and the `picsimlab_spi` host shim (id 0) on its bus: `picsimlab_spi_event(0, mosi << 8)` per byte, `picsimlab_spi_event_batch(0, buf, len)` for write-only transfers, CS0-2 edges as `picsimlab_spi_event(0, ((cs << 1 \| level) << 8) \| 1)`, the classic ESP32 shapes; Arduino's `SPIClass` (polls `CMD.USR`) and an IDF `spi_master` interrupt transaction both complete. `esp32c3_picsimlab.c` gains, additively, the Xtensa library's optional batch callback (a trailing field of the callbacks struct, taken when non-NULL), `picsimlab_spi_cs_events` and `qemu_picsimlab_enable_spi_cs_events()`. | Velxio |
| `0014-esp32c6-rmt.patch` | C6 RMT transmit channels (`hw/misc/esp32c6_rmt.c`, new, the C3/C6 layout): 4 channels (TX 0-1), 48 RAM words each at +0x400, at 0x60006000 on source 49. A channel is paced on the virtual clock in `TX_LIM` chunks (the symbols' real duration from `DIV_CNT` and `PCR_RMT_SCLK_CONF`, PCR + 0x30, which it owns): each word goes to the host as `picsimlab_rmt_event(channel, CONF0, word)`, a frame ending with an all-zero word, then `TX_THR` or `TX_END`. A chunk is read only after the guest took the previous `TX_THR` (cleared it) and had a chunk's time to refill the ping-pong half (bounded when the interrupt is off). Wrap, `ERR`, loop mode with `TX_LOOP` / `LOOP_STOP_EN` (a zero-length pattern does not loop), `TX_STOP` ends a running channel with `TX_END`, both waits bounded, no transmission while `PCR_RMT_SCLK_SEL` is 0. `velxio_cap_c6` becomes 2. | Velxio |
| `0015-esp32c6-ledc-pad-waveform.patch` | New export `qemu_picsimlab_set_ledc_waveform_pads(uint32_t mask)` (bit n = GPIOn, default 0 = no change). For a pad in the mask whose `FUNC_OUT_SEL` carries an LEDC channel, a `QEMU_CLOCK_VIRTUAL` timer drives the channel's real PWM and each edge reaches the host through `picsimlab_write_pin(pin, level)` (`OUT_INV_SEL` applied): high for `DUTY_R / 2^DUTY_RES` of the period from each period start, changes taken at the next period, constant at duty 0 / full / `SIG_OUT_EN` clear (idle level) / timer in reset, held while the timer is paused. Routing is re-checked on every `FUNC_OUT_SEL` write. Callable from any thread, before or after the machine starts. `velxio_cap_c6` becomes 3. | Velxio |
| `0016-esp32c6-uart-c6-layout.patch` | The C6 UART decodes its own `CONF1` (`RXFIFO_FULL_THRHD` 7:0, `TXFIFO_EMPTY_THRHD` 15:8), `TOUT_CONF_SYNC` (0x64: `RX_TOUT_EN` bit 0, `RX_TOUT_THRHD` 11:2), `MEM_CONF` and the `CONF0` FIFO resets (bits 22/23) instead of the C3 layer's C3 layout, in the C6 class (`esp32c6_uart.c`). Before it, UART0/1 never raised `RXFIFO_TOUT` for a short burst, so `Serial1` received nothing. | Velxio |
| `0017-esp32c6-pcr-clock-tree.patch` | The PCR becomes a register file (every `pcr_reg.h` register at its reset value, writable fields kept; the table `esp32c6_pcr_regs.h` is generated from the IDF header) with `esp32c6_pcr_get_clock_hz(pcr, clk)` (source select, enable, divider). UART baud, LEDC, RMT and the timer groups' timer and watchdog clocks follow what the guest programs; the LEDC/RMT PCR overlays are gone; the C3 timer group gets an optional `clk_hz` hook (NULL on the C3). Before: the UART reported twice its baud, a GPTimer on XTAL ran at 2x and the MWDT timed out at half its period. | Velxio |
| `0018-esp32c6-ledc-para-up.patch` | LEDC `TIMER_SEL`, `SIG_OUT_EN` and a pending `DUTY_START` take effect at the channel's `PARA_UP`, `DUTY_RES`/`CLK_DIV` at the timer's; a reset sends 0 % to the host for every channel it last heard non-zero. | Velxio |
| `0019-esp32c6-gpspi2-cs-bit-order.patch` | GPSPI2 drives CS0-CS5 (`MISC` `CSn_DIS`; CS4/5 events carry the full CS number in the data byte) and honours the C6's 2-bit `RD/WR_BIT_ORDER` (LSB first: bytes bit-reversed on the wire, so the host sees wire order). | Velxio |
| `0020-esp32c6-usj-out-packets.patch` | USB-Serial-JTAG OUT data as explicit packets of at most 64 bytes; `SERIAL_OUT_RECV_PKT` is raised whenever a packet becomes the head of the queue. | Velxio |
| `0021-esp32c3-timg-exact-alarm-cadence.patch` | Timer-group alarms keep their period exactly: the sub-tick remainder is carried across counter reads, the auto-reload happens at the alarm instant (not at the callback), and arming an alarm under `-icount` leaves the execution loop so the deadline is seen at once. Shared with the C3 (`esp32c3_timg.c`): a C3 behaviour change, recorded as a bug fix (its GPTimer / MWDT periods ran 2.5 % slow). | Velxio |
| `0022-icount-exact-warp.patch` | `accel/tcg/icount-common.c`: an optional `icount_warp_exact` (default off, so every other machine and the Xtensa library keep QEMU's behaviour) caps the sleep warp of the virtual clock at the next virtual timer, so a timer callback runs at its deadline and not late by the host's scheduling latency. `esp32c6-picsimlab` sets it. | Velxio |
| `0023-esp32c6-cycle-counter-systimer-reset-reasons.patch` | C6: the cycle counter stops in WFI (CPU property `cycles-stop-in-wfi`, off for the C3); SYSTIMER counters restart from 0 on reset and `VALUE_VALID` rises 125 ns after `UPDATE`; reset reasons `rst:0xc` for a CPU reset (`esp_restart`, panic) and `rst:0x3` for `HPSYS_SW_RESET`; the first boot reports `0x15` (USB-Serial-JTAG), as a XIAO flashed over USB does. | Velxio |
| `0024-esp32c6-uart-wire-timing-line-decode.patch` | C6 UART frames leave at wire rate: `TX_DONE` / `ST_UTX_OUT` follow the last stop bit, break (`TX_BRK_DONE` / `TX_BRK_IDLE_DONE`) works, and bytes relayed over a same-board net are decoded from the line waveform, so parity/framing errors and a baud mismatch show up as on silicon (100 B at 115200: 8803 µs, board 8809; `available()` after 1/10/100 B 188/967/8784 µs, board 198/962/8782). `esp32_uart.c` gains a `tx_done_latch` that is off by default (C3 unchanged). | Velxio |
| `0025-esp32c6-gpio-glitch-filter-pin-internals.patch` | C6 GPIO_EXT flex glitch filters (window/threshold per filter), so the characterisation's `gpio_glitch` rows match the board; `get_internals(9)` exposes `GPIO_PINn` (open-drain bit) for the host; `velxio_cap_c6` = 4. | Velxio |
| `0026-esp32c6-pcnt-internal-nets.patch` | New C6 PCNT model (`hw/misc/esp32c6_pcnt.c`): 4 units, edge/level actions, glitch filter (APB 40 MHz, fixed), limits, THRES0/1, ZERO with zero-cross mode, event latches as IDF's ISR reads them, interrupts, `PCR_PCNT_RST_EN` reset. Host input takes one path (set_pin -> flex filter -> GPIO/PCNT/RMT RX) via an input hook in the shared GPIO model (NULL on the C3). Internal nets: `qemu_picsimlab_set_internal_nets(pairs, n)` (atomic, under the BQL) lets LEDC/RMT TX waveforms reach a jumpered pad inside QEMU in guest time. `velxio_cap_c6` = 5. pcnt-c6.bin matches the board. | Velxio |
| `0027-esp32c6-rmt-pad-waveform-rx.patch` | C6 RMT TX symbols played on the pad into internal nets (carrier, idle level, loop passes, TX_STOP/error idle the pad); RMT RX on channels 2/3 (idle threshold, min_ns filter, RX memory/wrap/RX_THR/RX_ERR, MEM_WADDR_EX, end marker as silicon stores it). Carrier demodulator not modelled. `velxio_cap_c6` = 6. rmt-c6.bin matches the board. | Velxio |
| `0028-esp32c6-internal-net-followups.patch` | Review follow-ups to 0026/0027: internal nets set before `qemu_init` are stored, not BQL-locked; an output-enable change resyncs the pad (RMT level or GPIO latch); open-drain pads with latch 1 do not drive a net; a net change resyncs RMT and resumes an unwatched endless loop; RMT RX `last_word` cleared on reset / `MEM_WR_RST`. | Velxio |
| `0029-esp32c6-gpspi2-wire-time-pads-gdma.patch` | C6 GPSPI2 wire time from the PCR SPI2 clock (reproduces silicon's doubled Arduino SPI clock after an IDF `spi_bus_initialize`/`free`), SCLK and CS0 played on the pads while watched, GDMA transfers. spi-c6.bin: 211 results, 0 FAIL against the board. | Velxio |
| `0030-esp32c6-adc-attenuation-calibration.patch` | C6 ADC attenuation and saturation when the voltage is known (`qemu_picsimlab_set_apin_mv(ch, mV)`, or an ADC1 pad's level on an internal net); a raw `set_apin` code is returned unchanged; eFuse block version 2 calibration (no IDF warnings); 21 µs conversion (`analogRead` 36.5 µs as on the board). adc-c6.bin: 69 results, 0 FAIL. | Velxio |
| `0031-esp32c6-usj-sof-frame-boundaries.patch` | USB-Serial-JTAG SOF on fixed 1 ms frame boundaries, so IDF's connection check sees the host connected and HWCDC no longer truncates long lines to 256 bytes. | Velxio |
| `0032-esp32c6-rmt-loop-stop-no-tx-end.patch` | C6 RMT loop stop (`LOOP_STOP_EN`) raises `TX_LOOP` only, not also `TX_END`: IDF finishes on `TX_LOOP` and never clears `TX_END`, so the stale raw bit fired the next run's interrupt before its channel was registered (NULL dereference, the characterise rmt run-2 panic). | Velxio |
| `0033-esp32c6-i2c-general-call-nack.patch` | I2C general call (address 0) is NACKed on the C6 (default-off flag in the shared `esp32_i2c.c`, set by the C6 machine; C3 and Xtensa unchanged); NACK-with-data and `requestFrom`-to-nobody timings match the board within ~5 %. SCL/SDA on the pads and bus timing are not modelled yet. | Velxio |
| `0034-esp32c6-uart-pad-edges-fifo-reset.patch` | C6 UART TX pad edges through the matrix/internal nets, scheduled only for watched pads and quantised to the PCR source clock; routing/direction changes restore the current UART level after the host latch relay. CONF1 FIFO thresholds reset to the hardware value 96, fixing the ~11 ms versus ~2.7 ms delay for 130-byte writes. `velxio_cap_c6` = 7. UART characterisation: 22/24 comparisons match; 921600-baud fractional-divider phase remains a gap. | Velxio |
| `0035-esp32c6-spi-fractional-edge-deadlines.patch` | Preserve fractional SPI half periods and pass scheduled physical edge timestamps through nets to RMT, removing CPU-dispatch jitter from capture. Capability revision 8. SPI: 64/71 hardware comparisons match; 27 boot/IRQ/USB/loopback gates pass. The unfinished I2C wire draft is excluded. | Velxio |
| `0036-riscv-spi-gdma.patch` | Add C3 GP-SPI2 and fix C3/C6 GDMA register banks, active-channel selection, FIFO status, EOF and interrupt handling. Route watched SPI clock and hardware chip-select edges, including held chip selects. Exports `velxio_cap_c3_spi=1`. Exact TX FIFO occupancy remains unverified on hardware. | Velxio |
| `0037-esp32c6-i2c-wire-sequencer.patch` | Sequence C6 I2C pad edges, fractional clock periods, FIFO continuations and repeated starts. Capability revision 9. Hardware comparisons pass at 100/400 kHz. At 1 MHz open-drain rise time and SCL feedback remain unmodelled. The Rust ACK status check remains unresolved. | Velxio |
| `0038-esp32c6-i2c-received-ack.patch` | Latch the received ACK at the ninth write clock. On the C6, `SR.RESP_REC` is set on ACK and cleared on NACK, as measured through JTAG. Capability revision 10. The Rust I2C probe and six Arduino I2C wire tests pass. | Velxio |
| `0039-esp32c6-gdma-tx-fifo-capacity.patch` | Report the measured 24-byte C6 GDMA TX prefetch capacity and full flag. Capability revision 11. | Velxio |
| `0040-esp32c6-gdma-tx-fifo-short-count.patch` | Match the measured C6 GDMA TX FIFO short-count bits and empty status on all three channels. Capability revision 12. | Velxio |
| `0041-esp32c6-uart-fractional-pad-edges.patch` | Match the measured UART fractional cycle positions on C6 TX pad edges. Capability revision 13. | Velxio |
| `0042-esp32c6-uart-queued-frame-timing.patch` | Schedule consecutive UART frames with the measured two prescaled clock cycles after the stop bits. Capability revision 14. | Velxio |
| `0043-esp32c6-uart-frame-completion.patch` | Use the measured fractional bit widths for UART frame completion with whole stop bits. Capability revision 15. | Velxio |
| `0044-esp32c6-uart-clock-gating.patch` | Hold UART TX pad state and pause pending transmit deadlines while the peripheral clock is gated. Capability revision 16. | Velxio |
| `0045-esp-gdma-riscv-semantics.patch` | `esp_gdma.c` (compiled into both libraries): the C3/C6 channel match, `IN_SUC_EOF` and prefetch `FIFO_ST` from 0007/0036/0039/0040 sit behind a class flag the C3 and C6 set, so the ESP32-S3 keeps the archive's GDMA. | Velxio |
| `0046-xtensa-capability-markers.patch` | Exports `velxio_cap_xtensa = 1` and `velxio_cap_s3` from the Xtensa library (section 8). No behaviour change. | Velxio |
| `0047-esp32s3-i2c-analog-master.patch` | ESP32-S3 I2C analog master at 0x6000E000: regi2c transactions complete, `BBPLL_CAL_DONE` and the o-code calibration read done. esp-hal's PLL bring-up waits on them. `velxio_cap_s3` = 2. | Velxio |
| `0048-esp32s3-intmatrix-intr-status.patch` | ESP32-S3 interrupt matrix: sources sharing a CPU line are OR'd, `PRO/APP_INTR_STATUS_0..3`, `CLOCK_GATE`, `DATE`; the map bound check is fixed. `velxio_cap_s3` = 3. | Velxio |
| `0049-esp32s3-gpio-latched-status.patch` | ESP32-S3 `GPIO_STATUS` latches as on the hardware (class flag in the shared `esp32_gpio.c`, set by the S3 only). `velxio_cap_s3` = 4. | Velxio |
| `0050-esp32s3-cpenable-reset.patch` | ESP32-S3 core reset sets `CPENABLE` to 0xff, as the silicon does, so xtensa-lx-rt's interrupt entry can save the FPU state. `velxio_cap_s3` = 5. | Velxio |

What the ESP32-C6 machine does not model yet: RMT carrier demodulation and
`TX_SIM`; SPI slave mode; the LP_I2C and
I2C slave mode; LEDC timer overflow interrupts and stepped fades (a fade
ends on its target at once; the pad waveform, when asked for, is the
target's); the GPIO NMI interrupt source (`GPIO_PCPU_NMI_INT` reads back, nothing is raised); PARLIO (FastLED 3.10 picks it on the C6 unless the sketch defines
`FASTLED_ESP32_HAS_PARLIO 0`, and then hangs in `show()`), MCPWM,
TWAI, I2S, the WiFi / BLE / 802.15.4 radios (`-nic` is never attached),
and the LP core. Deep/light sleep have not been validated. RMT RX, PCNT,
GPSPI2 GDMA and watched LEDC/RMT/SPI/UART pad waveforms are implemented;
remaining precision differences are recorded in the characterisation status.
The UART baud the host is told follows the clock PCR selects (0017).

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

# 2. unpack OUTSIDE any git checkout, then dry-run and apply each patch in
#    order (a patch depends on the ones before it, so it is dry-run on the tree
#    they made: a dry run of every patch against the bare archive fails at 0007)
mkdir -p ~/velxio-qemu && tar xzf qemu-source-83a944ce.tar.gz -C ~/velxio-qemu
cd ~/velxio-qemu/velxio-qemu-83a944ce
for p in "$VELXIO"/docs/qemu-patches/0*.patch; do
  patch -p1 --forward --batch --fuzz=0 --dry-run < "$p" > /dev/null && patch -p1 --forward --batch --fuzz=0 < "$p" \
    || { echo "FAILED $p"; exit 1; }   # stop: do not build a half-patched tree
done

# 3. the stock build script (about 1 min on 32 cores)
PATH=$HOME/.local/bin:$PATH bash build_libqemu-esp32.sh

# 4. check and install (the C6 ROM is not built: it comes from prebuilt/qemu, §5)
nm -D --defined-only build/libqemu-riscv32.so | grep -E 'velxio_cap_|qemu_picsimlab_'
cp build/libqemu-riscv32.so "$VELXIO"/prebuilt/qemu/libqemu-riscv32.so
```

Use `patch`, not `git apply`, unless the tree is its own repository: inside
another git checkout (say, the archive unpacked under the Velxio repo),
`git apply` resolves paths against that repository's root and silently skips
every file outside the current directory, so it can report success having
applied nothing. `--forward` refuses a patch that is already in, and the dry
run stops the loop before anything is half-applied. Keep `libqemu-xtensa.so`
and the ROM blobs from the distributed set. To try the library without
rebuilding the image: `docker cp build/libqemu-riscv32.so velxio-dev:/app/lib/`
(and `docker cp prebuilt/qemu/esp32c6-rom.bin velxio-dev:/app/lib/` once).

A fresh WSL AMD64 build from the staged archive and patches 0001–0044
produced a RISC-V library with SHA-256
`ff60dd8e50ef4ceb88f8585c85d6770909e7d79500fd49092cbaf5661f48cd69`.
The library exported the C6 capability symbol and passed the five queued
UART integration cases using the packaged ROM. Its hash differs from
the staged AMD64 library. The staged binary matches the original WSL build
output. The two source trees compared equal outside build directories,
Git metadata, and Python caches. Both binaries identify GCC 11.4.0 and
list the same dynamic dependencies. Their debug records embed different
build directories, and their executable and data sections also differ.
A fresh build mounted at the original path produced identical `.rodata`
and `.data` sections. Its `.text` still differed. The first differing
instructions came from generated RISC-V decoder code whose field
assignments appeared in a different order. QEMU’s decoder generator uses
Python sets in its dependency ordering. Set `PYTHONHASHSEED=0` for future
builds that need consistent decoder generation.

### Reference build

2026-11-12, Ubuntu 22.04 (WSL), GCC 11.4, glib 2.72:

| File | sha256 |
|---|---|
| distributed `libqemu-riscv32-amd64` 1.2.7 | `f11f7d894b6a6f7f90c62a289b646576ce7763d9baf4c4616dd3acd9f754c7e0` |
| 83a944ce, unmodified | `d21fe3201fa703421617faca0cf14f33465df4d98f402ae2713e30d4979d09a6` |
| 83a944ce + docs/qemu-patches 0001-0005 (the earlier 0005, an eFuse reset guard) | `5933928178fbc1f60bfffe97d25543bc0caba51945bdf0299a08e9d8ef90a8df` |
| 83a944ce + docs/qemu-patches 0001-0010 (then numbered 0001-0009, before 0006 was split; fresh unpack) | `6e37a9732864b88f537bfed1eed0ce06a2de2ef9366d05d17f5105bdbac0a27c` |
| 83a944ce + docs/qemu-patches 0001-0020 (fresh unpack, the C6 peripherals, pad waveform, UART layout, PCR clock tree, review fixes) | `394d18f671aaf085cc5af8ce1d5f121331c74c4a716b6c0eeb2f581a860c7365` |
| 83a944ce + docs/qemu-patches 0001-0023 (fresh unpack, plus exact timers from the hardware characterisation) | `f3e50d3e39522c7d705765738a93093398ae76182f1b5fb38dd4010831ee640e` |
| 83a944ce + docs/qemu-patches 0001-0025 (adds C6 UART wire timing/break/line decode and GPIO glitch filters) | `7cc062a9af03b319e354b373bec14f15b3b18172be6cf087c5fb3d96167e7643` |
| 83a944ce + docs/qemu-patches 0001-0027 (adds C6 PCNT, RMT RX and internal nets; Fable-reviewed) | `528ee5f9c33e542dd291541ef6814aaecd0c09aff4dda828ca8459fb7e39e4d0` |
| 83a944ce + docs/qemu-patches 0001-0031 (adds C6 SPI wire time/GDMA, ADC attenuation/calibration, USJ SOF cadence) | `a97b3b3d813276394550b42bb39cb0a511cabb089fe916f187f55ed8bc1aa3bb` |
| 83a944ce + docs/qemu-patches 0001-0033 (RMT loop-stop fix, I2C general-call NACK) | `58c5d5729d1d4c66eee9ebbdf4d7a4b6e27bd144fa4581ea5249e21fd39650cb` |
| 83a944ce + docs/qemu-patches 0001-0034 (UART TX pad edges and hardware FIFO reset thresholds, capability revision 7) | `e07317dfee55f2c606aa7c7450a12dec314103440e9593172718055b10d0f860` |
| 83a944ce + docs/qemu-patches 0001-0035 (fractional SPI half periods and RMT edge deadlines, capability revision 8) | `2bfc1ceacfb0fdfa79a47783a91268740e56c6ca754d1dd59f679ffaa33cf974` |
| 83a944ce + docs/qemu-patches 0001-0037 (C3/C6 SPI and GDMA, C6 I2C wire sequencer, capability revision 9) | `c546bb1a3cf7b94669c198f1dc80e4e0f4694648b7ed7e26c92fcef068349a8b` |
| 83a944ce + docs/qemu-patches 0001-0038 (C6 I2C received ACK, capability revision 10) | `81435b21fd84d29b18cfa2a26a952dff98be2ddf9b7adcee320bbf0445896756` |
| 83a944ce + docs/qemu-patches 0001-0039 (C6 GDMA 24-byte TX FIFO, capability revision 11) | `39513ee34fe70f610364df750f1e49aca6640f85c64cff245492728b77aabefe` |
| 83a944ce + docs/qemu-patches 0001-0040 (C6 GDMA TX FIFO short-count flags, capability revision 12) | `c070440ca3ee476b4e2adc04fcce287ce7a880d56564762bd872ee3d612868ca` |

An Ubuntu 22.04 Linux ARM64 development build of the same source and
patch stack produced these files:

| File | sha256 |
|---|---|
| `libqemu-riscv32.so` | `2615b3f0fe9ac5f25e75c9f95465af37102dd1e8088da453a46d0f36d2322d86` |
| `libqemu-xtensa.so` | `e679079923210d244df775e2b75377a3e14de3132d345f5714186ced0a88568f` |

That `libqemu-xtensa.so` is stale: 83a944ce lacks the 98580369 fixes the
distributed 1.2.8-1.2.10 carry (camera VSYNC #333, multi-chunk RMT #381, the
S3 GPIO map #405). Do not ship it; build the Xtensa library as section 8 says.

These hashes do not reproduce on another machine: the library embeds build
paths and debug info, and links static glib/slirp from the build host. The
distributed 1.2.7 was built on Ubuntu 24.04 (GCC 13.3, glibc floor 2.38);
these builds need glibc 2.34. Compare the interface instead: the `NEEDED`
list (libgcrypt, libfdt, libz, libm, libc), the exported `qemu_picsimlab_*` /
`picsimlab_*` symbols (`nm -D --defined-only`; the patched build adds only
`velxio_cap_c3_intr_status`, `velxio_cap_c6`, the two internal helpers
`esp_picsimlab_set_machine_ops` / `esp_picsimlab_pinmap`, and from 0013 the
Xtensa library's `picsimlab_spi_event_batch`, `picsimlab_spi_cs_events` and
`qemu_picsimlab_enable_spi_cs_events`, and from 0015
`qemu_picsimlab_set_ledc_waveform_pads`) and the machines (`esp32c3`,
`esp32c3-picsimlab`, `esp32c6`, `esp32c6-picsimlab`).

### Tests

With the library under test as `VELXIO_LIBQEMU_RISCV32` (`esp32c3-rom.bin`
and `esp32c6-rom.bin` beside it), in the dev container or a throwaway one from
the same image:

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

ESP32-C6 (`esp32c6-picsimlab`, images in `VELXIO_C6_PROBES`, the shared
`c6-probes` directory; the Arduino ones compile through the backend if absent).
These skip when the library, `esp32c6-rom.bin`, the worker or an image is
missing; set `VELXIO_REQUIRE_C6=1` to make that a failure:

- `test/backend/integration/test_esp32c6_rust_emulation.py` (the C6 Rust
  gate): the seed template built with `--features esp32c6` (espflash's IDF 6.1
  bootloader) boots, prints, blinks GPIO18 at 2 Hz and switches to fast blink
  through its `#[handler]` GPIO interrupt on GPIO1; `velxio_cap_c6` is
  exported. esp-println's `auto` mode sees the host's SOF and prints on the
  USB-Serial-JTAG port (uart 16), so the checks read the merged stream.
- `test/backend/integration/test_esp32c6_rust_interrupts.py`: the Phase 0
  embassy + esp-rtos and `#[handler]` + busy-wait probes built for the C6.
- `test/backend/integration/test_esp32c6_gpio_interrupts.py`: Arduino
  (XIAO ESP32-C6) `ONLOW` + `INPUT_PULLUP` as on the C3, `FALLING` on GPIO23
  with an output on GPIO22, every pad 0-30 but the USB pair toggling as an
  output, host events timed from the sketch's ready line; HWCDC
  `Serial` on uart 16 from `setup()` on, host input echoed back, `Serial0` and
  the boot text on UART0 only; a generic `esp32c6` board on UART0;
  `micropython-esp32c6.bin` (IDF 5.5.1) boots to a REPL on both ports.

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

The ESP32-C6 uses the same SYSTIMER model and the same rules
(`RISCV_ICOUNT_POLICY` in the worker), measured on `esp32c6-picsimlab`:

| Image | `-icount` | result |
|---|---|---|
| Rust seed / probes (`Delay` 250 ms) | off | 250 ms half-period |
| Rust DHT22 driver (GPIO2) + DHT22 | off / 5 / 6 / 7 | no response / 3 of 3 frames (833 ms half-period) / 6 of 6 frames (387 ms) / checksum errors |
| Arduino XIAO C6, `delay(250)` + two prints | 3 / 4 / off | 292 / 291 / 253 ms per loop |

So: Arduino / ESP-IDF shift 3, Rust off, Rust with a line sensor shift 6.

## 8. One tree for both libraries (libqemu-xtensa, ESP32 and ESP32-S3)

`libqemu-xtensa` 1.2.10 (`138bc5a7…`) was built from Velxio's
`qemu-source-98580369` archive, not 83a944ce. Since 2026-12-08 the whole
`docs/qemu-patches` series applies to 98580369 and that one tree builds both
libraries. The classic ESP32 (and ESP32-CAM, Nano ESP32 as far as the classic
machine goes) keeps the 1.2.10 behaviour: every Xtensa change is either an
ESP32-S3 file or behind a flag only an S3 or C3/C6 class sets.

### Build

In an `ubuntu:24.04` container (GCC 13.3, the toolchain of the distributed
1.2.10; `docs/qemu-build/Dockerfile`), with `PYTHONHASHSEED=0`:

```bash
# context: a directory with qemu-source-98580369.tar.gz and patches/*.patch
#   (copy docs/qemu-patches/0*.patch; they are applied in name order)
curl -fo qemu-source-98580369.tar.gz \
  "https://velxio.dev/api/pro/license/downloads/qemu-source-98580369?key=$VELXIO_LICENSE_KEY"
echo "2ed11c89094bed93059c48981fd23e6a158274fc514e261a980004387d4140e8  qemu-source-98580369.tar.gz" \
  | sha256sum -c -
docker build -f docs/qemu-build/Dockerfile -t velxio-qemu-2404 <context>
id=$(docker create velxio-qemu-2404) && docker cp $id:/out . && docker rm $id
cp out/libqemu-xtensa.so out/libqemu-riscv32.so prebuilt/qemu/
```

The Dockerfile dry-runs every patch before applying it and stops at the first
failure. Check the exports: `nm -D --defined-only libqemu-xtensa.so | grep
velxio_cap_` lists `velxio_cap_xtensa` and `velxio_cap_s3`; the RISC-V library
keeps its `velxio_cap_c3_*` / `velxio_cap_c6` markers.

### ESP32-S3 capability revisions

The worker reads `velxio_cap_s3` (`backend/app/services/esp32_caps.py`); a
library without it is revision 0 (the distributed 1.2.10).

| `velxio_cap_s3` | Patch | Adds |
|---|---|---|
| 1 | 0046 | marker only |
| 2 | 0047 | I2C analog master: an esp-hal (Rust) image reaches `main()` (`rust_boot`) |
| 3 | 0048 | interrupt matrix with OR'd lines and `INTR_STATUS` |
| 4 | 0049 | latched `GPIO_STATUS` |
| 5 | 0050 | `CPENABLE` 0xff at reset: esp-hal `#[handler]` and embassy work (`rust_interrupts`) |

Below revision 2 a Rust S3 image hangs before `main()`; from 2 to 4 it boots
and blinks, but the first interrupt hangs it (at 4: a double exception in
xtensa-lx-rt's `save_context`, `rur.fcr` with `CPENABLE` 0). The worker says
so on the serial monitor.

### Reference build (2026-12-08, ubuntu:24.04, GCC 13.3)

| File | sha256 |
|---|---|
| distributed `libqemu-xtensa-amd64` 1.2.10 | `138bc5a7905601655c9d2d2f40c79a106c98173fd5f8d41c047b9bf095932dcd` |
| 98580369, unmodified | `a49873152119a11f9d24615c85405bc36633a025f846a5a33b4ec369eeba6aee` |
| 98580369 + docs/qemu-patches 0001-0050, `libqemu-xtensa.so` | `94efb296aa73fabfaf0abc51751ce66daa7f630e2d49da1ecc3c514d458a3976` |
| 98580369 + docs/qemu-patches 0001-0050, `libqemu-riscv32.so` | `56c459a8897eb69089f6bcbe6356c5f7b58d56459866313bf40b6fd7ffff8ba2` |

The ubuntu:24.04 build needs glibc 2.38, like 1.2.10 itself: right for the
Docker image, but the WSL backend of the VS Code extension runs on Ubuntu
22.04 (glibc 2.35) and cannot load it. For WSL, build the same tree natively
there (section 7's steps on 98580369 with every patch); that build needs glibc
2.34 and gave `f427b6677c044e0480df16e8524d60e31eda378ee24a7ffd115ec7056a7a8c78`
(xtensa) and `4b400e0aea83a8287d6da1d5abc469a58ad873b839f7e2b914f33d9a520d1cf6`
(riscv32). Copy them to `~/.velxio/qemu/`. Through a WSL backend, the S3 and C6
Rust templates compile, greet, blink and take a button interrupt on them
(`scripts/check-rust-runtime.py`, S3 leg).

As in section 7 the hashes do not reproduce elsewhere; compare interfaces.
The unmodified 98580369 build has the same `nm -D` symbol set, `NEEDED` list,
glibc floor and `-M help` as 1.2.10, and gives the same pass/fail/xfail/skip
set on the Xtensa parity set below.

### Gates

Inside the dev container, with the library under test beside the ROMs:

- Xtensa parity set, identical junit (53 cases) for 1.2.10, unmodified
  98580369 and the patched library: the classic ESP32 and ESP32-S3 columns of
  `test_esp32_component_matrix.py`, `test_esp32_examples_qemu.py`,
  `_gpio25_no_phantom_vsync`, `_qemu_pads`, `_qemu_sd_card` (the four failures
  there fail on 1.2.10 too), plus boot-time and line-sensor timing runs.
- The ESP32-S3 Rust template (blink D10, button D1): "Button pressed" after a
  press, LED still blinking (revision 5).
- The C3/C6 gates of section 7 on the RISC-V library from the same tree.

### Delivery

`prebuilt/qemu/` is gitignored; the image uses local libraries when present
(section 4). Docker builds may pin the Xtensa library with
`QEMU_XTENSA_SHA256_AMD64` / `_ARM64` and require the S3 marker with
`QEMU_REQUIRE_S3=1` (both optional; the RISC-V pair works as before). Until a
patched Xtensa library is hosted on velxio.dev, CI, ARM64 and the desktop
builds keep 1.2.10 (revision 0), where the S3 runs as before and the Rust
lane warns instead of hanging silently.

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
