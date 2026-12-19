/**
 * The one open-circuit-voltage curve of a single-cell LiPo, shared by the
 * `lipo-battery` part (its SPICE source: charge % -> volts) and the
 * `max17048` fuel gauge (its SOC register: volts -> charge %), so the gauge
 * reads back the charge the battery was set to.
 *
 * Points are (millivolts, percent), linear between them. Below the first
 * point the cell is empty, above the last it is full. The backend twin of the
 * gauge (backend/app/services/esp32_i2c_slaves.py, MAX17048_RULES) carries a
 * copy, and both are held to `rules.ocv_curve` of
 * test/fixtures/i2c-vectors/max17048.json by the vector parity tests.
 *
 * Leaf module: no imports.
 */

export const LIPO_OCV_CURVE: ReadonlyArray<readonly [number, number]> = [
  [3400, 0],
  [3500, 4],
  [3600, 10],
  [3650, 18],
  [3700, 28],
  [3750, 40],
  [3800, 52],
  [3900, 66],
  [4000, 79],
  [4100, 90],
  [4200, 100],
];

/** Series resistance of the cell in the SPICE card (ohms). */
export const LIPO_ESR_OHMS = 0.15;
/** State of charge a new battery starts at (%). */
export const LIPO_DEFAULT_CHARGE = 80;
/** Capacity a new battery is labelled with (mAh). */
export const LIPO_DEFAULT_CAPACITY_MAH = 1100;

/**
 * State of charge (%, 0..100) of a cell resting at `mv` millivolts.
 * The arithmetic order is the backend twin's (lipo_soc_from_mv), so the two
 * produce the same double for the same input.
 */
export function lipoSocFromMv(mv: number): number {
  const c = LIPO_OCV_CURVE;
  if (!Number.isFinite(mv) || mv <= c[0][0]) return c[0][1];
  if (mv >= c[c.length - 1][0]) return c[c.length - 1][1];
  for (let i = 0; i < c.length - 1; i++) {
    const [m0, p0] = c[i];
    const [m1, p1] = c[i + 1];
    if (mv <= m1) return p0 + ((mv - m0) * (p1 - p0)) / (m1 - m0);
  }
  return c[c.length - 1][1];
}

/** Open-circuit voltage (mV) of a cell at `pct` percent charge (clamped 0..100). */
export function lipoMvFromSoc(pct: number): number {
  const c = LIPO_OCV_CURVE;
  if (!Number.isFinite(pct) || pct <= c[0][1]) return c[0][0];
  if (pct >= c[c.length - 1][1]) return c[c.length - 1][0];
  for (let i = 0; i < c.length - 1; i++) {
    const [m0, p0] = c[i];
    const [m1, p1] = c[i + 1];
    if (pct <= p1) return m0 + ((pct - p0) * (m1 - m0)) / (p1 - p0);
  }
  return c[c.length - 1][0];
}

/**
 * The `charge` property of a battery as a percentage: a number or the numeric
 * string the property dialog stores ("80", "80%"), clamped to 0..100, and the
 * default when it is unset or not a number.
 */
export function lipoCharge(raw: unknown): number {
  let n: number;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && raw.trim() !== '') n = Number(raw.trim().replace(/%$/, ''));
  else n = NaN;
  if (!Number.isFinite(n)) return LIPO_DEFAULT_CHARGE;
  return Math.min(100, Math.max(0, n));
}

/** Open-circuit voltage (V) of a battery whose `charge` property is `raw`. */
export function lipoVoltsOf(raw: unknown): number {
  return Math.round(lipoMvFromSoc(lipoCharge(raw)) * 10) / 10000;
}
