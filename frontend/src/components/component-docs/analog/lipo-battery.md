---
brand: Generic 1S LiPo pouch cell
---
A single **lithium-polymer** cell with a JST-PH lead: **3.7 V nominal,
4.2 V full, about 3.4 V empty**. The simulator models it as its
open-circuit voltage behind about **0.15 Ω** of internal resistance.

| Pin | Role |
| --- | --- |
| + | positive terminal (red lead) |
| − | negative terminal (black lead) |

- **Charge** (%) sets the voltage along a typical LiPo resting curve:
  0 % 3.40 V, 10 % 3.60 V, 28 % 3.70 V, 52 % 3.80 V, 79 % 4.00 V,
  90 % 4.10 V, 100 % 4.20 V (linear in between).
- Click the battery while the circuit runs to move **Charge** on the sensor
  panel; the circuit re-solves at the new voltage. Reset puts the project's
  charge back.
- **Capacity** (mAh) is only the label: the charge does not drain by itself.
- The **MAX17048 fuel gauge** part reads the charge back through the same
  curve, so a gauge on this battery reports the Charge you set.

**Wiring:** `+` to the board's BAT+ / VBAT pad, `−` to GND. With a MAX17048
gauge, plug the battery into one of its JST connectors (`JST1+` / `JST1-` or
`JST2+` / `JST2-`) and run the other connector to the board's battery pads:
the two connectors are wired straight through, so the gauge sits in the lead
without splitting it. A 3.3 V board needs a regulator or charger board between it and the
cell; never wire a cell straight to a 3V3 pin.
