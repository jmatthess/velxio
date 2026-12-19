---
brand: Adafruit (#3105)
buy: https://thepihut.com/products/mini-illuminated-momentary-pushbutton-blue-power-symbol
---
Mini **momentary** pushbutton, about the size of a 6 mm tactile switch, with
an LED that lights a **power symbol** on the cap. It clips into a breadboard.
The switch is **normally open** (spring return, not an on/off latch), and the
LED is **not connected** to the switch.

Look down at the cap and rotate the button until the power symbol's straight
bar points up. **LED− is the middle leg on the bar side.** LED+ is the middle
leg on the opposite side.

![Top view with the power symbol's bar pointing up. Upper row: SW1, LED−, SW1. Lower row: SW2, LED+, SW2.](images/illuminated-pushbutton-mini-power-pinout.png)

| Velxio pin | Physical legs | Role |
| --- | --- | --- |
| SW1 | 1 and 2 | Either outer leg on the LED− side |
| SW2 | 3 and 4 | Either outer leg on the LED+ side |
| LED+ | 6 | LED anode, longer middle leg |
| LED- | 5 | LED cathode, shorter middle leg |

The two outer legs in each row are already connected. Pressing the button
connects SW1 to SW2. [C4856 datasheet](https://cdn-shop.adafruit.com/product-files/3105/C4856%20datasheet.pdf)

- Diameter 9.8 mm, height 8 mm.
- Switch rating: **12 V, 50 mA**.
- LED current rating: **~10 mA**. **No built-in resistor**: add your own
  **~1 kΩ** in series.
- The simulator uses the same diode curve as a standard LED of the chosen
  colour (blue ≈ 3.1 V).

**Wiring:** `GPIO → SW1`, `SW2 → GND` with `INPUT_PULLUP` reads LOW while held.
Light it with `GPIO → 1 kΩ → LED+`, `LED- → GND`.

Click (or hold Space) to press; Ctrl/Cmd-click keeps it held.
