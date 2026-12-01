# Velxio Simulator for VS Code

Simulate Arduino and Raspberry Pi Pico projects inside VS Code. The extension
compiles your sketch with a local Velxio backend (FastAPI + `arduino-cli`) and
runs it in a side panel that hosts the real Velxio canvas: the same board and
part drawings, wiring and AVR / RP2040 emulators as the Velxio web app. Serial
output streams to a VS Code terminal, and what you type there goes back to the
simulated UART.

Everything runs on your machine. No account, sign-in or network service is
involved.

## What runs where

| Board family | In-panel simulation | Notes |
|---|---|---|
| Arduino Uno / Nano / Mega, ATtiny85 | Yes (avr8js) | Compiled by `arduino-cli` (`arduino:avr` core). |
| Raspberry Pi Pico / Pico W | Yes (rp2040js) | Needs the `rp2040:rp2040` core in `arduino-cli`. |
| ESP32 family, Rust on XIAO ESP32-C6 | No | Use **Open Deployed Simulator** or **Run Rust on XIAO ESP32-C6** with a self-hosted Velxio Docker deployment (QEMU lives there). |

## Requirements

- VS Code 1.85 or newer.
- A checkout of this repository's `backend/` with its Python environment
  (`backend/venv` or `backend/.venv`, see the repository README), and
  `arduino-cli` on `PATH` (or set `velxio.arduinoCliPath`) with the cores for
  your boards installed:

  ```bash
  arduino-cli core update-index
  arduino-cli core install arduino:avr
  ```

- When the extension runs from the repository (development host) it finds
  `../backend` on its own. When installed from a `.vsix`, set
  `velxio.backendPath` to that `backend/` folder.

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

## Commands

| Command | Description |
|---|---|
| `Velxio: Open Simulator` | Open the simulator panel. |
| `Velxio: Compile Sketch` | Compile the workspace sketch and load it into the panel. |
| `Velxio: Run Simulation` | Compile, load and start. |
| `Velxio: Stop Simulation` | Stop the running board. |
| `Velxio: Select Board` | Pick the target board (written to `velxio.toml` if the project has one). |
| `Velxio: Open Deployed Simulator` | Open your self-hosted Velxio web app (`velxio.deployedSimulatorUrl`). |
| `Velxio: Run Rust on XIAO ESP32-C6` | Build and run the open Cargo project on a local Velxio Docker deployment. |
| `Velxio: Export Rust Project for XIAO ESP32-C6` | Export the open Cargo project as a `.vlx` file for import into Velxio. |

## Settings

| Setting | Default | Description |
|---|---|---|
| `velxio.defaultBoard` | `arduino-uno` | Board used when neither `velxio.toml` nor `diagram.json` names one. |
| `velxio.backendPath` | `""` | `backend/` folder of a Velxio checkout. Empty = look next to the extension, then in the workspace. |
| `velxio.backendPort` | `0` | Fixed port for the backend (0 = pick a free one). |
| `velxio.arduinoCliPath` | `""` | `arduino-cli` executable or folder, put first on the backend's `PATH`. |
| `velxio.autoStartBackend` | `true` | Start the backend when the panel opens. |
| `velxio.deployedSimulatorUrl` | `http://127.0.0.1:3081` | URL of your Velxio Docker deployment (ESP32 / Rust). |

## Docker deployment (ESP32, Rust)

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
npm run package                     # writes velxio-simulator-<version>.vsix
```

The webview (`webview/`) does not copy the web app: `webview/vite.config.ts`
imports `frontend/src` through the `@velxio` alias, rewrites the app's
root-absolute asset URLs to the webview's resource URI, and copies the board
and part artwork from `frontend/public` into `dist/webview`.

## License

See [LICENSE](LICENSE). The extension bundles code from the Velxio
repository's `frontend/src`, so it is distributed under the same terms as
that repository.
