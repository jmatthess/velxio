# Rust on the ESP32-C3 emulator: Phase 0 findings

Spike date: 2026-11-12, branch `feat/rust-esp32`, run inside the `velxio-dev`
container (image built from `Dockerfile.standalone`: `python:3.12-slim` on
Debian 13, libqemu-riscv32.so from `prebuilt/qemu/`).

**Gate result: PASS.** An esp-hal 1.2 image boots on `esp32c3-picsimlab`,
blinks, takes the button through a GPIO interrupt and prints.

Status (2026-11-12, later the same day): Phase 0 found that no esp-hal
interrupt handler could run and that busy-waits ran ~13x slow, so the first
seed polled the button and slept with a SYSTIMER alarm + `wfi`. Both are fixed
now: the patched `libqemu-riscv32` (`docs/qemu-patches/`, `docs/BUILD-QEMU.md`
"Local patches") models the interrupt status registers, and the worker runs
Rust esp-hal images with `-icount` off. The seed is plain blocking esp-hal:
`Delay` plus a `#[handler]` GPIO-interrupt button. Sections 2-4 below describe
the fixed state.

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
| critical-section | `1.2.0` (in esp-generate's dependency set; the seed shares the button with its interrupt handler through it) |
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
| `src/lib.rs` | esp-generate `#![no_std]` + overlay `pub mod pins;` |
| `src/bin/main.rs` | overlay seed: blink D10 at 2 Hz with `Delay`, button D1 through a `#[handler]` GPIO interrupt (FallingEdge) toggles fast/slow, println. It keeps esp-generate's header attributes and app descriptor. It is the seed's active tab |
| `src/pins.rs` | overlay: XIAO D0..D10 -> GPIO per chip; `velxio_rust::xiao!(peripherals, D10)`, `pins::D`, `pins::CHIP` |
| `Cargo.lock` | overlay, generated (145 packages) |
| `PHASE0.md` | this file: documentation, not a seed file |

Extra modules go in the lib (`src/lib.rs`), not in `src/bin/`: a file in
`src/bin/` would be auto-discovered as a second binary.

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

### 2. esp-hal interrupts work (fixed in libqemu-riscv32)
History: esp-hal's RISC-V trap handler finds the firing peripheral by reading
`INTERRUPT_CORE0_INTR_STATUS_0/1` (`0x600C20F8/0x600C20FC`), and the
distributed library always returned 0 there; `GPIO_STATUS` (0x44) was not
latched either. A GPIO interrupt stormed (17,701 `m_external` traps in ~2 s),
and `SoftwareInterrupt::raise()` spun forever, so every esp-rtos / embassy
program hung in `esp_rtos::start`.

Now: the patched library (`docs/qemu-patches/0001-0003`) returns the raw
source levels in INTR_STATUS, latches `GPIO_STATUS` per pin interrupt type, and
makes `GPIO_PCPU_INT` = `STATUS & INT_ENA`. It exports
`velxio_cap_c3_intr_status`; on a library without it the worker logs one
warning line for a Rust run. Measured: the embassy + esp-rtos probe and the
`#[handler]` probe pass the gate, and unmodified esp-generate 2.0.0 blocking and
embassy templates run (`test_esp32c3_rust_interrupts.py`). Arduino/ESP-IDF C3
results are unchanged.

### 3. Busy-wait timing: real time, because Rust runs with `-icount` off
History: under `-icount 3` a loop polling `Instant::now()` (what `Delay` does)
took 3.35 s per 250 ms. Every SYSTIMER MMIO read mid-block makes QEMU exit and
replay the translation block, so the loop ran at ~10 M guest instructions/s;
shifts 4-6 only scale that, and `shift=auto` averages real time but swings
180-370 ms per period.

Now: `icount_shift_for_run` gives a Rust esp-hal image on the C3 no `-icount`
(guest time = host time), unless a line sensor (DHT22, HC-SR04, IR) is
attached at start, which gets shift 6: guest-timed pulses (a Rust DHT22 driver
decodes every frame) at ~1.6x slower busy-waits instead of ~13x at shift 3. A
line sensor added mid-run prints a `[velxio]` restart note in the serial
monitor. Busy-waits, `Delay`, embassy timers all measure 250 ms +-1 % on host
time (the seed: 251 ms slow, 51 ms fast). Arduino / ESP-IDF images keep shift
3. The worker learns that an image is Rust from the compile lane
(`firmware_kind: 'rust'`), else by scanning it for an esp-hal source path, and
logs which rule it used. Measurements: `docs/BUILD-QEMU.md`, "Busy-wait
timing".

### 4. The seed
`src/bin/main.rs` is ordinary blocking esp-hal: `Delay::delay_millis`, and a
button on D1 that `listen(Event::FallingEdge)`s with an
`Io::set_interrupt_handler` `#[handler]`, which acknowledges the interrupt
(`clear_interrupt`) and sets a flag the loop reads in a critical section. The
interim `src/sleep.rs` (SYSTIMER alarm + `wfi` with interrupts masked, button
polled every 10 ms) is gone. The same code is valid on real C3/C6 silicon.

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
| runs as `esp32c3-picsimlab` on host time (no `-icount`; was `-icount 3` in Phase 0) | PASS |
| boots, prints `Hello from Rust on esp32c3!` + LED lines on UART0 | PASS |
| LED (GPIO10) toggles, alternating states, median half-period 175–400 ms | PASS (251 ms with the interrupt seed; 257 ms with the Phase 0 polling seed) |
| `set_pin` GPIO3 low prints `Button pressed: fast blink` within 1 s, then 25–125 ms | PASS (51 ms) |
| no reset loop: one ROM banner, one app banner, no panic, worker alive, LED still toggling at 28 s+ | PASS |

Negative controls from Phase 0 (on the distributed library):
- embassy/esp-rtos image: 4 of 5 FAIL (hangs before the banner);
- busy-wait + GPIO-interrupt image: 3 of 5 FAIL (13x slow, then storm).
Both pass 5/5 on the patched library with the current worker.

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
