# DataLens Controller v2 (XIAO ESP32-C6)

Rust (esp-hal) firmware and the wired Velxio circuit for the DataLens button box.

## V2 parts list

The quantities below cover two controllers, with one of each part per controller. Each controller measures one 1S LiPo with one MAX17048 at its fixed I²C address, `0x36`.

| Part | Qty | Listed total |
|---|---:|---:|
| [Qwiic to Bare Wire Cable (100mm)](https://thepihut.com/products/qwiic-to-bare-wire-cable-100mm) | 2 | £1.80 |
| [Adafruit MAX17048 LiPoly / LiIon Fuel Gauge and Battery Monitor, STEMMA JST PH & QT / Qwiic](https://www.adafruit.com/product/5580) | 2 | |
| [JST PH 2-Pin Cable - Female Connector 150mm](https://thepihut.com/products/jst-ph-2-pin-cable-female-connector-150mm) | 2 | £1.60 |
| [Adafruit MOSFET Driver, STEMMA JST PH 2mm](https://www.adafruit.com/product/5648) | 2 | |
| Generic 5 V WS2812-compatible RGB strip, 800 kHz, GRB | 2 cut pieces | |
| Matching 3-pin JST-SM plug and receptacle pigtails for the strip | 2 sets | |

Each build also uses a protected 1S LiPo, a regulated 5 V boost converter rated for the strip's maximum current (allow 300 mA for five pixels), a logic-level P-channel MOSFET such as an AO3401A, a dual-supply level shifter such as an SN74LVC1T45, a 100 kΩ gate pull-up, a 100 kΩ data pull-down, a 330 Ω data resistor, and the supply capacitors specified for the converter and level shifter. Use a 3-pin JST-PH STEMMA lead for the driver input or solder to its breakout pads. [AO3401A datasheet](https://www.aosmd.com/sites/default/files/res/datasheets/AO3401A.pdf), [SN74LVC1T45 datasheet](https://www.ti.com/product/SN74LVC1T45), [Addressable LED wiring guide](https://learn.adafruit.com/adafruit-neopixel-uberguide/best-practices)

## Wiring

Every switch closes to GND, using the internal pull-up. Every light runs pin → 220 Ω → LED+ (anode), with LED− (cathode) → GND.

| Part | Switch | Light |
|---|---|---|
| Power, mini blue power symbol | D0 (GPIO0) | D3 (GPIO21) |
| Mode, 16 mm blue | **D8 (GPIO19)** (was D1) | D4 (GPIO22) |
| Event, 16 mm white | D2 (GPIO2) | D5 (GPIO23) |
| Mode LED 1 (mouse-click mode) | — | D6 (GPIO16) |
| Mode LED 2 (key-event mode) | — | D7 (GPIO17) |
| Fuel gauge MAX17048 | SDA D9 (GPIO20), SCL D10 (GPIO18), I2C address 0x36 | — |
| Addressable battery strip | — | D1 (GPIO1) to level shifter to `DIN` |
| Strip power control (MOSFET driver `IN`) | — | D3 (GPIO21), shared with the power light |

### Fuel gauge and battery harness

1. Plug the LiPo into either 2-pin JST-PH port on the gauge. Plug the 150 mm lead into the other port and connect it to the XIAO's `BAT+` and `BAT-` pads. Take the strip converter's battery feed from the same `BAT+` and `BAT-` nets. Check the polarity of both leads against the breakout's markings before plugging in. [Adafruit MAX17048 pinout](https://learn.adafruit.com/adafruit-max17048-lipoly-liion-fuel-gauge-and-battery-monitor/pinouts)
2. Plug the 100 mm Qwiic lead into a 4-pin STEMMA QT port on the gauge. Solder the bare ends to **3V3**, **GND**, **D9** (`SDA`) and **D10** (`SCL`), matching the breakout pin labels. The 3.3 V rail sets the I²C pull-up voltage. The LiPo powers the gauge itself.

The firmware reads the gauge at start-up and every 30 seconds. It logs voltage and the whole percentage, for example `BATTERY 3.92V 74%`, and reports the percentage to Windows over Bluetooth. A missing gauge leaves the battery bar dark while the buttons keep working. The gauge enters hibernate before deep sleep and wakes at start-up.

### Strip power and connector

1. Wire the Adafruit driver's `V+` to `BAT+`, `GND` to common ground, and `IN` to **D3**. Connect its switched `−` terminal to the P-channel MOSFET gate. Wire the P-channel source to `BAT+`, drain to boost converter `VIN+`, and the 100 kΩ resistor from gate to source. The driver's `+` screw terminal is unused. D3 pulls the gate down through the driver, switching on the converter's positive supply while ground stays common. [Adafruit MOSFET driver pinout](https://learn.adafruit.com/adafruit-mosfet-driver/pinouts)
2. Run **D1** to level shifter `A` with a 100 kΩ pull-down to ground. Set `VCCA` and `DIR` to **3V3**, and `VCCB` to the converter's **5 V** output. Run `B` through the 330 Ω resistor to strip `DIN`. Use the converter's 5 V output for strip power and join the strip, level shifter, converter, driver and XIAO grounds. Size the converter for the actual strip and confirm its 5 V output settles within the firmware's 50 ms start-up delay.
3. Cut the strip at the marked copper pads and solder a keyed **3-pin JST-SM** pigtail to the input end. Use **GND / DATA / +5 V** in that order on the mating harness for every strip. Match the wires by continuity before connecting a replacement. Solder `DATA` to `DIN` where the arrows point away from the connector. Use only pieces whose pads and specifications match 5 V, 800 kHz, three-wire WS2812-compatible RGB. The BTF donor strip can use this same harness if it matches those specifications. [Addressable LED connections](https://learn.adafruit.com/adafruit-neopixel-uberguide/basic-connections)

The default is **five pixels per controller**. The bar lights one pixel per started 20% of charge, so 74% lights four green pixels and 1–20% lights one red pixel. At 0%, with no reading, or when powered off, it goes dark. If you cut a different number of pixels, match `PIXEL_COUNT` in `src/strip.rs` and `pixels` in `scene.json`, then regenerate the `.vlx`.

The Velxio circuit models the LiPo, fuel gauge and strip. It uses the simulated XIAO's 5 V rail and a direct D1-to-DIN connection for the strip, with shutdown shown by a black frame. Follow the wiring above for the physical switched supply and data level shifter.

## Behaviour (`src/bin/main.rs`, button logic in `src/controller.rs`)

- **White button:** its light blinks off for 100 ms on each press; the current mode's LED blinks off (at least 200 ms) to show which action was sent. With Bluetooth (`cargo c6`) the light is only on while a PC is connected; the builds without Bluetooth keep it on.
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
  - Its light stays on and the strip shows battery charge while the controller runs.
  - Hold for 3 s to turn off (`POWER off`, all lights and the strip out). A short press alone does nothing.
  - On the real board (`cargo c6-test`, `cargo c6`), off is deep sleep. The firmware tells the PC it's leaving, waits for you to let go of the button, then sleeps. A tap on power wakes it. The wake is a restart that skips the lamp test (`POWER wake`) and keeps the mode.
  - In the simulator it stays a soft off: lights out, chip still running, and a press turns it back on.
- **Serial:** Bluetooth activity is printed as `BLE ...` lines (advertising, connect, paired, bond saved, disconnect).

### Bluetooth details (`src/ble.rs`, `src/bond_store.rs`)

- HID over GATT: HID service (report 1 = keyboard, boot-style 8 bytes; report 2 = mouse: buttons, X, Y, wheel), Device Information (PnP ID), and Battery reporting the measured level. The HID characteristics need an encrypted link.
- Security: LE Secure Connections, Just Works, bonded. The bond (the PC's identity and keys, plus its notification settings) is stored in flash at `0xE000`. That's the last 4 KB sector of the `nvs` partition in the default partition table (nvs `0x9000`–`0xF000`, app at `0x10000`). Nothing else uses NVS, and `cargo c6` / espflash doesn't erase it, so the pairing survives reflashing. A merged, padded image written at 0x0 does overwrite it, so re-pair afterwards. To forget it, erase that sector, for example with `espflash erase-region 0xE000 0x1000`.
- The controller's Bluetooth address is a static random address made from the chip's MAC, so it stays the same across resets.

## Files

- `scene.json` is the circuit (parts, positions, wires). Edit it to move parts or change wiring.
- `make_vlx.py` builds `datalens-controller-v2.vlx` from `scene.json` plus the Rust sources. Re-run it after editing the code:

  ```
  python make_vlx.py
  ```

  Use this rather than VS Code's **Velxio: Export Rust Project**, which exports a bare board with no wiring.

## Run it

- **Simulator:**
  1. Start the Velxio Docker image.
  2. In VS Code, run **Velxio: Open Deployed Simulator**, or open the web app.
  3. Use **Open project** to load `datalens-controller-v2.vlx`, then click Run.
  4. Ctrl-click a button to hold it down.
- **Real board, with Bluetooth** (needs the esp Rust toolchain, or compile in Velxio and flash the `.bin` at 0x0 with esptool): run `cargo c6` (see `.cargo/config.toml`). Then pair it from Windows as above.
- **Real board, buttons and lights only:** run `cargo c6-test`. It's the same firmware without the Bluetooth crates. At start-up it lights each LED in turn (`TEST ...`), then prints `BUTTON <name> down/up/held 3s` for every press alongside the normal `MODE` / `EVENT` / `PAIRING` / `POWER` lines.
