# DataLens Controller (XIAO ESP32-C6)

Rust (esp-hal) firmware and the wired Velxio circuit for the DataLens button box.

## Wiring

Every switch closes to GND, using the internal pull-up. Every light runs pin → 220 Ω → LED+ (anode), with LED− (cathode) → GND.

| Part | Switch | Light |
|---|---|---|
| Power, mini blue power symbol | D0 (GPIO0) | D3 (GPIO21) |
| Mode, 16 mm blue | D1 (GPIO1) | D4 (GPIO22) |
| Event, 16 mm white | D2 (GPIO2) | D5 (GPIO23) |
| Mode LED 1 (mouse-click mode) | — | D6 (GPIO16) |
| Mode LED 2 (key-event mode) | — | D7 (GPIO17) |

LiPo: JST PH to the XIAO's BAT pads. The simulator has no BAT pads, so only GND is wired there.

## Behaviour (`src/bin/main.rs`)

- **White button:** its light stays on and blinks off for 100 ms on each press.
  - Each press prints `EVENT white <n>` (read by `datalens_button_listener.py`) and then `ACTION mouse-click` or `ACTION key F13`.
- **Blue button:**
  - Short press toggles the mode and prints `MODE 1` or `MODE 2`; exactly one mode LED is lit.
  - Hold for 3 s to start pairing (`PAIRING start`): the blue light blinks for up to 30 s, and a short press cancels it.
  - Bluetooth isn't in this firmware yet.
- **Power button:**
  - Hold for 3 s to turn off (`POWER off`, all lights out); a short press turns it back on.
  - This is a soft off for now. Deep sleep with wake on GPIO0 will come with the Bluetooth firmware.

## Files

- `scene.json` is the circuit (parts, positions, wires). Edit it to move parts or change wiring.
- `make_vlx.py` builds `datalens-controller.vlx` from `scene.json` plus the Rust sources. Re-run it after editing the code:

  ```
  python make_vlx.py
  ```

  Use this rather than VS Code's **Velxio: Export Rust Project**, which exports a bare board with no wiring.

## Run it

- **Simulator:**
  1. Start the Velxio Docker image.
  2. In VS Code, run **Velxio: Open Deployed Simulator**, or open the web app.
  3. Use **Open project** to load `datalens-controller.vlx`, then click Run.
  4. Ctrl-click a button to hold it down.
- **Real board** (needs the esp Rust toolchain, or compile in Velxio and flash the `.bin` at 0x0 with esptool): run `cargo c6` (see `.cargo/config.toml`).
