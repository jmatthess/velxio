---
brand: WS2812B ("NeoPixel")
buy: https://www.adafruit.com/category/168
---
A length of WS2812B 5050 flexible strip, or a piece cut from one. Set
**Pixels** to the number of LEDs on the piece; **1** is a single segment cut
between two sets of copper pads.

| Pad | End | Role |
| --- | --- | --- |
| 5V | input | + supply |
| DIN | input | data in — a free GPIO, or the `DOUT` of the piece before |
| GND | input | ground |
| 5V_OUT | output | + supply, the same copper as `5V` |
| DOUT | output | data out to the next piece's `DIN` (leave unwired at the end) |
| GND_OUT | output | ground, the same copper as `GND` |

## Chaining pieces

Every pixel keeps the first colour of the stream it receives and passes the
rest on, so a piece with N pixels lights the first N pixels of what reaches
its `DIN`. Wire `DOUT` of one piece to `DIN` of the next and declare the
**total** in the sketch:

- strip of 8 on GPIO 6, then a single cut piece on its `DOUT`:
  `Adafruit_NeoPixel strip(9, 6, NEO_GRB + NEO_KHZ800)`; the cut piece is
  pixel 8.
- pieces of 3, 1 and 4 in a row: pixels 0–2, 3 and 4–7.

The chain works the same with a single `neopixel`, an `led-ring` or a
`neopixel-matrix` anywhere in it. A piece whose `DIN` reaches no board pin
(unwired, or wired to something that is not addressable) stays dark.

Power daisy-chains too: `5V_OUT` / `GND_OUT` of one piece feed the next.

## Notes

- Data flows one way: the arrows on the strip point from `DIN` to `DOUT`.
  Wiring the board to a `DOUT` pad lights nothing, as on the real strip.
- Each pixel draws about 1 mA from 5 V with its LEDs off, so a long strip on a
  weak supply sags in the electrical view. The current of the lit LEDs (up to
  60 mA a pixel at full white) is not modelled: budget your supply for it on
  the bench.
- The board drives the data the same way as for a single `neopixel`: AVR
  bit-bangs it, ESP32 sends it through RMT, RP2040 through PIO. Linux boards
  (Raspberry Pi, UNIHIKER) cannot drive WS2812 here.
