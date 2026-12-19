/**
 * The adjustable DC-DC boost converter module (MT3608-style "2 A adjustable
 * boost board"): the numbers its element, its SPICE model and its tests share.
 *
 * Input 2-24 V, output 5-28 V set by the multi-turn trim pot (`vout`), about
 * 90 % efficient (`efficiency`). Below about 2 V in the controller is off and
 * the output is 0 V.
 */

export const BOOST_VOUT_MIN = 5;
export const BOOST_VOUT_MAX = 28;
export const BOOST_VOUT_DEFAULT = 5;
export const BOOST_EFFICIENCY_DEFAULT = 0.9;
/** The controller starts at this input voltage (MT3608 UVLO is about 2 V). */
export const BOOST_VIN_ON = 2;
/** The output ramps in over this much input below BOOST_VIN_ON, for the solver. */
export const BOOST_VIN_RAMP = 0.2;
/** Abs. max input voltage of the module (MT3608: 24 V). */
export const BOOST_VIN_MAX = 24;

/** A number from a property: plain, or text with an optional unit suffix ("12V", "90%"). */
function num(raw: unknown): number {
  if (typeof raw === 'number') return raw;
  return Number(String(raw ?? '').trim().replace(/\s*(v|%)$/i, ''));
}

/** The trim-pot setting, clamped to the module's 5-28 V output range. */
export function boostVout(raw: unknown, fallback = BOOST_VOUT_DEFAULT): number {
  const n = num(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(BOOST_VOUT_MAX, Math.max(BOOST_VOUT_MIN, n));
}

/**
 * The conversion efficiency as a fraction in (0.05, 1]. A value above 1 is
 * read as a percentage (90 -> 0.9).
 */
export function boostEfficiency(raw: unknown, fallback = BOOST_EFFICIENCY_DEFAULT): number {
  let n = num(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  if (n > 1) n /= 100;
  return Math.min(1, Math.max(0.05, n));
}
