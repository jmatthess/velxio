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

LiPo: soldered to the XIAO's BAT+ / BAT- pads on the underside (it charges over USB-C through them).

With the MAX17048 fuel gauge (`datalens-controller-v2.vlx`), chain the power through the gauge instead of splitting the battery leads: LiPo → gauge JST2, gauge JST1 → XIAO BAT+ / BAT- (in the simulator these are the gauge's `JST1+` / `JST1-` / `JST2+` / `JST2-` pins along its top edge; either connector works for either end). The gauge's I2C is SDA → D9, SCL → D10, and VIN → 3V3: VIN powers the breakout's pull-ups on SDA, SCL and INT. INT (`ALRT`) is left unwired; the firmware doesn't read the gauge yet. The two JST connectors on the gauge board are connected straight through, and the chip only measures the voltage across them, so it's the same circuit with one wire per pad. Check the JST lead's polarity (red to BAT+) at both ends.

## Behaviour (`src/bin/main.rs`, button logic in `src/controller.rs`)

- **White button:** each press beeps the passive piezo on D8 (GPIO19, 330 Ω series resistor to piezo, other terminal to GND) once at 2 kHz for about 50 ms, even when disconnected. Its light blinks off for 100 ms on each press; the current mode's LED blinks off (at least 200 ms) to show which action was sent. With Bluetooth (`cargo c6`) the light is only on while a PC is connected; the builds without Bluetooth keep it on.
  - Each press prints `EVENT white <n>` (read by `datalens_button_listener.py`) and then `ACTION mouse-click` or `ACTION key F13`.
  - With Bluetooth (`cargo c6`) and a paired PC connected, it also sends that action: mode 1 a left mouse click (button down, then up), mode 2 key F13 (down, then up). When nothing is connected, only the serial lines are sent.
- **Blue button:**
  - Short press toggles the mode and prints `MODE 1` or `MODE 2`; exactly one mode LED is lit.
  - Its light shows the Bluetooth link: solid when a PC is connected (over an encrypted, paired link), a fast blink while Bluetooth is advertising for pairing, a slow pulse (1 s on, 2 s off) otherwise. The builds without Bluetooth never connect, so it always pulses.
- **Pairing:** hold power and blue together for 2 s (`PAIRING start`).
  - The controller drops any connected PC and shows up as **DataLens Controller** under Windows' **Add a device → Bluetooth**. Pairing is "Just Works": there's no PIN.
  - Pairing ends when a PC pairs (`PAIRING done`), on a short blue press (`PAIRING cancel`), or after 30 s (`PAIRING timeout`).
  - Only one PC is remembered: a new pairing replaces the old one. While pairing, a PC that's already paired and tries to reconnect is dropped, so it can't take the slot from the new PC. If you removed the controller in Windows, that PC simply pairs again.
- **Reconnecting:** outside pairing, once a PC is paired the controller advertises (without being discoverable) so that PC reconnects by itself, including after a reset or wake from deep sleep. Any other PC that connects is dropped. With no paired PC it doesn't advertise at all.
- **Power button:**
  - Hold for 3 s to turn on or off (`POWER off`, all lights out). A short press alone does nothing.
  - On the real board (`cargo c6-test`, `cargo c6`), off is deep sleep (about 15 µA by Seeed's figure). The firmware tells the PC it's leaving, waits for you to let go of the button, then sleeps; a tap wakes the chip briefly, then it goes back to sleep without lighting up or starting Bluetooth unless you keep holding for 3 s. Cold starts and resets still turn it on immediately. The wake is a restart that skips the lamp test (`POWER wake`) and keeps the mode.
  - In the simulator it stays a soft off: lights out, chip still running, and a 3 s hold turns it back on.
- **Serial:** Bluetooth activity is printed as `BLE ...` lines (advertising, connect, paired, bond saved, disconnect).

### Bluetooth details (`src/ble.rs`, `src/bond_store.rs`)

- HID over GATT: HID service (report 1 = keyboard, boot-style 8 bytes; report 2 = mouse: buttons, X, Y, wheel), Device Information (PnP ID), and Battery reporting a fixed 100 %, since the board can't measure the LiPo. The HID characteristics need an encrypted link.
- Security: LE Secure Connections, Just Works, bonded. The bond (the PC's identity and keys, plus its notification settings) is stored in flash at `0xE000`. That's the last 4 KB sector of the `nvs` partition in the default partition table (nvs `0x9000`–`0xF000`, app at `0x10000`). Nothing else uses NVS, and `cargo c6` / espflash doesn't erase it, so the pairing survives reflashing. A merged, padded image written at 0x0 does overwrite it, so re-pair afterwards. To forget it, erase that sector, for example with `espflash erase-region 0xE000 0x1000`.
- The controller's Bluetooth address is a static random address made from the chip's MAC, so it stays the same across resets.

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
- **Real board, with Bluetooth** (needs the esp Rust toolchain, or compile in Velxio and flash the `.bin` at 0x0 with esptool): run `cargo c6` (see `.cargo/config.toml`). Then pair it from Windows as above.
- **Real board, buttons and lights only:** run `cargo c6-test`. It's the same firmware without the Bluetooth crates. At start-up it lights each LED in turn (`TEST ...`), then prints `BUTTON <name> down/up/held 3s` for every press alongside the normal `MODE` / `EVENT` / `PAIRING` / `POWER` lines.

## Flash the XIAO ESP32-C6 or ESP32-S3 controller

Connect the v3 controller over USB and run this from PowerShell, including the VS Code terminal.

```powershell
.\Flash-Controller.ps1
```

The script prompts for a Bluetooth name. Press Enter for **DataLens Controller**. Names can use up to 20 UTF-8 bytes. The script detects the chip, builds the firmware embedded in `datalens-controller-v3.vlx` and updates the application partition, preserving the Bluetooth bond and button layout. The board needs the existing v3 bootloader and partition layout.

Add `-SwapD2D5` for a box soldered with the D2 and D5 wires exchanged, every time you flash that box. Use `-BluetoothName 'Studio Remote'` to skip the prompt, `-Port COM10` to choose a board, or `-BuildOnly -Chip esp32c6` (or `esp32s3`) to build an image without flashing. The C6 builds with standard Rust. The S3 uses the native ESP Rust toolchain and Xtensa linker when installed, with the `velxio-local-mosfet:latest` Docker image as the fallback. Install `espflash` to generate the image and `uv` to flash it over USB.

## XIAO ESP32-S3 and ESP32-C6 pin test for the v3 wiring

Plug the XIAO in over USB-C and leave the buttons released. In PowerShell, run [Test-BoardPins.ps1](Test-BoardPins.ps1) from this directory:

```powershell
.\Test-BoardPins.ps1
```

The script locates the board, detects whether it is an ESP32-S3 or ESP32-C6, builds the diagnostic for that chip if the source has changed, flashes it, and prints the results. Use `-ListPorts` to see what Windows detects without flashing, `-Port COM9` to choose a port, or `-Rebuild` to force a build. It uses `uv` for esptool and builds using an ESP-IDF 5.5 terminal or Docker Desktop with the `velxio-local-mosfet:latest` image. A cached build can be flashed with Docker closed. Reflash your controller firmware afterward to resume normal use.

You can also build and flash the [pin-test firmware](pin-test/main/pin_test.c) manually from an ESP-IDF terminal:

```sh
idf.py -C pin-test set-target esp32c6   # or esp32s3
idf.py -C pin-test build
idf.py -C pin-test -p COM9 flash monitor
```

Use the board's serial port in place of `COM9`. Reset the board to repeat the scan, or send a lowercase `t` over serial. In the serial monitor, press and release the power, white event, and blue mode buttons to see their `LIVE` events.

The scan checks D0–D10 for pins held high or low and for pins that follow one another. Test with wires removed to check the XIAO on its own. With the controller wiring attached, the MOSFET driver's pull-down can hold D3 low, and the piezo can hold D7 low. The test uses weak internal pulls and drives only low. It does not actively light the button LEDs or turn on the strip.
