# Spike: local ESP32-C6 emulation in the open-source build

> Status: decision spike, 2026-11-12. No product code was written.
> Target board: Seeed XIAO ESP32-C6 (`esp32:esp32:XIAO_ESP32C6`).
> Context: the Rust (esp-hal) work on `feat/rust-esp32` already builds the
> same source for the C6 through a cargo feature. A working C6 machine would
> let that Rust code run in local simulation as well.

## Verdict: conditional GO

**GO for an MVP** (boot, GPIO in and out, Serial) built as an
`esp32c6-picsimlab` machine inside Velxio's own QEMU tree. The C6 SoC model
comes from Espressif's `esp-develop` branch. Velxio's picsimlab host hooks get
ported on top of it.

There are two conditions:

1. **The user has to fetch Velxio's GPL QEMU source archive**
   (`qemu-source-<commit>`, see `docs/BUILD-QEMU.md` §1). It needs the user's
   licence key. Upstream `lcgamboa/qemu` is missing Velxio-only pieces the
   backend calls, so it is not a usable base (evidence in §3).
2. **Phase 1 must first get a stock C6 image past the 2nd-stage bootloader in
   our tree.** Espressif's own prebuilt hangs there today (§2.3). If this
   takes more than one session, stop and re-plan.

Estimate: **MVP about 5 sessions. Parity with today's C3 (I2C, SPI, LEDC/PWM,
ADC) about 8–9 sessions.** The full breakdown is in §7.

The cheaper paths (§5) are not a replacement. They are still useful right now
as a **serial-only smoke test** for the Rust C6 builds.

---

## 1. Velxio's `libqemu-riscv32` has no C6 machine

Library: `E:\GitRepos\velxio\prebuilt\qemu\libqemu-riscv32.so`
(43,580,056 bytes, sha256 `f11f7d89…54c7e0`). Inspected with `strings` and
`nm` in WSL Ubuntu-22.04.

- Searching for `esp32c6` / `esp32-c6` / `c6_` finds only unrelated symbols
  (`c6_to_8`, `rsc6_enabled`, `trans_c64_illegal`).
- Machines present: `esp32c3-machine` and `esp32c3-picsimlab-machine`. Nothing
  else from Espressif.
- Device sources compiled in are C3 only: `hw/riscv/esp32c3{,_clk,_intmatrix,_picsimlab}.c`,
  `hw/gpio/esp32c3_gpio.c`, `hw/misc/esp32c3_{ledc,saradc,iomux,…}.c`,
  `hw/i2c/esp32_i2c.c`, `hw/i2c/picsimlab_i2c.c`, `hw/ssi/esp32c3_spi.c`.
- Exported host API (`nm -D --defined-only`):
  `qemu_picsimlab_{register_callbacks,set_pin,set_apin,set_apin_waveform,uart_receive,get_internals,get_TIOCM,flash_dump}`
  and data `picsimlab_{write_pin,dir_pin,i2c_event,spi_event,uart_tx_event,rmt_event,gpio_matrix_cb}`.

**Conclusion:** the C6 cannot run on the shipped binary. A rebuilt library is
required.

## 2. Espressif QEMU really has `-M esp32c6`

### 2.1 Source

`git clone --depth 1 --branch esp-develop https://github.com/espressif/qemu`
gives HEAD `7411393a2f61e6f0b05af00276d30780769e0839` (2026-11-06). `VERSION`
is **9.2.2**, the same base as lcgamboa's `picsimlab-esp32`
(`5bd15ce0b339…`, `VERSION` 9.2.2). Porting files across is therefore mostly
mechanical, with no QEMU-API drift.

- Machine: `hw/riscv/esp32c6.c` (581 lines), `TYPE_ESP32C6_MACHINE = MACHINE_TYPE_NAME("esp32c6")`,
  desc "Espressif ESP32-C6 machine". Kconfig `RISCV_ESP32C6` is `default y`
  for `riscv32-softmmu`.
