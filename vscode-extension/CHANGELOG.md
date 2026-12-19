# Changelog

All notable changes to the **Velxio Simulator** VS Code extension are
documented here.

## 0.7.0

- The extension includes the backend, so it works without a Velxio checkout.
  `velxio.backendPath` is now empty by default.
- **Velxio: Set Up** installs what the backend needs: on Windows for Arduino
  and Pico, or in an existing WSL distro for ESP32 and Rust. It opens from a
  walkthrough after install. WSL setup also accepts Ubuntu 24.04.
- The README lists the QEMU files that ESP32 boards need and where to get them.
- The publisher is now `jmatthess`. Uninstall `your-publisher.velxio-simulator`
  first if you have it, or VS Code keeps both.

## 0.6.12

- Drag or delete multiple selected components as a group. Each action uses one undo step.

## 0.6.11

- Ctrl+click selects multiple canvas components. Ctrl+V pastes the parts, and Ctrl+Shift+V also restores matching wires.

## 0.6.10

- Pasting a part into another project reconnects wires to matching parts and compatible board pins.

## 0.6.9

- Copy and paste canvas parts and boards across open Velxio editor tabs.

## 0.6.8

### Added

- DC-DC Boost Converter (adjustable, 2 A): the MT3608-style module, pins
  `VIN+` / `VIN-` (left) and `VOUT+` / `VOUT-` (right), output set by `vout`
  (5-28 V) and shown on the board. In the electrical simulation it holds the
  output while the input is at least about 2 V and draws
  P_out / (efficiency x V_in) from its input.

### Changed

- MAX17048 fuel gauge pins now match the Adafruit #5580 board: header `VIN`,
  `GND`, `SCL`, `SDA`, `INT`, `QStart`; JST connectors − left of +; the JP2
  battery pads `BAT` and `BAT_GND`. Projects using the old `BAT+`, `ALRT`
  and `QSTRT` names are renamed on load.

## 0.6.7

### Added

- XIAO ESP32-S3: the six test pads under the board (TP1-TP6 on the Seeed
  schematic) are pins: `MTMS`, `MTDI`, `MTDO`, `MTCK` (GPIO42/41/40/39),
  `GND.2` and `EN`, drawn dashed on the front above the battery pads.

## 0.6.6

### Added

- XIAO ESP32-S3: the LiPo pads under the board (`BAT+`, `BAT-`) are pins,
  drawn dashed on the front as on the XIAO ESP32-C6. `BAT-` is ground; `BAT+`
  is the battery you wire to it.

## 0.6.5

### Added

- **Seeed XIAO ESP32-S3** board (`xiao-esp32-s3`), for Arduino and Rust.
- **Rust (esp-hal) on the ESP32-S3**: *Velxio: New Project* offers a Rust
  project for the XIAO ESP32-S3 as well as the XIAO ESP32-C6, and Cargo
  projects whose `velxio.toml` names an S3 board build for
  `xtensa-esp32s3-none-elf` with Espressif's `esp` toolchain.
  rust-analyzer gets `RUSTUP_TOOLCHAIN=esp` for those projects. When Windows
  has no `esp` toolchain, the extension shows the espup commands once.
- `setup-wsl.sh` has an opt-in `xtensa` phase that installs the pinned `esp`
  toolchain (1.97.0.0, sha256-checked) for the WSL backend.

### Fixed

- *Export Rust Project* keeps the board from `velxio.toml` instead of always
  writing the XIAO ESP32-C6.

### Needs

- The S3 Rust lane needs a `libqemu-xtensa` with `velxio_cap_s3` 5 or later
  (docs/BUILD-QEMU.md section 8). With the distributed library, an S3 Rust
  image boots, but its interrupts do not work, and the serial monitor says
  so.

## 0.6.4

### Added

- **MAX17048 LiPo Fuel Gauge** (`max17048`) is now the whole Adafruit 5580
  breakout:
  - Its two JST-PH battery connectors are pins (`JST1±`, `JST2±`), wired
    straight through. The battery plugs into one, and the other goes to the
    board's battery pads, so the battery lead is not split.
  - Its two STEMMA QT sockets are pins (`QT1-*`, `QT2-*`: GND, VIN, SDA,
    SCL).
  - The header has the board's VIN and QSTRT pins.
- MAX17048 alerts: VH / VL against VALRT, HD below the ATHD threshold, and
  SC on each 1 % with ALSC. Any of them sets CONFIG.ALRT and pulls the ALRT
  (INT) pin low, on boards that run in the tab and on QEMU boards.
