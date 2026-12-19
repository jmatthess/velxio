# Rust compile contract (backend <-> frontend)

The single source of truth for the Rust build lane: the request, the response,
the project path rules and the diagnostics shape. The backend implementation
is `backend/app/services/rust_compiler.py`; the route is
`backend/app/api/routes/compile.py`. It follows the plan's Contract section as
amended by decisions D1 and D4 (2026-11-12). Where this file adds detail the
plan left open, it is marked **(clarification)**.

## Request

`POST /api/compile/start` (async, preferred) or `POST /api/compile/` (sync).
Same body as every other compile, plus:

| Field | Type | Notes |
|---|---|---|
| `language` | `"rust"` | Selects the Rust lane. |
| `board_fqbn` | string | The board's normal FQBN (e.g. `esp32:esp32:XIAO_ESP32C3`, `esp32:esp32:esp32c3`). Must start with `esp32:`. |
| `files` | `[{name, content}]` | Project files with folder paths (`src/bin/main.rs`). Text only. |
| `rust_chip` | `"esp32c3"` \| `"esp32c6"` \| omitted | **Optional.** Overrides the chip taken from the board, to build a download-only image (e.g. a C6 image for a real XIAO C6 while the canvas board is a C3). Omitted = the board's chip. |

The chip table (backend owns the target; the user's files are never rewritten):

| chip | target triple | espflash `--chip` | emulated |
|---|---|---|---|
| `esp32c3` | `riscv32imc-unknown-none-elf` | `esp32c3` | yes |
| `esp32c6` | `riscv32imac-unknown-none-elf` | `esp32c6` | yes, with a C6-capable RISC-V QEMU library and the C6 ROM |

Simulation uses the canvas board's chip. A `rust_chip` override that
targets a different chip produces an image for download.

Any other board chip (classic ESP32, S3, P4...) without a `rust_chip` fails
with "Rust builds support ESP32-C3 and ESP32-C6 only ...".

### Who may send it (CSRF / DNS rebinding)

`/api/compile/` (sync), `/start`, `/elf-to-image` and `/ensure-core`, like
every other route that runs a tool (`/api/compile-chip/`, `/api/compile-rom/`,
`/api/libraries/install|uninstall`, `/api/micropython-libs/fetch`), are
guarded by `app/core/request_guard.py`:

- `Content-Type` must be `application/json` (or `application/*+json`);
  anything else is HTTP **415**. A page in another origin cannot send that
  without a CORS preflight, which the backend does not grant it.
- `Host` must be `localhost`, `127.0.0.1`, `::1`, a `*.localhost` name, the
  host of `FRONTEND_URL`, or a name in `VELXIO_ALLOWED_HOSTS`
  (comma-separated; `*` turns the check off). Otherwise HTTP **403**.
- `Origin` (or, without it, `Referer`), when present, must be the request's
  own origin (same host and port as `Host`; nginx forwards `$http_host`), a
  Vite dev server (`localhost` / `127.0.0.1` ports 5173-5175), a Tauri
  origin, `FRONTEND_URL`, or one in `VELXIO_ALLOWED_ORIGINS`. `null` is
  refused. Otherwise HTTP **403**.
- A request with neither `Origin` nor `Referer` (curl, the MCP server's own
  calls to `127.0.0.1:8001`) passes: browsers always send `Origin` on a
  cross-origin POST.

`GET /api/compile/status/{id}` and the simulation websocket get the
`Host`/`Origin` check (a rebound page could otherwise read results or open
a worker).

## Project path rules (D1)

Paths are relative, `/`-separated. Every file is checked; the first rejected
path fails the whole build with a clear `error`.

**Rejected** (build fails, `error_kind: "compile_error"`):
- absolute paths (`/x`, `C:\x`, `\\x`), `..` components, NUL or control
  characters, backslashes, empty or `.` components (`a//b`, `./a`), a leading
  `~` (the "symlink-like" class);
- `target/**` and any `.git/**` component;
- legacy `.cargo/config` -> "rename it to `.cargo/config.toml`";
- any other `.cargo/**` (deeper than `.cargo/<name>.toml`, a non-`.toml`
  file in `.cargo/`, or a `.cargo/` directory anywhere but the root);
- any file whose content is over **1 MB** (1,048,576 bytes, UTF-8);
- **(clarification)** more than 2000 files, or more than **16 MB** in all.
  nginx accepts compile bodies up to 20 MB (`location /api/compile/`), so
  these limits answer with the contract's error, not an nginx 413.

**Accepted, inert** (accepted, never written to the build workspace):
- `wokwi.toml`, `diagram.json` (root), `README*` (root), `.gitignore` (any
  level), `.vscode/**`, `.github/**`.

**Accepted and written:**
- `Cargo.toml` (**required**; missing -> error), `Cargo.lock`, `build.rs`;
- `src/**` (including `src/bin/**`, `src/lib.rs`);
- `.cargo/config.toml` and any other `.cargo/<name>.toml` (one level only,
  e.g. `.cargo/esp-config.toml`);
- `rust-toolchain.toml` or `rust-toolchain`;
- `*.x` and `*.ld` linker scripts;
- **(clarification)** `.clippy.toml`, `clippy.toml`, `rustfmt.toml`,
  `.rustfmt.toml` (the seed ships `.clippy.toml`);
- **(clarification)** every other path that passes the reject rules (e.g.
  workspace member crates `crates/foo/Cargo.toml`, data files for
  `include_bytes!`, `tests/`, `examples/`). `cargo build` only builds the
  lib and bins, so they are harmless, and path dependencies need them.

Files the previous build wrote but this request does not send are deleted
from the workspace before the build. Exception: when the request sends no
`Cargo.lock` and its `Cargo.toml` is byte-identical to the workspace's, the
lock cargo generated last time is kept, so versions do not drift between
builds.

## How the backend builds

- Environment on **every** cargo / rustup / espflash subprocess (including
  `cargo metadata`): built from an **allow-list**, never the backend's own
  environment (which holds whatever `backend/.env` set). Inherited: `PATH`
  (plus the rustup bin dir), `LANG`, `LANGUAGE`, `LC_*`, `TERM`, `TZ`,
  `TMPDIR`, `SSL_CERT_FILE`/`SSL_CERT_DIR`, the proxy variables, and the
  `CARGO_HTTP_*` / `CARGO_NET_*` network settings listed in
  `rust_compiler._ENV_ALLOW` (no registry tokens). Set:
  `RUSTUP_TOOLCHAIN=1.99.1`, `RUSTUP_AUTO_INSTALL=0`, `RUSTUP_HOME`,
  `CARGO_HOME=/var/cache/cargo`, `CARGO_TARGET_DIR=/var/lib/velxio-build/rust-<chip>/target`,
  `CARGO_TERM_COLOR=never`, `ESPFLASH_SKIP_UPDATE_CHECK=true` (clap takes
  only `true`/`false`), and `HOME`/`USER`/`LOGNAME` of the build user.
  `RUSTFLAGS`, `CARGO_ENCODED_RUSTFLAGS` and `CARGO_BUILD_RUSTFLAGS` are never
  passed or set (config `rustflags` in `.cargo/config.toml` are honoured).
- **Build user.** When the backend runs as root and `VELXIO_RUST_BUILD_USER`
  names an account (the image sets `velxio-build`), cargo, espflash and the
  workspace sync run as that account with no supplementary groups. It owns
  `rust-<chip>/{project,target,out}` and `CARGO_HOME`; root keeps
  `/var/lib/velxio-build` and `rust-<chip>/` and never writes inside a
  directory the build user owns (the sync is a child process running as the
  user; the image and `Cargo.lock` are read back with `O_NOFOLLOW`, regular
  file, one link). The toolchain (`/opt/rust`) is root-owned and read-only
  to it. A configured account that does not exist fails the build
  (`core_install_failed`) rather than building as root; with the variable
  unset a root backend builds as root and logs a warning. A non-root backend
  (a dev host) builds as itself. Build scripts still have network access and
  can read world-readable files in the container.
- If the toolchain file names anything other than `stable` or `1.99.1`, one
  note line is printed on stdout; the pinned toolchain is used regardless.
- Chip check: `cargo metadata --filter-platform <triple>` reads esp-hal's
  enabled chip feature. Matches the chip -> build as is. Otherwise, if the
  root package has a feature named `<chip>`, the build adds
  `--no-default-features --features <chip>,<other defaults>` (this is how the
  seed's C6 build works). The root's other default features are passed back,
  except chip names, defaults that enable another chip (directly, as
  `crate/<chip>`, or through the root's own features) and `dep:` entries; the
  note line names any left out. Otherwise the build fails with "project targets X, board is Y".
  No esp-hal in the graph -> build as is.
- `cargo build --release --target <triple> [--locked] --message-format=json`.
  `--locked` is passed when `Cargo.lock` is sent. **(clarification)** If cargo
  reports the lock is out of date for `Cargo.toml` (the user added a crate;
  cargo 1.99.1 says "cannot update the lock file ... because --locked was
  passed"), the step retries once without `--locked` and prints a note on
  stdout. `cargo metadata` runs first, so that is normally where it happens.
  The lock cargo wrote is returned as `cargo_lock` (see Response) and the
  editor stores it, so the next build is `--locked` again.
- ELF: the `executable` of the bin's `compiler-artifact`. With several bins:
  the package's `default-run`, then the bin named like the package, else the
  error "several binaries; set `default-run` in Cargo.toml".
- Image: `espflash save-image --chip <chip> --merge <elf> rust-<chip>/out/image.bin`,
  then the trailing `0xFF` bytes are trimmed (the worker pads back to the
  flash size).
- One workspace and one lock per chip; builds for the same chip queue.
- Timeout: one 720 s budget for metadata, build, the unlocked retry and
  espflash together. It starts once the chip lock is held, so a build queued
  behind another is not charged for the wait (the wait itself is bounded by
  the frontend's and the MCP's 900 s; on a single-user install a queue is
  rare). The whole process group is killed on timeout (`error_kind:
  "unknown"`); a build script that calls `setsid` itself escapes the group.
- `target/` over 8 GB is wiped before the build.

## Response

Same shape as the ESP-IDF lane (`CompileResponse`), plus `diagnostics`:

| Field | Value |
|---|---|
| `success` | bool |
| `binary_content` | base64 merged flash image (bootloader 0x0, partition table 0x8000, app 0x10000), trailing 0xFF trimmed. Null on failure. |
| `binary_type` | `"bin"` |
| `has_wifi` | always `false` |
| `stdout` | cargo's own status lines (`Updating`, `Compiling`, `Finished`...), note lines, espflash's output (on success including its stderr log, e.g. "Image successfully saved!"). Never diagnostics. |
| `stderr` | each diagnostic's `rendered` text (rustc's human form with `-->` and carets), errors and warnings, in order. If the build failed with **no** compiler error, cargo's error tail goes here instead (e.g. a bad `Cargo.toml`, an unknown crate). |
| `error` | short summary on failure, e.g. `"cargo build failed (2 errors)"`. |
| `error_kind` | set by the backend, never left to the regex classifier (closed set below). |
| `diagnostics` | list, see below. `[]` on a clean build; `null` from non-Rust lanes. |
| `cargo_lock` | **(m1)** Rust only: the `Cargo.lock` cargo left in the workspace when it differs from the one the request sent (or none was sent), else `null`. The editor replaces (or creates) the board's `Cargo.lock` with it (`frontend/src/lib/cargoLock.ts`). |
| `firmware_kind` | `"rust"` on success, `null` on failure and from the other lanes. The browser sends it with the firmware (`start_esp32` / `load_firmware`) so the QEMU worker times the image as Rust (see `docs/BUILD-QEMU.md`, "Busy-wait timing") instead of guessing from its bytes. |

While the job runs, `/api/compile/status/{id}` `stdout` streams
human-readable lines: cargo status lines and each diagnostic's `rendered`
text (no raw JSON).

### `diagnostics[]`

One entry per rustc `compiler-message` whose level is `error` or `warning`
(also `error: internal compiler error`, reported as `error`). Notes, helps and
`failure-note`s are dropped. Location = the message's primary span.

```json
{
  "file": "src/bin/main.rs",
  "line": 53, "col": 20, "end_line": 53, "end_col": 26,
  "level": "error",
  "code": "E0308",
  "message": "mismatched types"
}
```

- `file`: path relative to the project root, exactly as the request named it.
  `null` (and `line`/`col`/`end_line`/`end_col` `null`) when the message has
  no span inside the project (e.g. a linker error, or a span inside a
  registry crate). If the primary span is inside a macro from another crate,
  the backend walks the `expansion` chain to the call site in the project.
- `line`, `col`, `end_line`, `end_col`: 1-based, as rustc reports them
  (`end_col` is exclusive, as Monaco expects).
- `level`: `"error"` or `"warning"`.
- `code`: the rustc code (`"E0308"`, `"unused_variables"`) or `null`.
- `message`: the one-line message (not the rendered block).

### `error_kind` (closed set)

| Kind | When |
|---|---|
| `missing_library` | unresolved crate: rustc E0463, or E0432/E0433 naming an unresolved/unlinked crate; cargo "no matching package", "failed to select a version", a failed crate download. |
| `linker_error` | a "linking with ... failed" message, or `undefined symbol` in the link output. |
| `compile_error` | any other rustc error, a rejected path, a missing `Cargo.toml`, a chip mismatch, a cargo manifest error, an espflash failure. |
| `core_install_failed` | the server cannot build Rust at all: the lane is disabled (`VELXIO_RUST_ENABLE` unset) or cargo / espflash are missing. Rewriting the code cannot fix it. |
| `unknown` | timeout, or a failure nothing above matches. |

## ELF to image

`POST /api/compile/elf-to-image` (JSON):

```json
{ "elf_base64": "<base64 ELF>", "chip": "esp32c3", "board_fqbn": null }
```

- `chip`: `esp32c3` or `esp32c6`. If omitted, derived from `board_fqbn`; if
  both are omitted, `esp32c3`.
- The ELF must be a 32-bit little-endian RISC-V ELF, at most **16 MB**
  decoded (the base64 string at most 22 MB). Violations -> HTTP 413 / 422.
- Needs only `espflash` on the server. Not behind `VELXIO_RUST_ENABLE`:
  that flag exists because a cargo build runs the project's `build.rs` and
  proc-macros, and this endpoint runs no user code, only espflash parsing
  the ELF (as the build user, with the allow-listed environment). espflash
  absent -> HTTP 503.
- Bounded on its own (it is outside the compile queue): at most 2
  conversions at once, a request waits at most 30 s for a slot (then HTTP
  503 "busy"), and espflash is killed after 120 s.
- espflash's stderr log goes to `stdout` on success; `stderr` carries it only
  when the conversion failed.

Response:

```json
{ "success": true, "binary_content": "<base64>", "binary_type": "bin",
  "chip": "esp32c3", "size": 156688, "stdout": "...", "stderr": "", "error": null }
```

`binary_content` is the merged image, trailing 0xFF trimmed, exactly like a
compile result, so the frontend loads it the same way.

## MCP

`compile_project(files, board, language="arduino", rust_chip=None)`. For
`language="rust"` it posts to `/api/compile/start` on the local backend and
polls `/status`; it returns `success`, `error`, `error_kind`, `diagnostics`,
`stderr`, a `stdout` tail and `image_size` (bytes), never `binary_content`.
See `docs/MCP.md`.

## Cargo cache and offline builds

The Docker image includes the Rust toolchain and ESP targets. The Cargo
registry cache lives in the volume mounted at `/var/cache/cargo`. A fresh
cache needs access to the registries used by the project. Run
`cargo fetch --locked` in the project with the image's toolchain and the
same Cargo cache before disconnecting. A target-specific build can leave
out dependencies that Velxio's Cargo metadata step needs. Keep the
populated volume and set `CARGO_NET_OFFLINE=true` on the backend.

The AMD64 standalone image passed the C3 and C6 starter compile and
simulation checks plus the C6 download override with external networking
disabled and a cache prepared this way.

## Verification

The `Rust Build Lane` workflow (`.github/workflows/rust-lane-tests.yml`)
builds the production Dockerfile's `rust-builder` stage and uses its pinned
Rust toolchain, both RISC-V targets, and checksum-verified espflash binary.
It checks frontend/backend seed synchronisation, builds native C3 and C6
projects plus the C6 download override, and converts a real compiled ELF.
`VELXIO_REQUIRE_RUST=1` makes missing tools fail instead of skipping the job.
The workflow's manual `check_packaged_runtime` option builds the standalone
image using the release build credential and the approved AMD64 RISC-V
library checksum. It logs the packaged RISC-V library
and ROM hashes, then builds each chip's starter, verifies the merged image
headers and application chip ID, and logs its SHA-256. It checks the
greeting and LED messages over the simulation WebSocket for native
builds, and requires high and low events from GPIO10 on C3 and GPIO18
on C6. Two simulated button presses must switch to fast and then slow
blink, with one interrupt report per press during the observed loops.
It also validates the C6 download image requested from a C3
board. The workflow then runs the C3 and C6 Rust SPI regressions across
all three DMA channels and the C6 Rust I²C regression at 100, 400 and
1000 kHz against the same image. Missing QEMU capabilities fail these
checks. The workflow retains the source revision, Docker image ID,
hashes and test output in the `rust-runtime-report` artifact for 14 days.
To validate an existing Docker image from a Bash shell, run
`bash scripts/check-rust-runtime-image.sh IMAGE`. The script starts a
temporary container from the resolved image ID with no published ports
and removes it and its anonymous volumes when the check ends.
Add `--peripherals` to run the Rust SPI and I²C regressions from the
same image ID in a second temporary container.
The Docker publish workflow pushes the Linux AMD64 and ARM64 image index
under run-specific candidate tags. Native AMD64 and ARM64 runners pull
their images from GHCR by the same candidate digest and save reports as
`candidate-rust-runtime-report-amd64` and `candidate-rust-runtime-report-arm64`.
Use a manual run of the Docker publish workflow to build and test
run-specific candidate tags on both hosted runners. Release tag promotion
runs only on pushes to `master` after both runners pass the starter and
peripheral tests. It promotes the existing index by digest in GHCR and
Docker Hub. A locally built Linux ARM64 image with
QEMU patches 0001–0040 passed the starter smoke and all seven peripheral
cases on an AMD64 host using Docker's ARM64 emulation. The peripheral
tests use bounded waits for firmware result lines so boot time on a
slower host does not consume a fixed three-second probe window.
To run the same smoke test
against a running development container:

```bash
docker exec -i velxio-dev python - < scripts/check-rust-runtime.py
```

```bash
node scripts/sync-rust-template.mjs --check
VELXIO_REQUIRE_RUST=1 python -m pytest test/backend/integration/test_rust_lane_real.py -v
python -m pytest test/backend/unit/test_rust_compiler.py test/backend/unit/test_rust_build_isolation.py test/backend/unit/test_rust_run_group_posix.py
```

Local verification on 13 November 2026 passed all 154 backend Rust unit tests,
all four real build/image-conversion cases, and 41 Rust-related frontend
tests. The new workflow has been checked locally but has not been run on
GitHub in this session.

The real esp-hal I2C runtime probe is
`test/backend/integration/test_esp32c6_rust_i2c.py`. It exercises a NACK,
96-byte writes, register write/read-back and 64-byte repeated-start reads.
It passes on QEMU patch 0038 (C6 capability revision 10), which implements
the measured `SR.RESP_REC` polarity.
On installed patch 0040, the probe passed functional transfers at
100, 400 and 1000 kHz. The separate 1 MHz board waveform comparison
still reports a shorter SCL high phase in the emulator.
See [C6 characterisation status](ESP32C6_CHARACTERISATION.md).

The C3/C6 esp-hal SPI runtime probe is
`test/backend/integration/test_esp32c6_rust_spi.py`. It builds the actual Rust
project for both chips and all three DMA channels: six runs, each transferring
128 FIFO and 32 DMA patterned buffers over a MOSI/MISO pad net. Checks cover
all four modes, both FIFO bit orders, 1/8 MHz, and lengths through 4097 bytes.
It also verifies C6's separate interrupt-enable banks, C3's combined banks
bit by bit, and that clearing either C3 DMA direction retains its pending peer.

The 0035 library hangs at the first C6 DMA transfer and lacks C3 SPI2.
Patch 0036 adds C3 SPI2 and fixes DMA layout, channel selection, prefetch,
EOF and interrupt handling. All six Rust SPI cases pass with the local
0037 library. Exact TX FIFO occupancy still needs hardware confirmation.
See [the characterisation status](ESP32C6_CHARACTERISATION.md) for verified
build hashes, C3 pad waveform coverage, and remaining hardware checks.