- Support files: `hw/riscv/esp32c6_{clk,intmatrix}.c`;
  `hw/misc/esp32c6_{aes,cache,i2c_ana_mst,intpri,jtag,lp,modem,pcr,rsa,sha,spi_mem}.c`;
  `hw/char/esp32c6_uart.c`; `hw/gpio/esp32c6_gpio.c`; `hw/nvram/esp32c6_efuse.c`;
  `hw/timer/esp32c6_{timg,systimer}.c`; `hw/ssi/esp32c6_spi.c`;
  `hw/dma/esp32c6_gdma.c`. Also `pc-bios/esp32c6-rom.bin` and
  `include/hw/*/esp32c6_*.h`.
- The ESP32-C61, C5, H2, H4 and P4 also exist in this tree.

### 2.2 Which peripherals are modelled

From the `object_initialize_child` calls in `esp32c6_machine_init`, and the
fallback `create_unimplemented_device("esp32c6.peripherals", 0x60000000, 0x100000)`:

| Peripheral | C6 machine (Espressif) | Notes |
|---|---|---|
| UART0/1 | yes | `esp32c6_uart.c` is a 38-line subclass of `TYPE_ESP32C3_UART` |
| USB-Serial-JTAG | yes | mapped at `0x6000F000`, wired to `serial_hd(2)` |
| SYSTIMER, TIMG0/1 | yes | thin subclasses of the C3 models |
| Interrupt matrix and INTPRI | yes | `esp32c6_intmatrix.c` (389 lines), `esp32c6_intpri.c` |
| PCR, LP domain, cache, SPI1 flash, eFuse, GDMA, SHA/AES/RSA/ECC | yes | enough to boot the ROM |
| **GPIO** | **stub only** | `esp32c6_gpio.c` → `TYPE_ESP32C3_GPIO` → `TYPE_ESP32_GPIO`. In Espressif's tree that is only the strap register (`esp32c3_gpio.c` is 49 lines). No OUT/ENABLE/IN, no pin IRQs, no host hooks. |
| IO_MUX | no | reads as zero (unimplemented) |
| I2C (I2C_EXT) | **no** | only `i2c_ana_mst`, the internal analog-register bus |
| SPI2 (GPSPI) | no | |
| RMT, LEDC, SARADC, TWAI, PCNT, MCPWM | no | all fall into the unimplemented region |
| WiFi / BLE / 802.15.4 | no (openeth only) | |

Espressif's plain C3 machine is the same: its GPIO is also a stub. Everything
Velxio does with C3 pins (output, input, IRQ, GPIO-matrix sync, LEDC, SARADC,
I2C, SPI CS) comes from lcgamboa's and Velxio's additions, not from Espressif.

### 2.3 Prebuilt releases now include it, and the C6 image still hangs in the bootloader

The September 2026 blog claim ("in source, not in prebuilts") **is out of
date**. Release `esp-develop-9.2.2-20261109` (published 2026-11-09) has the
note "Added initial support for ESP32-C6, ESP32-H2, ESP32-C5, ESP32-C61,
ESP32-H4 and ESP32-P4".

I ran the release in WSL. The download was
`qemu-riscv32-softmmu-esp_develop_9.2.2_20261109-x86_64-linux-gnu.tar.xz`,
sha256 `afa59465…164c0`. It ran without root, with the SDL and pulse
libraries unpacked from `apt-get download` through `LD_LIBRARY_PATH`. The
scratch script is not committed.

```
$ qemu-system-riscv32 -M help | grep esp
esp32c3   Espressif ESP32-C3 machine
esp32c5   ...   esp32c6   Espressif ESP32-C6 machine   esp32c61 ...  esp32h2 ...  esp32h4 ...  esp32p4 ...

$ qemu-system-riscv32 -M esp32c6 -nographic        # ROM only, no flash
ESP-ROM:esp32c6-20220919
rst:0x1 (POWERON),boot:0x8 (SPI_FAST_FLASH_BOOT)
invalid header: 0x00000000   ...
```

I booted the repository's own `frontend/public/firmware/micropython-esp32c6.bin`
(MicroPython 1.28.0, **IDF v5.5.1**, chip id `0x0d`, merged image at 0x0,
padded to 4 MB) with `-drive file=…,if=mtd,format=raw`:

