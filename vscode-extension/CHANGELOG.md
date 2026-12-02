# Changelog

All notable changes to the **Velxio Simulator** VS Code extension are
documented here.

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
