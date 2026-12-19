/**
 * neopixelStrip.ts — the numbers the `neopixel-strip` part shares between its
 * element (how long it is drawn), its simulation (how many pixels of the data
 * stream it keeps) and its SPICE card (how much it draws).
 *
 * Dependency-free on purpose: the element, the part and the netlist mapper all
 * import it.
 */

/** A strip as it comes off the reel in the library: eight pixels. */
export const STRIP_DEFAULT_PIXELS = 8;
/** One metre of the densest common strip (144 LEDs/m). */
export const STRIP_MAX_PIXELS = 144;

/** Pixel pitch on the canvas, px. 30 is about a 60 LEDs/m strip at canvas scale. */
export const STRIP_DEFAULT_SPACING = 30;
export const STRIP_SPACING_OPTIONS = [20, 30, 40, 60] as const;

/**
 * Supply current of one WS2812B with its LEDs off, A. The datasheets give
 * 0.5 to 1 mA of quiescent current per pixel; this is the round upper figure.
 * Lit current (up to 60 mA at full white) is not modelled.
 */
export const STRIP_QUIESCENT_A_PER_PIXEL = 0.001;
/**
 * Copper resistance of one pixel's length of the +5V (and the GND) trace, ohm.
 * A 10 mm wide 1 oz strip measures in the tens of milliohms per segment.
 */
export const STRIP_TRACE_OHMS_PER_PIXEL = 0.02;

/** The pixel count a stored property means: an integer in 1..144, else the default. */
export function stripPixelCount(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isFinite(n) || String(raw ?? '').trim() === '') return STRIP_DEFAULT_PIXELS;
  return Math.min(STRIP_MAX_PIXELS, Math.max(1, Math.round(n)));
}

/** The pixel pitch a stored property means, px: 12..120, else the default. */
export function stripSpacing(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isFinite(n) || String(raw ?? '').trim() === '') return STRIP_DEFAULT_SPACING;
  return Math.min(120, Math.max(12, Math.round(n)));
}