```
ESP-ROM:esp32c6-20220919
rst:0x1 (POWERON),boot:0x8 (SPI_FAST_FLASH_BOOT)
SPIWP:0xee
mode:DIO, clock div:2
load:0x40875730,len:0xdbc
load:0x4086b910,len:0xc34
load:0x4086e610,len:0x2e3c
entry 0x4086b910
<no further output — killed after 20 s>
```

In 10 s, `-d unimp` logged **8,555,620 reads of `0x6000E044`** (offset
`0x0e044` in `esp32c6.peripherals`). This is a busy-poll in the IDF 5.5.1
2nd-stage bootloader. On the C6, `0x6000E000` should be the APB_SARADC block.
The likely culprit is the bootloader's entropy source
(`bootloader_random_enable`), which polls an ADC status bit. I did not
confirm the exact register name against `soc/esp32c6/register/` in IDF.
Other reads hit LP_PERI RNG (`0x600B2808`) and `0x60090xxx` (IO_MUX).

**Implication:** "initial support" boots the ROM and loads the bootloader. A
real Arduino/IDF 5.5 C6 image does not reach `app_main` without at least a
SARADC stub. The fix is probably small (one register stub that returns
"done"), but it is unproven. It is the first gate in the plan.

## 3. How `esp32c3-picsimlab` differs from `esp32c3`, and what a C6 port takes

### Getting the source

Velxio's GPL archive (`qemu-source-83a944ce`) needs the licence key, so this
spike **did not fetch it**. It also does not exist anywhere on this machine. As
a proxy I used upstream `lcgamboa/qemu@picsimlab-esp32`. Its C3 file set
matches the debug-path strings in Velxio's `.so` exactly. Velxio's tree is
upstream plus extras, confirmed by checking for symbols:
`picsimlab_gpio_matrix_cb` and `qemu_picsimlab_set_apin_waveform` are exported
by Velxio's library, and `grep` finds **neither** anywhere in upstream. The C6
work has to start from the archive, or the backend features that call those
symbols break.

### What the picsimlab variant adds (upstream `hw/riscv/esp32c3_picsimlab.c`, 1,234 lines, compared with `esp32c3.c` at 694 lines)

It is a forked copy of the machine file, registered as
`MACHINE_TYPE_NAME("esp32c3-picsimlab")`, plus:

1. **Host callback ABI.** It has a callbacks struct and global function
   pointers (`picsimlab_write_pin`, `_dir_pin`, `_i2c_event`, `_spi_event`,
   `_uart_tx_event`, `_rmt_event`), set by `qemu_picsimlab_register_callbacks()`.
   It also exports `qemu_picsimlab_set_pin` / `set_apin` / `uart_receive` /
   `flash_dump` / `get_internals` / `get_TIOCM`. Python's `esp32_worker.py`
   binds these through ctypes.
