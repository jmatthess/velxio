---
brand: Adafruit (#1477)
buy: https://thepihut.com/products/16mm-illuminated-pushbutton-blue-momentary
---
16 mm panel-mount **momentary** pushbutton with an LED behind the cap. The
switch is **normally open**: its two contacts connect only while the button is
held. The LED is wired **separately** from the switch, so you can light it on
press, on release, or all the time.

| Pin | Role |
| --- | --- |
| SW1 | switch contact (normally open) |
| SW2 | other switch contact, connected to SW1 while held |
| LED+ | LED anode |
| LED- | LED cathode |

- LED forward voltage: **about 3 V** (blue).
- **No built-in resistor.** Adafruit recommends a **220 to 1000 Ω** series
  resistor on a 3 V or higher supply.
- Max dimensions 18.06 × 18 × 29.4 mm; the cap travels from 5 mm to 3.5 mm
  when pressed.
- Not published by the vendor: switch voltage/current rating, LED current.
  The simulator treats 20 mA as full brightness, as for a standard LED.

**Wiring:** `GPIO → SW1`, `SW2 → GND` with `INPUT_PULLUP` reads LOW while held.
Light it with `GPIO → 220 Ω → LED+`, `LED- → GND`.

Click (or hold Space) to press; Ctrl/Cmd-click keeps it held.
