# Rust on the ESP32-C3 emulator: Phase 0 findings

Spike date: 2026-11-12, branch `feat/rust-esp32`, run inside the `velxio-dev`
container (image built from `Dockerfile.standalone`: `python:3.12-slim` on
Debian 13, libqemu-riscv32.so from `prebuilt/qemu/`).

**Gate result: PASS, with one hard limitation.** An esp-hal 1.2 image boots on
`esp32c3-picsimlab` under `-icount 3`, blinks, reads the button and prints.
But **no esp-hal interrupt handler can run** in this emulator (details below).
So the template keeps interrupts masked, sleeps with `wfi`, and polls the
button. Interrupt-driven code, embassy and esp-rtos all hang or interrupt-storm.

## Versions (pinned)

| Item | Version |
|---|---|
| Rust toolchain | `1.99.1` (rustc 58cf8f9c3 2026-10-13), rustup 1.29.3, `--profile minimal` |
| Targets | `riscv32imc-unknown-none-elf` (C3), `riscv32imac-unknown-none-elf` (C6) |
| espflash | `4.7.0` (installed with cargo-binstall 1.27.0; binary sha256 `db64d3e9515dea89a9ee7131d6de2eebd6dd1328561a32751029342bdde146ac`) |
| esp-generate | `2.0.0` (used once to get the project shape; not needed at runtime) |
| esp-hal | `1.2.2` (`~1.2.2`, feature `unstable`) |
| esp-bootloader-esp-idf | `0.6.0` (`esp_app_desc!()`, required by the bootloader) |
| esp-println | `0.18.0` (default features = `auto` + `colors` + `critical-section`, as esp-generate emits it) |
| esp-backtrace | `0.20.0` (`panic-handler`, `println`) |
| critical-section | `1.2.0` (in esp-generate's dependency set; unused by the interim main) |
| esp-riscv-rt / riscv | `0.15.0` / `0.15.0` (via esp-hal) |
| Host linker for build scripts | Debian `gcc 14.2.0` + `libc6-dev` (`apt-get install gcc libc6-dev`) |
| Bootloader in the merged image | espflash's bundled ESP-IDF `v6.1-829` 2nd-stage bootloader |

`Cargo.lock` has 145 packages (step 0 added `critical-section` to the root package's dependency list; no version changed). It was resolved with `rust-version = "1.95"`
(cargo picks MSRV-compatible versions), and it serves both chip features
(`--locked` works for C3 and C6).

## Template layout (D1: esp-generate layout, re-laid in step 0)

Scaffolding: esp-generate 2.0.0 output with
`esp-generate --headless -s --toolchain 1.99.1 -o esp32c3 -o unstable-hal -o esp-backtrace velxio_rust`,
plus a small Velxio overlay. Every overlay block is marked
`--- Velxio overlay ---`.

| File | Origin |
|---|---|
| `build.rs`, `rust-toolchain.toml`, `.cargo/esp-config.toml`, `.clippy.toml`, `.gitignore` | esp-generate, byte-for-byte |
| `.cargo/config.toml` | esp-generate (first part, byte-for-byte) + overlay appended: a C6 runner (`espflash flash --monitor --chip esp32c6`) and the aliases `cargo c6` (run on a real XIAO C6) and `cargo c6-build` |
| `Cargo.toml` | esp-generate: same `[package]`, `[[bin]]`, profiles and dependency set. Overlay: the chip feature moves out of each dependency into `[features]` (`default = ["esp32c3"]`, `esp32c3`, `esp32c6`) |
| `src/lib.rs` | esp-generate `#![no_std]` + overlay `pub mod pins; pub mod sleep;` |
| `src/bin/main.rs` | overlay, **INTERIM** seed: blink D10 at 2 Hz, button D1 polled, println. It keeps esp-generate's header attributes and app descriptor. It is the seed's active tab |
| `src/pins.rs` | overlay: XIAO D0..D10 -> GPIO per chip; `velxio_rust::xiao!(peripherals, D10)`, `pins::D`, `pins::CHIP` |
| `src/sleep.rs` | overlay, **INTERIM**: Sleeper (SYSTIMER alarm + `wfi`, interrupts masked). Deleted, with its `lib.rs` line, when the QEMU interrupt fix lands |
| `Cargo.lock` | overlay, generated (145 packages) |
| `PHASE0.md` | this file: documentation, not a seed file |

`sleep.rs` lives in the lib, not in `src/bin/`: a file in `src/bin/` would be
auto-discovered as a second binary.

The repo-root `.gitattributes` forces LF for `rust-template/**`, so a Windows
checkout stays byte-identical to esp-generate output.

**`scripts/regen-rust-template.sh [TEMPLATE_DIR]`** regenerates with the
pinned esp-generate into a temp dir and checks:
- byte-identical files;
- the `config.toml` and `lib.rs` prefixes;
- `Cargo.toml` package, bin, profiles and dependency set (via `tomllib`, after
  folding the chip features back in).

It exits 0 when everything matches and 1 on drift (with a diff). Verified both
ways: the current template gives OK; a bumped esp-println version plus an
edited rustflag gives two DRIFT lines and rc=1. Run it in the dev container
(the docker cp steps are in its header).

Notes:
- `-Tlinkall.x` comes from `build.rs` (`cargo:rustc-link-arg`).
- esp-generate's `[build] rustflags = ["-C", "force-frame-pointers"]` in
  `.cargo/config.toml` now applies to backend builds as well. `rustc -v` shows
  `-C force-frame-pointers` on the crate; the backend never sets `RUSTFLAGS`,
  so config rustflags are honoured.
- `[build] target = riscv32imc-unknown-none-elf` is overridden by `--target`.
- `rust-toolchain.toml` lists only `riscv32imc` under `targets`. A local user
  running `cargo c6` with the toolchain file in charge gets `riscv32imac` only
  if they `rustup target add riscv32imac-unknown-none-elf`. That is left alone
  so the file stays byte-for-byte.
- Running esp-generate is NOT harmless. With `--toolchain 1.99.1` it installed
  `rust-src` into 1.99.1; without `--toolchain` it installed a whole `stable`
  toolchain. Never run it in the production image. Both were removed again from
  `velxio-dev`.

## Exact build commands (what the backend must run)

Environment, added on top of the backend's own environment, which already
includes the IDF `export.sh` PATH (cargo goes AFTER it; `cc` still resolves to
`/usr/bin/cc`):

```
PATH=$PATH:/root/.cargo/bin
RUSTUP_HOME=/root/.rustup
CARGO_HOME=/var/cache/cargo
RUSTUP_TOOLCHAIN=1.99.1
CARGO_TARGET_DIR=/var/lib/velxio-build/rust-esp32c3/target
CARGO_TERM_COLOR=never
```

```
cargo build --release --target riscv32imc-unknown-none-elf --locked \
      --message-format=json
espflash save-image --chip esp32c3 --merge <elf> out.bin
```

(Phase 0 originally used `json-render-diagnostics`; step 0 below settles on
`json`.)

Then trim trailing `0xFF` (the worker pads it back with `pad_to_flash_size`).

- ELF: `$CARGO_TARGET_DIR/riscv32imc-unknown-none-elf/release/velxio_rust`
  (also the `executable` field of the `compiler-artifact` JSON message).
- Merged image: 4 MiB with defaults (DIO, 40 MHz, 4 MB, partition table:
  nvs / phy_init / factory at 0x10000). App about 91 KB; trimmed image
  156,688 bytes. No `--flash-mode`/`--flash-size` flags were needed. espflash
  prints `App/part. size` to stdout.
- stdout/stderr: see "Step 0 answers" (b) below. With `--message-format=json`,
  stdout carries every compiler message as JSON (spans plus `rendered`), and
  stderr carries only cargo's own lines.
- C6 (built, not emulated), via the feature switch:
  `cargo build --release --no-default-features --features esp32c6 --target riscv32imac-unknown-none-elf --locked`,
  then `espflash save-image --chip esp32c6 --merge ...` (158,816 bytes trimmed
  after step 0).

## Build times (inside velxio-dev, this host)

| Build | Time |
|---|---|
| Toolchain install: apt gcc + rustup 1.99.1 (2 targets) + binstall espflash | 10 s + 13 s + 4 s |
| Cold: empty `CARGO_HOME`, index + downloads + compile | 17.1 s |
| Cold compile, registry already warm, fresh target dir | 11.6 s |
| Warm, after editing `main.rs` | 0.8–1.0 s |
| No-op rebuild | 0.1 s |
| C6 build, warm registry, first build for that triple | 9.9 s |
| `espflash save-image --merge` | < 0.5 s |

Disk: `/root/.rustup` 717 MB, `/var/cache/cargo` 206 MB, target dir 712 MB
after C3 + C6 builds (`debug = 2` in the release profile makes it large; the
ELF is 1.1 MB, the image about 157 KB).

## Emulator findings

### 1. Boot works
The ROM loads the espflash bootloader, which loads the app.
`Hello from Rust on esp32c3!` arrives about 0.23 s after start. No chip-revision,
flash-header, clock or watchdog problems were seen, and there were no resets in
30 s. GPIO output events (`gpio_change`, `gpio_dir`) and pull reports
(`gpio_pull`) work. Input levels from `set_pin` reach `GPIO_IN`.

### 2. esp-hal interrupts cannot be dispatched (the blocker for idiomatic code)
esp-hal's RISC-V trap handler (`interrupt/riscv.rs` `handle_interrupts`) finds
the firing peripheral by reading `INTERRUPT_CORE0_INTR_STATUS_0/1`
(`0x600C20F8/0x600C20FC`). **libqemu's C3 interrupt matrix always returns 0
there.** Measured:
- **GPIO interrupt:** `listen(FallingEdge)` maps source 16 to CPU int 17 (map
  reg `0x600C2040 = 0x11`). After an edge, `GPIO_PCPU_INT` (0x5C) = 0x8, but
  `GPIO_STATUS` (0x44) stays 0 (also not modelled) and INTR_STATUS stays 0. With
  MIE enabled, QEMU logged 17,701 `m_external` traps at one `epc` in about 2 s:
  an interrupt storm. The main loop stops.
- **Software interrupt:** `SoftwareInterrupt::raise()` writes
  `SYSTEM_CPU_INTR_FROM_CPU_0` (0x600C0028), then spins on `is_pending()` (the
  same status register) with interrupts masked. It hangs forever.
  `esp_rtos::start` does this immediately, so **every esp-rtos / embassy program
  hangs before its first line runs**. This was confirmed with both TIMG0 and
  SYSTIMER as the time source, and with icount on and off.

Arduino/ESP-IDF code is unaffected: IDF gives each source its own CPU line and
never reads INTR_STATUS. The interrupt is delivered to the CPU (the line,
MEIP, is raised); only the per-source status readback is missing.

**Proper fix (QEMU side, not in this repo):** make the esp32c3 intmatrix return
the live source levels in `INTR_STATUS_0/1`, and make `GPIO_STATUS` latch edges
(`PCPU_INT` already works). This belongs with the Phase 5 QEMU source work.

### 3. Busy-wait timing is ~13x slow under `-icount 3`
A loop polling `Instant::now()`, which is what `esp_hal::delay::Delay` does,
gave 3.35 s per 250 ms toggle. Each SYSTIMER MMIO read is expensive in icount
mode. With icount off the same image was exactly 250 ms, and the image still
booted without icount. Arduino's `delay()` sleeps in FreeRTOS idle (`wfi`) and
measures about 275 ms.

### 4. The workaround the template uses
`src/sleep.rs`:
- mask interrupts globally (`csrci mstatus, 8`);
- route `SYSTIMER_TARGET0` to a CPU line with `esp_hal::interrupt::enable`;
- arm the alarm and `wfi` until `is_interrupt_set()`, then clear it.

A RISC-V core leaves `wfi` on a pending enabled interrupt even with MIE=0, so
no handler ever runs. This is also valid code on real C3/C6 silicon. Result
under `-icount 3`: 257 ms median half-period at 2 Hz, 52 ms in fast mode. The
button is sampled every 10 ms (polled, not an interrupt).

Risk: it uses the `esp_hal::timer::Timer` trait methods `load_value`, `start`,
`is_interrupt_set` and `clear_interrupt`. These are public but `#[doc(hidden)]`.
`OneShotTimer` has no public "has fired?" query, and `PeriodicTimer::wait`
busy-polls MMIO. The `Cargo.lock` + `~1.2.2` pin protects it for now.

### 5. Serial mode: `auto`
Each esp-println mode was built and run:

| Mode | Velxio worker | Real XIAO C3/C6 |
|---|---|---|
| `uart` | UART0 events, shown | prints on the D6/TX pin only, not on USB |
| `jtag-serial` | **nothing**, no event on any UART id | USB serial |
| `auto` | UART0 (QEMU never sets the USB SOF bit, so it falls back) | USB serial once a host has sent SOF, else UART0 |

Chosen: **`auto`**. It is the only mode that shows output in Velxio and on a
real XIAO's USB port.

The repo's claim that "the engine merges USB-Serial-JTAG into the monitor" is
**not true for this worker and libqemu build**. A control `XIAO_ESP32C3`
Arduino sketch printing through `Serial` (HWCDC) produced no `uart_tx` events
at all; only `Serial0` (UART0) appeared. Rust output therefore arrives as
`serial_output` with `uart: 0`. Phase 3 should confirm that the XIAO-C3 serial
monitor shows UART0 in Rust mode.

### 6. Other observations
- With the busy-wait, embassy and icount-off images, the worker emitted junk
  `ledc_duty` events at boot (channels 7/11/15, duty about 1e24–1e34 %). The
  final template and Arduino emit none.
- The headless worker starts input pins at level 0. The internal pull-up is
  only reported (`gpio_pull`), so the gate first drives the button to 1.
- `esp-generate` ended with "Error: No such file or directory" in the container
  (probably git init or an editor hook). The project files were complete.

## Baseline (existing paths still work)
- App answers on `http://127.0.0.1:3080` (HTTP 200).
- `POST /api/compile/` with an `esp32:esp32:esp32c3` blink sketch succeeded in
  41 s (ESP-IDF lane).
- The worker under `-icount 3` toggled GPIO10 every ~275 ms with serial.

## Gate test
`test/backend/integration/test_esp32c3_rust_emulation.py`, 30 s worker run, one
button press (1 → 0 for 300 ms → 1) 5 s after the first toggle:

| Assertion | Result |
|---|---|
| runs as `esp32c3-picsimlab` with `-icount 3` | PASS |
| boots, prints `Hello from Rust on esp32c3!` + LED lines on UART0 | PASS |
| LED (GPIO10) toggles, alternating states, median half-period 175–400 ms | PASS (257 ms, ~493 toggles) |
| `set_pin` GPIO3 low prints `Button pressed: fast blink` within 1 s, then 25–125 ms | PASS (52 ms) |
| no reset loop: one ROM banner, one app banner, no panic, worker alive, LED still toggling at 28 s+ | PASS |

Negative controls (the same gate on rejected variants):
- embassy/esp-rtos image: 4 of 5 FAIL (hangs before the banner);
- busy-wait + GPIO-interrupt image: 3 of 5 FAIL (13x slow, then storm).

Run inside the container (the image ships neither tests nor pytest):

```
docker cp test/backend/integration/test_esp32c3_rust_emulation.py velxio-dev:/tmp/
docker exec velxio-dev pip install -q pytest
# prebuilt image:
docker exec -e VELXIO_RUST_IMAGE=/tmp/p0/tpl-c3.bin velxio-dev \
    python -m pytest -v -p no:cacheprovider /tmp/test_esp32c3_rust_emulation.py
# or build the template (needs it at /app/app/services/rust-template, i.e. after Phase 2):
docker exec -e CARGO_HOME=/var/cache/cargo velxio-dev \
    python -m pytest -v -p no:cacheprovider /tmp/test_esp32c3_rust_emulation.py
```

## Step 0 answers (2026-11-12, after the D1 re-lay)

All of these were run in `velxio-dev` with only the backend overrides:
`RUSTUP_TOOLCHAIN=1.99.1`, `CARGO_HOME=/var/cache/cargo`, `CARGO_TARGET_DIR`,
`--target`, `--locked`. No `RUSTFLAGS` and no `CARGO_ENCODED_RUSTFLAGS` were
set (`env | grep -ci rustflags` = 0). The literal esp-generate
`.cargo/config.toml` and `rust-toolchain.toml` were in place.

- **C3:** `cargo build --release --target riscv32imc-unknown-none-elf --locked`
  succeeds: 12.2 s on a fresh target dir with a warm registry, 0.7–0.9 s warm.
  App 91,968 bytes.
- **C6 (feature switch):**
  `--no-default-features --features esp32c6 --target riscv32imac-unknown-none-elf --locked`
  succeeds in 12.7 s, and `espflash save-image --chip esp32c6 --merge` gives a
  158,816-byte trimmed image.

**(a) Is `[unstable] build-std` ignored on stable without `rust-src`? YES,
silently.**
- `rust-src` was removed from 1.99.1
  (`rustup component list --installed` shows no rust-src).
- A clean build with the generated config still succeeded (rc 0).
- The log has zero `Compiling core` / `Compiling compiler_builtins` lines; the
  prebuilt `core` from `rust-std-riscv32imc` is used.
- There was no warning about the `[unstable]` table on stdout or stderr.
- Control: `-Zbuild-std=core` on the command line is rejected ("the `-Z` flag
  is only accepted on the nightly channel"). So on stable, the config table is
  dropped without a word, and the image needs no `rust-src`.
- Afterwards `rust-src` was still absent: with `RUSTUP_TOOLCHAIN` set, rustup
  does not install the toolchain file's `components`.

**Toolchain file override: YES.**
- With `rust-toolchain.toml` changed to `channel = "nightly-2026-10-01"`,
  `RUSTUP_TOOLCHAIN=1.99.1 rustup show active-toolchain` prints
  `1.99.1-x86_64-unknown-linux-gnu (overridden by environment variable RUSTUP_TOOLCHAIN)`,
  `cargo -V` reports 1.99.1, and the build succeeds.
- Without the variable, `RUSTUP_AUTO_INSTALL=0 rustup show active-toolchain`
  errors that the file names an uninstalled toolchain.
- **Hazard:** any rustup proxy (`cargo`, `rustc`, `rustup toolchain list`...)
  run in the project directory WITHOUT `RUSTUP_TOOLCHAIN` *auto-installs* the
  file's toolchain (it happened once here: a 1.101 nightly, removed again). So
  every subprocess Phase 1 starts must carry `RUSTUP_TOOLCHAIN`; that includes
  `cargo metadata`. As a safety net, also set `RUSTUP_AUTO_INSTALL=0`.

**(b) `--message-format=json` vs `json-render-diagnostics`: use `json`.**
Tested with an error (`let bad: u32 = "text";`) and, separately, a warning
(an unused variable).

| | `json` | `json-render-diagnostics` |
|---|---|---|
| stdout | `compiler-artifact` (151), `build-script-executed` (27), **`compiler-message`** for every warning and error, `build-finished {success}` | the same, but **no `compiler-message`** at all |
| compiler message content | `message.level`, `message.code.code` (e.g. `E0308`, `unused_variables`), `message.message`, `message.spans[]` with `is_primary`, `file_name` (`src/bin/main.rs`, relative to the package), `line_start`/`column_start`/`line_end`/`column_end`, and **`message.rendered`** (the full human text with the `-->` arrow and the caret art) | rendered text only, written to stderr |
| stderr | **only cargo's own lines**: `Compiling velxio_rust v0.1.0 (...)`, `Finished ...` on success; `Compiling ...` + `error: could not compile ... due to 1 previous error` on failure. On a cold build also `Updating`, `Locking`, `Downloading`, `Downloaded` | cargo's lines plus all rendered diagnostics, interleaved |

The error produced two JSON messages: the `error` E0308 with primary span
`src/bin/main.rs:53:20-53:26`, and a `failure-note` ("For more information
about this error...") with no spans. Filter on `level in (error, warning)` and
a primary span. The `executable` of the bin's `compiler-artifact` is the ELF
path. So D4 works as written:
- diagnostics come from the `compiler-message` primary spans;
- the stderr shown to the user is each `rendered` text;
- all of cargo's stderr goes to stdout, except the tail when the build fails
  with no compiler errors.

**Gate on the re-laid template: 5/5 PASS.**
- Built by the test itself: cargo build 11.4 s, 491 toggles, median
  half-period 258 ms slow and 52 ms fast.
- Run again on the exact probe image `gate-template-c3.bin`: 5/5.

**Probe images for the QEMU fix:** `E:\GitRepos\velxio-shared\rust-probes\`
holds `gate-template-c3.bin`/`.elf`, `neg-embassy-esp-rtos.bin`,
`neg-busywait-gpio-irq.bin`, the negative controls' sources, `probe.py`, and a
README with the expected results before and after the fix, plus sha256 sums.