2. **A real GPIO model.** lcgamboa's `hw/gpio/esp32c3_gpio.c` is 197 lines
   (Espressif's is 49). It has OUT/W1TS/W1TC/ENABLE, per-pin
   `qemu_irq gpios[]`/`gpios_dir[]`, pin interrupts, and a `gpios_sync` IRQ
   that reports `0x1000|n` / `0x2000|n` on IN_SEL/OUT_SEL changes, which drives
   the GPIO matrix.
   `qemu_allocate_irqs(pout_irq_handler / pdir_irq_handler / psync_irq_handler)`
   connects them to the host callbacks through a `pinmap`.
3. **Extra devices instantiated:** `iomux`, `saradc` (feeds `set_apin`),
   `ledc` (with `ESP32C3_LEDC_SYNC`), `TYPE_ESP32_I2C` with
   `I2C_MODEL_ESP32C3` plus a `picsimlab_i2c` slave at 0x00 (where the host
   I2C bridge sits), SPI2/3 with CS lines through `spi_cs_irq_handler`,
   `rtccntl`, `pwrmng`, `ana`, `fe`, `phya`, the WiFi NIC, TWAI, and RGB.
4. **I/O fallback.** It answers the SYSCON / ASSIST_DEBUG / RTC_I2C reads that
   the IDF probes (`esp32c3_io_read` / `esp32c3_io_write`).

### How the xtensa side handles two machines in one library

`libqemu-xtensa.so` contains **only** `hw/xtensa/esp32_picsimlab.c`, yet it
registers both `esp32-picsimlab-machine` and `esp32s3-picsimlab-machine`. The
S3 variant lives in the same file and shares the callback globals. The C6
must do the same: put it inside `esp32c3_picsimlab.c`, or split the ABI into a
shared `picsimlab_riscv_common.c`. A second file that redefines
`qemu_picsimlab_*` and `picsimlab_*` would cause duplicate-symbol link errors
in the one `libqemu-riscv32`.

### Work for `esp32c6-picsimlab`

| Item | Size | Notes |
|---|---|---|
| Import Espressif's ~25 C6 files and the `meson`/`Kconfig` entries into Velxio's tree | S | Both are QEMU 9.2.2. The C6 UART/TIMG/SYSTIMER/GPIO subclass the C3 types, and those are lcgamboa-modified in our tree, so check every override |
| Fix the bootloader hang (SARADC `0x6000E044` and anything after it) until an Arduino C6 blink reaches `setup()` on plain `-M esp32c6` | S–M, **unknown** | The gate. Also check RNG and IO_MUX reads |
| `esp32c6-picsimlab` machine: callbacks, pinmap (31 pins), GPIO at `0x60091000` with the 31-pin bank, IO_MUX at `0x60090000`, sync IRQ | M | The C6 GPIO register layout looks C3-compatible (OUT 0x04, ENABLE 0x20, IN 0x3C, PIN0 0x74, FUNC_IN_SEL 0x154, FUNC_OUT_SEL 0x554), so lcgamboa's C3 GPIO should be reusable with a 31-pin count. **Verify against the C6 TRM** |
| **USB-Serial-JTAG → `picsimlab_uart_tx_event`** | M | On the XIAO C6, Arduino `Serial` is USB-CDC (HWCDC) when "USB CDC On Boot" is enabled. Today the backend only listens to UART0/1. Either route USJ through the uart callback with a new id, or pin the FQBN option to CDC off (`CDCOnBoot=default`), which sends Serial to UART0 |
| SARADC (`analogRead`) | M | C6 register map differs from the C3; `set_apin` hook |
| LEDC (`analogWrite`/PWM) | M | C6 LEDC differs (no HS block, new gamma and timer regs); needs clock gating through PCR rather than SYSTEM |
| I2C_EXT0 at `0x60004000` + `picsimlab_i2c` | M | `esp32_i2c.c` already has a model switch (`I2C_MODEL_*`) |
| GPSPI2 + CS callbacks | M | |
| RMT (NeoPixel) | M–L | The C3 picsimlab does not do RMT either |
| Build `libqemu-riscv32.so` with `build_libqemu-esp32.sh`; add `esp32c6-rom.bin` (from `pc-bios/`) beside it | S | 15–30 min build in WSL |

## 4. What Velxio's backend and frontend need

The frontend already passes `board: 'esp32-c6'` for a C6 family
(`Esp32Bridge.ts:58`, `toQemuBoardType` returns `'esp32-c6'`). The backend
keys off that string.

### Backend

- `backend/app/services/esp32_lib_manager.py:130-139`: add
  `'esp32-c6': 'esp32c6-picsimlab'` (and `'xiao-esp32c6'` for safety) to
  `_MACHINE`, and both to `_RISCV_BOARDS`. Without this, line 259 falls back
  to `esp32-picsimlab` on the **xtensa** library.
- `backend/app/services/esp32_worker.py`: every chip switch is a substring
  test `'c3' in machine`, and `esp32c6-picsimlab` fails all of them.
  - `:695` pinmap: needs `_build_pinmap(31)` (GPIO0–30). Today it would
    default to 40.
  - `:462` `wifi_nic_arg`: the C6 has no radio model, so return `None`.
  - `:663` `icount_shift_for_run`: start with the C3 shift (3) and re-measure.
  - Replace the substring tests with one `chip_family(machine)` helper.
- `backend/app/services/esp32_signals.py` (4 `'c3' in machine` sites and the
  `*_BY_CHIP` tables at `:51,74,143,172,185`): add `esp32-c6` rows for the RMT,
  I2C SDA, UART TX, SPI CS and LEDC GPIO-matrix signal indices. Copy them from
  IDF `components/soc/esp32c6/include/soc/gpio_sig_map.h`. **Do not reuse the
  C3 numbers. They differ.**
- `backend/app/services/esp_qemu_manager.py`: same review for C3-only branches.
- Firmware: `espidf_compiler.py` already builds the C6 with IDF 5.x and an
  arduino-esp32 3.x core (`:1734` `_IDF5_TARGETS`, `:1937`). The bootloader
  offset is 0x0 for RISC-V (`:1738`). The worker's `pad_to_flash_size` and
  `-drive …,if=mtd` path is unchanged.
- ROM blob: add `esp32c6-rom.bin` to the `Dockerfile.standalone:88` loop,
  to `docs/BUILD-QEMU.md` §4/§5, and to `prebuilt/qemu/`.
- Tests: extend the existing worker and signals unit tests with C6 cases.

### Frontend: board registration (kind `xiao-esp32c6`)

The id **must** be `xiao-esp32c6`, so it matches the advert in
`frontend/src/lib/onlineOnlyBoards.ts:288`. Callers hide an advert whose id
is a registered kind (`id in BOARD_KIND_LABELS`, see the file header and
`isOnlineOnlyAdSuppressed` at `:45`).

About 23 files mention `xiao-esp32-c3` today. Each needs a C6 sibling entry.
The main ones:

- `types/board.ts`: `BoardKind`, `BOARD_KIND_LABELS`, FQBN
  `esp32:esp32:XIAO_ESP32C6`; `types/boardOptions.ts`.
- `simulation/Esp32Bridge.ts`: `toQemuBoardType` (`xiao-esp32c6` →
  `'esp32-c6'`); `uart0TxPin` (GPIO16, the XIAO D6/TX pad).
- `components/velxio-components/Esp32Element.ts`: a XIAO-C6 variant as a
  **Web Component with `pinInfo`** (CLAUDE.md rule 6a). The XIAO footprint
  matches the C3, so reuse that drawing with a C6 label and pin names.
- `components/simulator/BoardOnCanvas.tsx` `BOARD_SIZE`;
  `utils/boardGeometry.ts`; `utils/boardPinMapping.ts`;
  `simulation/buses/boardPinTables/index.ts`; `utils/boardProtocols.ts`;
  `simulation/spice/boardPinGroups.ts`; `simulation/LogicFamilies.ts`;
  `simulation/Interconnect.ts`; `store/useSimulatorStore.ts`;
  `components/editor/{EditorToolbar,NewProjectDialog}.tsx`;
  `ComponentPickerModal.tsx`; `data/componentSearchKeywords.ts`;
  `SerialMonitor.tsx`, `Oscilloscope.tsx`, `CircuitPreview.tsx`,
  `SimulatorCanvas.tsx`; `Esp32MicroPythonLoader.ts`
  (`micropython-esp32c6.bin` already ships).
- Pin table (Seeed wiki, **verify before coding**): D0=GPIO0, D1=GPIO1,
  D2=GPIO2, D3=GPIO21, D4/SDA=GPIO22, D5/SCL=GPIO23, D6/TX=GPIO16,
  D7/RX=GPIO17, D8/SCK=GPIO19, D9/MISO=GPIO20, D10/MOSI=GPIO18. User LED is
  GPIO15 (active-low). RF-switch control is GPIO3 and GPIO14 (not broken out).
- Done means: load an example that wires to the board and confirm the wires
  end on the pin tips, not the corner.

## 5. Cheaper alternatives

| Option | What you get | Verdict |
|---|---|---|
| **Espressif prebuilt `qemu-system-riscv32 -M esp32c6`** as a separate process | ROM and bootloader today. UART/USJ only, no GPIO hooks. Velxio's worker is built on `dlopen` + picsimlab callbacks, so this does not plug in | **Use now** as a CI or manual serial smoke test for Rust/IDF C6 images, once the bootloader hang (§2.3) is fixed or bypassed (for example by ELF-loading the app). Not a board in the UI |
| **esp32sim** (MIT, Rust→WASM, in-browser; announced 2026-08) | Third-party write-ups list the C6 as a **"draft"** interpreter with no JIT. Unaudited: I did not read the repo | Not now. Too immature, no picsimlab-style pin API, and integrating it would be a new engine path like the private `esp32c6js` |
| velxio.dev `esp32c6js` | Works | Private. Not available to the OSS build |
| Renode | No C6 platform found | No |

## 6. Risks

1. **Source availability.** The Velxio GPL archive is gated behind a licence
   key, and upstream lacks Velxio-only symbols. Mitigation: the user fetches
   the archive once and stores it outside the repo.
2. **Bootloader hang (§2.3).** The fix might not be one register. Espressif
   calls this "initial support", only three days old. Gate it in Phase 1.
3. **XIAO Serial is USB-CDC by default.** If USJ is not bridged, the Serial
   Monitor stays empty. Pin `CDCOnBoot` off in the FQBN, or model USJ TX.
4. **Signal-index drift.** Every `esp32_signals.py` table is chip-specific.
   Wrong numbers fail silently (no I2C or UART on the pins).
5. **PCR clock gating.** C6 drivers enable clocks through PCR, not SYSTEM.
   Ported C3 LEDC/SARADC/I2C models that check SYSTEM_PERIP_CLK_EN bits will
   read as off.
6. **Maintenance.** Our tree diverges further from both upstreams, and each
   Espressif release needs a re-merge of the C6 files.
7. **No radio.** WiFi 6, BLE and 802.15.4 are out of scope, as on the C3
   today (the C3 has a WiFi NIC; the C6 will not).

## 7. Ordered plan if GO

| # | Step | Sessions |
|---|---|---|
| 0 | User fetches `qemu-source-<commit>` with their key and stores it outside the repo. Build the unmodified archive in WSL and confirm the `.so` matches today's behaviour | 0.5 |
| 1 | Import Espressif's C6 files into the archive tree. Build. Get an Arduino-C6 blink (from `espidf_compiler`) to `setup()` with UART0 output on plain `-M esp32c6`. **Gate: if this is not done in 1 session, stop** | 1 |
| 2 | `esp32c6-picsimlab` inside `esp32c3_picsimlab.c` (shared ABI), 31-pin GPIO + IO_MUX + sync, UART0 tx/rx callbacks, `esp32c6-rom.bin` | 1.5 |
| 3 | Backend: `_MACHINE`/`_RISCV_BOARDS`, `chip_family()` helper replacing `'c3' in machine`, pinmap 31, C6 signal tables, Dockerfile ROM list, tests | 0.5 |
| 4 | Frontend: `xiao-esp32c6` kind + Web Component `pinInfo` + pin tables + FQBN (`CDCOnBoot` off) + an example; verify wires and advert hidden | 1 |
| — | **MVP done: about 4.5–5 sessions.** Rust C6 blink on `feat/rust-esp32` can be checked here | |
| 5 | USB-Serial-JTAG bridge (Serial with CDC-on-boot) | 0.5–1 |
| 6 | SARADC, LEDC, I2C_EXT0 + `picsimlab_i2c`, GPSPI2 + CS | 2–3 |
| 7 | Docs: `RISCV_EMULATION.md` C6 section, `BUILD-QEMU.md` | 0.25 |

## Evidence index

- Velxio lib: `prebuilt/qemu/libqemu-riscv32.so`, sha256 `f11f7d894b6a6f7f90c62a289b646576ce7763d9baf4c4616dd3acd9f754c7e0`.
- Espressif tree: `espressif/qemu@7411393a2f61e6f0b05af00276d30780769e0839` (`esp-develop`, 2026-11-06).
- Espressif release: `esp-develop-9.2.2-20261109`, linux x86_64 tarball sha256 `afa59465495295b8aa4f804768983fa30b0bbf33d0f68a047f9caa436b9164c0`.
- lcgamboa proxy: `lcgamboa/qemu@5bd15ce0b339b57e5b3943f021a8424bac876381` (`picsimlab-esp32`).
- The clones and binaries live in WSL at `~/spike-c6/` (outside the repo). Nothing was built from source in this spike.
