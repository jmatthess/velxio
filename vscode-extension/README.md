# Velxio Simulator for VS Code

Simulate Arduino, Raspberry Pi Pico and ESP32 (including the Seeed XIAO
ESP32-C6, in Arduino or Rust) inside VS Code. The extension compiles with a
local Velxio backend and runs the result in a side panel that hosts the real
Velxio canvas: the same board and part drawings, wiring and emulators as the
Velxio web app. Serial output streams to a VS Code terminal, and what you type
there goes back to the simulated UART.

Everything runs on your machine: no account, no Docker.

## Install

1. Download `velxio-simulator-<version>.vsix`, then in VS Code choose
   **Extensions → … → Install from VSIX**. Or run
   `code --install-extension velxio-simulator-<version>.vsix`.
2. Run **Velxio: Set Up** from the Command Palette and pick what you want to
   simulate. You only do this once, and you can run it again to switch.

| | Arduino and Pico, on Windows | ESP32 and Rust too, in WSL |
|---|---|---|
| Install first | [Python 3.10 or newer](https://www.python.org/downloads/) | [WSL](https://learn.microsoft.com/windows/wsl/install) with Ubuntu 24.04 (or 22.04, see below) |
| Set Up installs | Python packages, `arduino-cli`, the AVR, ATtiny and Pico cores | The same, plus ESP-IDF and Rust. About 6 GB and 10-20 minutes |
| You add | Nothing | The [QEMU files](#qemu-files-for-esp32) |

On a fresh Ubuntu, WSL setup may stop and print one `sudo apt-get install` line.
Run that line in Ubuntu, then run **Velxio: Set Up** again.

The backend that compiles sketches ships inside the extension, so you don't
need to clone Velxio. Docker isn't needed either. The extension never installs
WSL: if it is missing, Set Up links to Microsoft's instructions.

On Linux, create `~/.velxio/venv` with the packages in the extension's
`backend/requirements.txt` and put `arduino-cli` on `PATH`.

## QEMU files for ESP32

ESP32 boards run in QEMU, which needs a library and a boot ROM for each chip
family. They are not in the extension or the repository. Arduino and Pico
don't use them.

| File | Needed for | Where to get it |
|---|---|---|
| `libqemu-xtensa.so` | ESP32, ESP32-S3 | velxio.dev, with a free key |
| `esp32-v3-rom.bin` | ESP32 | Espressif |
| `esp32-v3-rom-app.bin` | ESP32 | Espressif |
| `esp32s3_rev0_rom.bin` | ESP32-S3 | Espressif |
| `libqemu-riscv32.so` | ESP32-C3, ESP32-C6 | velxio.dev, with a free key. **For the C6, build it yourself** |
| `esp32c3-rom.bin` | ESP32-C3 | Espressif |
| `esp32c6-rom.bin` | ESP32-C6 | Espressif |

**Two limits of the velxio.dev libraries**, checked on the copies published in
November 2026:

- They need glibc 2.38, so they load on Ubuntu 24.04 but not on 22.04.
- They do not include the ESP32-C6 machine, or the fixes that Rust on the
  ESP32-S3 needs. For those boards, build the libraries with this repository's
  patches: see [BUILD-QEMU.md](https://github.com/jmatthess/velxio/blob/master/docs/BUILD-QEMU.md).
  Build them on the Ubuntu version you run.

Put all the files in `~/.velxio/qemu` inside your WSL distro. From Windows that
is `\\wsl.localhost\<distro>\home\<user>\.velxio\qemu`.

Get a free personal key at
[velxio.dev/license/signup](https://velxio.dev/license/signup), then run this
in the distro:

```bash
mkdir -p ~/.velxio/qemu && cd ~/.velxio/qemu

# Libraries, from velxio.dev
KEY=your-key-here
for lib in libqemu-xtensa libqemu-riscv32; do
  curl -fL -o "$lib.so" "https://velxio.dev/api/pro/license/downloads/$lib-amd64?key=$KEY"
done

# Boot ROMs, from Espressif's QEMU
ROMS=https://raw.githubusercontent.com/espressif/qemu/7411393a2f61e6f0b05af00276d30780769e0839/pc-bios
for rom in esp32-v3-rom esp32-v3-rom-app esp32s3_rev0_rom esp32c3-rom esp32c6-rom; do
  curl -fL -o "$rom.bin" "$ROMS/$rom.bin"
done

sha256sum -c <<'EOF'
9115bbcd03da9f54d3baca5ad94d588a43da54ed332347137ba3dc9010df258b  esp32-v3-rom.bin
6d3240e7cdb1ec9c1d683515e0a8578e9fb8ece3e7736cb9a996512c656e8442  esp32-v3-rom-app.bin
b5c7090cc22efce51c1323cef31ca96fcd673a5b1d1b1017e219d393f2659913  esp32s3_rev0_rom.bin
0de1e65020e803bea0d7443dca149d61895e01fca3bb9c82d073234eebd73f99  esp32c3-rom.bin
91db14c2419391308b108bac0b15fe3442a9c411cdd7f3fb088767c9fbc4b713  esp32c6-rom.bin
EOF
```

Then run **Velxio: Restart Backend**. Set Up lists any file that is still
missing.

## What runs where

| Board family | Build | Simulation |
|---|---|---|
| Arduino Uno / Nano / Mega, ATtiny85 | `arduino-cli` | avr8js, in the panel |
| Raspberry Pi Pico / Pico W | `arduino-cli` (`rp2040:rp2040`) | rp2040js, in the panel |
| ESP32-C3 / XIAO ESP32-C3 / XIAO ESP32-C6 | ESP-IDF 5.5.4 + arduino-esp32 3.3.10 | QEMU (`libqemu-riscv32.so`) in the backend, streamed to the panel over a WebSocket |
| Rust (esp-hal) on ESP32-C3 / C6 | backend Rust lane (cargo + espflash) | QEMU, as above |
| ESP32 / ESP32-S3 (Xtensa) | ESP-IDF | QEMU (`libqemu-xtensa.so`), as above |

## Backend in WSL2 (Windows, default)

On Windows the backend runs inside a WSL2 distro (default `Ubuntu-22.04`; Set Up lets you pick another),
because QEMU's libraries and the ESP32/Rust toolchains are Linux-only. WSL2
forwards `127.0.0.1:<port>` to Windows, so nothing else changes.

1. Run **Velxio: Set Up** and pick WSL. A terminal runs
   `scripts/setup-wsl.sh`, the no-Docker equivalent of `Dockerfile.standalone`:
   everything goes under `~/.velxio` in the distro (Python venv,
   `arduino-cli` + `arduino:avr` / `rp2040:rp2040` / ATTinyCore, ESP-IDF
   v5.5.4 with the esp32/s3/c3/c6 toolchains, arduino-esp32 3.3.10, Rust
   1.99.1 + riscv32 targets + espflash 4.7.0, and `~/.velxio/env.sh`; in a
   checkout, also the QEMU libraries from `prebuilt/qemu`). It takes 10-20 minutes
   and ~6 GB the first time; re-running skips finished steps.
   - It only uses `sudo` when sudo needs no password. Otherwise it prints the
     one `sudo apt-get install …` line for the Ubuntu packages it would have
     added (`python3-venv`, `ccache`, `gperf`, `unzip` on a stock 22.04) and
     carries on without them: a uv-managed CPython 3.12 replaces
     `python3-venv`, the rest are optional (ccache only speeds up rebuilds).
2. The backend source is the copy inside the extension, unless
   `velxio.backendPath` or the open workspace has a Velxio checkout. Nothing is
   written there; build trees, caches and crates live under `~/.velxio`.
3. The extension starts `uvicorn` with `scripts/run-backend-wsl.sh` and
   stops it — with every QEMU worker it spawned — with
   `scripts/stop-backend-wsl.sh` when VS Code closes or on
   **Velxio: Restart Backend**.

With `velxio.backendHost` set to `native` (the Windows choice in Set Up) the
backend runs directly on Windows instead, from `%USERPROFILE%\.velxio`
(AVR / RP2040 only, and without C/C++ IntelliSense generation).

The webview talks to the backend through a loopback relay in the extension
host (`src/WebviewProxy.ts`): the backend refuses the webview's
`vscode-webview://…` origin, so the relay forwards only webview requests,
without that origin, to the backend's HTTP API and simulation WebSocket.

## Getting started

1. Open a folder that contains your sketch (`*.ino`, plus any `.h` / `.cpp`)
   and a Wokwi-format `diagram.json` describing the board, parts and wires.
2. Optionally add a `velxio.toml` to pin the board:

   ```toml
   [velxio]
   version = 1
   board = "arduino-uno"
   ```

   Without it the board comes from `diagram.json`, then from the
   `velxio.defaultBoard` setting.
3. Run **Velxio: Run Simulation** (or the play button in the editor title bar
   of an `.ino` file). The backend starts on a free local port, the sketch is
   compiled, the panel loads the circuit and firmware, and the board starts.
4. Serial output appears in the **Velxio Serial** terminal and in the panel's
   own serial monitor.

Editing `diagram.json` reloads the circuit in the open panel. Edit sources
and run again to rebuild.

**Rust:** open the folder that contains `Cargo.toml` (an esp-hal project such
as `backend/app/services/rust-template`). The language becomes `rust`, the
board defaults to `xiao-esp32c6`, and Run builds with the backend's Rust lane
and boots the image in QEMU. Wire it with a `diagram.json` (Wokwi part type
`board-xiao-esp32-c6`, pins `D0`-`D10`, `3V3`, `GND`, `5V`).

**ESP-IDF build times:** the first build of a board variant takes 1-2
minutes (cold ESP-IDF tree); later builds reuse it.

## .vlx files, diagram.json and the Velxio view

- **`.vlx` opens in the Velxio canvas** (the default editor for `*.vlx`): the
  board, parts, wires and sources of the project, loaded with the web app's
  own importer. Moving parts, wiring and part properties edit the file:
  the tab shows unsaved changes, **Ctrl+S** writes the `.vlx` (the web app's
  exporter, so the file still imports at velxio.dev / your deployment),
  **Ctrl+Z / Ctrl+Y** undo and redo canvas edits, **File: Revert File** drops
  them. The toolbar has Run / Stop / Reset / Serial; Run builds the sketch
  stored in the `.vlx` on the backend and runs it in that editor. **Reopen
  Editor With… → Text Editor** shows the JSON (language `Velxio Project`).
- **Schematic** in the canvas toolbar draws wires between connected pins. It
  uses symbols for supported components, labeled module terminals, junction
  dots, and gaps where independent wires cross. Matching net labels identify
  connections that cannot be routed without ambiguity. **Export SVG** saves
  the diagram generated from the current project wiring.
- **Extract .vlx to Folder** (editor title `…` menu, explorer context menu)
  writes the active board's sources, a `diagram.json`, custom-chip sources,
  `libraries.txt` and `velxio.toml` into a folder named after the file, so
  the build, IntelliSense and git see plain files. **Export Workspace as
  .vlx** does the reverse for a folder project.
- **`diagram.json` stays a text file.** The play button and **Open in
  Velxio** (circuit-board icon in its title bar) show the folder's circuit on
  the canvas (`Reopen Editor With… → Velxio Simulator (diagram.json)`).
  Canvas changes there are not written back to `diagram.json`.
- **Editor title buttons:** Run (and Stop while running) on `.ino`, `.cpp`,
  `.h`, `.rs`, `.py`, `diagram.json`, `velxio.toml` and `Cargo.toml` in a
  Velxio project, and in the canvas editors. Run acts on the project the file
  belongs to (the nearest folder with `velxio.toml`, `diagram.json`,
  `Cargo.toml` or a sketch).
- **Status bar:** the board (click: Select Board) and the backend state
  (stopped / starting / ready / error; click: start, restart, show log, set up
  WSL).
- **Velxio activity bar view:** the project (board, language, backend), its
  files and `.vlx` files, the example gallery (opens an example as an unsaved
  `.vlx`), and the common actions.

## Commands

| Command | Description |
|---|---|
| `Velxio: Open Simulator` | Open the simulator panel. |
| `Velxio: Open in Velxio` | Show a `.vlx`, `diagram.json` or sketch on the Velxio canvas. |
| `Velxio: Extract .vlx to Folder` | Write a `.vlx` project out as sources + `diagram.json` + `velxio.toml`. |
| `Velxio: Export Workspace as .vlx` | Save the folder project (circuit and sources) as one `.vlx`. |
| `Velxio: Backend…` | Start / restart the backend, show its log, set up WSL. |
| `Velxio: Compile Sketch` | Compile the workspace sketch and load it into the panel. |
| `Velxio: Run Simulation` | Compile, load and start. |
| `Velxio: Stop Simulation` | Stop the running board. |
| `Velxio: Select Board` | Pick the target board (written to `velxio.toml` if the project has one). |
| `Velxio: New Project` | Scaffold an Arduino sketch or a Rust XIAO ESP32-C6 project with diagram.json and IntelliSense. |
| `Velxio: Refresh IntelliSense` | Regenerate the C/C++ / rust-analyzer configuration from the real compile flags. |
| `Velxio: Set Up` | Install what the backend needs, on Windows or in WSL. |
| `Velxio: Set Up WSL Backend` | Provision `~/.velxio` in the WSL distro (`scripts/setup-wsl.sh`). |
| `Velxio: Restart Backend` | Stop and start the backend (after setup, or after editing backend code). |
| `Velxio: Open Deployed Simulator` | Open your self-hosted Velxio web app (`velxio.deployedSimulatorUrl`). |
| `Velxio: Run Rust on XIAO ESP32-C6` | Build and run the open Cargo project on a local Velxio Docker deployment. |
| `Velxio: Export Rust Project for XIAO ESP32-C6` | Export the open Cargo project as a `.vlx` file for import into Velxio. |

## Settings

| Setting | Default | Description |
|---|---|---|
| `velxio.defaultBoard` | `arduino-uno` | Board used when neither `velxio.toml` nor `diagram.json` names one. |
| `velxio.intellisense.autoGenerate` | `true` | Regenerate IntelliSense automatically (open, board change, builds). |
| `velxio.backendHost` | `auto` | `wsl` (default on Windows) or `native`. |
| `velxio.wslDistro` | `Ubuntu-22.04` | Distro that hosts the backend in WSL mode. |
| `velxio.backendPath` | `""` | `backend/` folder of a Velxio checkout, for working on Velxio itself. Empty: a checkout next to the extension or in the workspace, else the copy in the extension. |
| `velxio.backendPort` | `0` | Fixed port for the backend (0 = pick a free one). |
| `velxio.arduinoCliPath` | `""` | `arduino-cli` executable or folder, put first on the backend's `PATH`. |
| `velxio.autoStartBackend` | `true` | Start the backend when the panel opens. |
| `velxio.deployedSimulatorUrl` | `http://127.0.0.1:3081` | URL of your Velxio Docker deployment (ESP32 / Rust). |

## Docker deployment (optional)

**Velxio: Open Deployed Simulator** opens the Velxio web app served by your own
Docker deployment, `http://127.0.0.1:3081` by default. For a Cargo project,
**Velxio: Export Rust Project for XIAO ESP32-C6** writes a `.vlx` you can
import there; it includes the Cargo files, sources, crates and linker scripts
and creates a fresh C6 board without circuit wiring.

## Building from source

```bash
cd frontend && npm install          # the webview bundles frontend/src
cd ../vscode-extension && npm install
cd webview && npm install && cd ..
npm run compile                     # type-check + build extension and webview
# build the webview from another checkout's frontend (e.g. one with C6 work):
# VELXIO_FRONTEND_DIR=/path/to/velxio/frontend npm run build
npm run package                     # writes velxio-simulator-<version>.vsix
```

The webview (`webview/`) does not copy the web app: `webview/vite.config.ts`
imports `frontend/src` through the `@velxio` alias, rewrites the app's
root-absolute asset URLs to the webview's resource URI, and copies the board
and part artwork from `frontend/public` into `dist/webview`.

## IntelliSense

**Velxio: New Project** scaffolds an Arduino sketch (board picker, XIAO
ESP32-C6 first) or a Rust esp-hal project for the XIAO ESP32-C6 (from the
backend's `rust-template`), each with `velxio.toml`, a wired `diagram.json`
and `.vscode/extensions.json`, and writes the IntelliSense config.

C/C++ (Microsoft C/C++ extension, or clangd): on open, on board change, after
every successful build, and on **Velxio: Refresh IntelliSense**, the extension
asks WSL for the sketch's real compile command — `arduino-cli compile
--only-compilation-database` for AVR / RP2040, the `compile_commands.json` of
the backend's own ESP-IDF build for the ESP32 family (a board's first open
builds it once) — plus the cross compiler's built-in include dirs and
predefined macros, and writes:

- a `Velxio` configuration in `.vscode/c_cpp_properties.json` (other
  configurations are kept; `compilerPath` is `""` so the Linux cross compiler
  is never run from Windows; `.ino` files force-include `Arduino.h`);
- `.vscode/compile_commands.json` for clangd;
- `files.associations` for `*.ino`.

Headers are read from a Windows-side mirror of the WSL toolchain headers in
`%LOCALAPPDATA%\velxio\intellisense-headers` (about 40 MB for ESP-IDF), kept
current by each refresh: the C/C++ extension does not open include dirs given
as `\\wsl.localhost\...` paths. Turn automatic generation off with
`velxio.intellisense.autoGenerate`.

Rust: rust-analyzer gets `rust-analyzer.cargo.target`
(`riscv32imac-unknown-none-elf` for the C6), the chip feature with
`noDefaultFeatures`, and `allTargets: false`. rust-analyzer runs on Windows,
so it needs Rust there too (the pinned toolchain is plain `1.99.1`, not an
Espressif fork):

```powershell
winget install --id Rustlang.Rustup -e
rustup toolchain install 1.99.1 --profile minimal --component rust-src --target riscv32imac-unknown-none-elf
```

The extension shows these commands once if rustup is missing, and offers to
add the target when rustup is there without it. It recommends the C/C++ and
rust-analyzer extensions once each when they are not installed.

## Known limits

- The QEMU libraries from velxio.dev do not load on Ubuntu 22.04 and have no
  ESP32-C6. See [QEMU files for ESP32](#qemu-files-for-esp32).
- `Run Rust on XIAO ESP32-C6` (the stand-alone Rust panel) still targets
  `velxio.deployedSimulatorUrl`; `Run Simulation` on a Cargo folder is the
  WSL path.

## License

See [LICENSE](LICENSE). The extension bundles code from the Velxio
repository's `frontend/src`, so it is distributed under the same terms as
that repository.