- With VIN on a supply, the breakout's 10 kΩ pull-ups on SDA, SCL and INT
  are on the board pins those lines are wired to.

### Changed

- The MAX17048 part is wider (136 px), to fit the 7-pin header in the
  board's order. Wires attached to it follow its pins.
- The circuit checks treat a part with internally joined pins (the gauge's
  connectors) as a real part, not as wiring: its supply and ground checks
  still run.
- `npm run install:local` builds, packages and installs the extension in one
  step.

## 0.6.3

### Added

- Part: **NeoPixel Strip (WS2812B)** (`neopixel-strip`): 1 to 144 pixels,
  four pixel pitches, white or black PCB, +5V / DIN / GND at the input end
  and +5V / DOUT / GND at the output end. A strip of 1 is a single cut piece.

### Changed

- Addressable parts chain: a strip, single NeoPixel, LED ring or NeoPixel
  matrix whose DIN is wired to another one's DOUT shows the pixels after
  the ones upstream, as a cut WS2812B strip does. A single NeoPixel wired to
  a pin now shows pixel 0 of the stream (it showed the last one).
- ESP32: several WS2812 parts on one pin all receive the frames (only the
  last one attached did).

## 0.6.2

### Added

- Parts: **LiPo Battery (1S, 3.7V)** (`lipo-battery`), a cell whose voltage
  follows its charge, with a Charge slider while it runs; and the
  **MAX17048 LiPo Fuel Gauge** (`max17048`, Adafruit 5580) at 0x36, which
  reads the cell voltage on its BAT+ pin and answers the guest over I2C,
  in the panel and on the ESP32 QEMU backend.

## 0.6.1

### Fixed

