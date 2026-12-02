---
brand: Adafruit (#3105)
buy: https://thepihut.com/products/mini-illuminated-momentary-pushbutton-blue-power-symbol
---
Mini **momentary** pushbutton, about the size of a 6 mm tactile switch, with
an LED that lights a **power symbol** on the cap. It clips into a breadboard.
The switch is **normally open** (spring return, not an on/off latch), and the
LED is **not connected** to the switch.

| Pin | Role |
| --- | --- |
| SW1 | switch contact (normally open) |
| SW2 | other switch contact, connected to SW1 while held |
| LED+ | LED anode |
| LED- | LED cathode (on the real part, the pin closest to the line of the power symbol) |

- Diameter 9.8 mm, height 8 mm.
- Switch rating: **12 V, 50 mA**.
- LED current rating: **~10 mA**. **No built-in resistor**: add your own
  **~1 kΩ** in series.
- Not published by the vendor: LED forward voltage, and how many legs the
  switch has (Velxio models one pin per switch contact).
  For the forward voltage, the simulator uses the
  same diode curve as a standard LED of the chosen colour (blue ≈ 3.1 V).

**Wiring:** `GPIO → SW1`, `SW2 → GND` with `INPUT_PULLUP` reads LOW while held.
Light it with `GPIO → 1 kΩ → LED+`, `LED- → GND`.

Click (or hold Space) to press; Ctrl/Cmd-click keeps it held.