- `.vlx` editor: the view no longer snaps back to the top-left corner. The
  canvas's own edits came back as "external" document changes on CRLF files
  (VS Code converts the edit's line endings), so every edit reloaded the
  canvas, and every reload reset pan and zoom. Echoes are now recognised by
  content, a reload of what the canvas already shows is skipped, and only
  the first load of an editor fits the view.
- A middle-button drag that starts on a part or a board now pans (it used to
  drag that item, which also edited the file). Applies to the `diagram.json`
  editor and the side panel too.

## 0.6.0

### Added

- `.vlx` custom editor (default for `*.vlx`): the project on the Velxio
  canvas, loaded and saved with the web app's own `.vlx` importer/exporter.
  Canvas edits dirty the file; save, revert, hot exit and undo/redo are
  VS Code's. Run / Stop / Reset / Serial in its toolbar; Run builds the
  sketch inside the `.vlx`. `Velxio Project` language (JSON highlighting) for
  the text view, and a file icon.
- **Extract .vlx to Folder** and **Export Workspace as .vlx**.
- Optional `diagram.json` editor (**Open in Velxio**), read-only canvas.
- Editor-title Run / Stop / Open in Velxio buttons, explorer context menu
  entries (`.vlx`, `diagram.json`, `.ino`, `Cargo.toml`, `velxio.toml`, project
  folders), a backend status bar item, and the Velxio activity-bar view
  (project, files, examples, actions).
- Run acts on the project the active file belongs to, not only the first
  workspace folder.

## 0.5.0

### Added

- IntelliSense from the real compile flags (arduino-cli compilation database
  for AVR / RP2040, the backend's ESP-IDF `compile_commands.json` for the
  ESP32 family): a `Velxio` configuration in `.vscode/c_cpp_properties.json`
  (merged, never clobbering other configurations), `.vscode/compile_commands.json`
  for clangd, a Windows-side header mirror, `.ino` → C++ with `Arduino.h`
  force-included. Regenerated on open, board change, successful builds and
  `#include` changes; **Velxio: Refresh IntelliSense**;
  `velxio.intellisense.autoGenerate`.
- rust-analyzer settings for esp-hal projects (target triple, chip feature,
  `allTargets: false`) and a one-time hint with the Windows rustup commands.
- **Velxio: New Project** (Arduino sketch for any board, or Rust for the XIAO
  ESP32-C6 from the backend template).
- One-time recommendations for the C/C++ and rust-analyzer extensions.
- `Velxio: Select Board` now always records the board in `velxio.toml`.

## 0.4.0

### Added

- ESP32 family and Rust from VS Code without Docker: the backend runs inside
  WSL2 (`velxio.backendHost`, `velxio.wslDistro`), provisioned by
  `scripts/setup-wsl.sh` / **Velxio: Set Up WSL Backend** under `~/.velxio`
  (ESP-IDF 5.5.4 + arduino-esp32 3.3.10, Rust 1.99.1 + espflash, arduino-cli
  cores, QEMU libraries), mirroring `Dockerfile.standalone`.
- ESP32 boards simulate in the panel through the frontend's Esp32Bridge and
  the backend's QEMU WebSocket; XIAO ESP32-C3 / C6 board kinds.
- A Cargo folder builds with the backend Rust lane and runs in the panel
  (`firmware_kind: rust`), wired from `diagram.json`.
- Compiles go through `/compile/start` + `/compile/status` with live build
  output in the Velxio channel (ESP-IDF cold builds take minutes).
- Loopback relay (`WebviewProxy`) so the backend accepts the webview's
  requests and WebSocket without changing the backend.
- **Velxio: Restart Backend**; Wokwi `board-xiao-esp32-c6` diagrams import.

## 0.3.0

### Breaking

- The license gate is gone. Compile and Run work offline with no account:
  `Velxio: Sign In`, `Paste License Key`, `Sign Out`, `Show License Status`,
  the license status bar item, the `vscode://…/auth` URI handler and the
  `velxio.licenseApiBase` setting were removed.
- `publisher` is now the placeholder `your-publisher` (set your own
  Marketplace publisher ID before publishing).

### Added

- The simulator panel runs the real Velxio canvas, serial monitor and the
  AVR (avr8js) / RP2040 (rp2040js) engines, bundled from `frontend/src`
  (the previous panel was a placeholder). `diagram.json` is imported with
  the web app's own Wokwi importer, so parts and wires land on the right pins.
- Run / Stop / Reset / Serial buttons in the panel; the circuit reloads when
  `diagram.json` changes.
- `velxio.backendPath` setting for installs from a `.vsix`;
  `velxio.arduinoCliPath` and `velxio.autoStartBackend` are now honoured.
- Commands from the main checkout: Open Deployed Simulator, Run Rust on XIAO
  ESP32-C6, Export Rust Project for XIAO ESP32-C6.

### Fixed

- Compilation read `hex` from the backend response (the field is
  `hex_content`), so nothing was ever loaded; RP2040 `.bin` output was ignored.
- Backend readiness probed `/docs`, which moved to `/api/docs`; startup always
  timed out after 30 s.
- The serial terminal was never opened, so serial output was dropped.
- The board is taken from `diagram.json` when `velxio.toml` does not set one.

## 0.2.0

### Breaking

- A **Velxio Pro subscription is now required** to compile or run a
  sketch from inside VS Code. A free **30-day trial** is included and
  starts the first time you sign in. Anonymous compile/run is no longer
  supported — the extension is gated against the license backend on
  every command.

### Added

- `Velxio: Sign In` command — opens `https://velxio.dev/auth/vscode` in
  your browser. After signing in (or creating an account), the page
  hands a license token back to VS Code via the
  `vscode://velxio.velxio-simulator/auth` URI scheme.
- `Velxio: Paste License Key` command — alternative for headless setups
  or shared machines. Keys live in `ExtensionContext.secrets` (OS
  keychain), never in `settings.json`.
- `Velxio: Sign Out` command — clears the stored key.
- `Velxio: Show License Status` command — displays the current plan,
  trial countdown, and renewal date.
- Status bar item next to the board picker shows the current license
  state: `Velxio: Sign in`, `Velxio: Trial Nd`, `Velxio: Pro`, or
  `Velxio: Trial ended` (with the status bar warning/error background
  colour applied automatically).
- New setting `velxio.licenseApiBase` (default `https://velxio.dev`)
  for staging/dev overrides. Leave at the default for production.

### Internal

- New `LicenseService` (`src/LicenseService.ts`) encapsulates secret
  storage, the deep-link nonce flow, validation against
  `/api/pro/license/validate`, and a 60-second in-memory cache so a
  tight compile/run loop doesn't hammer the endpoint.
- The extension is **online-only** by design — validation throws on
  network failure rather than caching a permission grant locally.

### Notes

- Self-hosted Velxio backends do not expose `/api/pro/license/*`. The
  VS Code extension is a velxio.dev product and validates exclusively
  against `https://velxio.dev`. Override `velxio.licenseApiBase` only
  if you are a Velxio developer testing against staging.

## 0.1.0

Initial release. Compile + simulate Arduino / RP2040 / ESP32 sketches
locally from inside VS Code, no auth required.
