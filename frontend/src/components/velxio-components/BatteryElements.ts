/**
 * BatteryElements.ts — the single-cell LiPo pouch and the MAX17048 fuel-gauge
 * breakout that reads it.
 *
 *   velxio-lipo-battery  (128 × 60 px)  +(128, 24)  −(128, 36)
 *     A flat pouch cell with its protection-board fold, a red/black lead and a
 *     JST-PH plug. The label shows the capacity (`capacity`, mAh) and the
 *     state of charge (`charge`, %), which the sensor panel moves while the
 *     circuit runs.
 *
 *   velxio-max17048      (136 × 70 px)  the Adafruit #5580 breakout, pin names
 *   as printed on its silk:
 *     the 6-pin header along the bottom edge, left to right:
 *       VIN(23, 70)  GND(41, 70)  SCL(59, 70)  SDA(77, 70)  INT(95, 70)
 *       QStart(113, 70)
 *     the two JST-PH battery connectors along the top edge, − left of +
 *     on both (silk "−" left, "+" right):
 *       JST1-(26, 0)  JST1+(38, 0)  JST2-(98, 0)  JST2+(110, 0)
 *     the 2-hole battery pad pair (JP2) between and just below them:
 *       BAT(60, 13)  BAT_GND(76, 13)   (silk "Bat" and "GND", seen from the top)
 *     the two STEMMA QT sockets on the side edges, GND / VIN / SDA / SCL:
 *       QT1-*(0, 24 / 31 / 38 / 45)  QT2-*(136, 24 / 31 / 38 / 45)
 *     Nets on the board (BatteryParts registers them as internal nets):
 *       VBAT = JST1+, JST2+, BAT
 *       GND  = JST1-, JST2-, GND, BAT_GND, QT1-GND, QT2-GND
 *       VIN  = VIN, QT1-VIN, QT2-VIN   (and SDA / SCL with their QT pins)
 *     The JST connectors are equivalent and wired straight through (battery
 *     into one, load or charger out of the other). Projects saved before
 *     the pins matched the board used BAT+, ALRT and QSTRT: the project
 *     loader renames them to BAT, INT and QStart (legacyPinNames.ts).
 */

const STYLE = ':host{display:inline-block;line-height:0}svg{display:block;overflow:visible}';

function clampPct(raw: unknown, fallback: number): number {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').replace(/%$/, ''));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(0, n));
}

function positive(raw: unknown, fallback: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ─── LiPo pouch cell ──────────────────────────────────────────────────────────

function lipoSvg(charge: number, capacity: number): string {
  const fill = charge > 50 ? '#3fbf5f' : charge > 20 ? '#e0b030' : '#e04a3a';
  const barW = Math.round(((58 * charge) / 100) * 10) / 10;
  return `
    <style>${STYLE}</style>
    <svg width="128" height="60" viewBox="0 0 128 60" xmlns="http://www.w3.org/2000/svg">
      <!-- Pouch (aluminium laminate) -->
      <rect x="2" y="4" width="92" height="52" rx="5" fill="#c9ced6" stroke="#7d848e" stroke-width="1.2"/>
      <rect x="5" y="7" width="86" height="46" rx="4" fill="none" stroke="#e7eaee" stroke-width="0.8"/>
      <!-- Label -->
      <rect x="9" y="11" width="76" height="38" rx="2" fill="#1f4f8f"/>
      <text x="47" y="21" text-anchor="middle" font-family="sans-serif" font-size="7.5" font-weight="bold" fill="#fff">LiPo 1S 3.7V</text>
      <text x="47" y="31" text-anchor="middle" font-family="sans-serif" font-size="7" fill="#dbe6f5">${capacity} mAh</text>
      <!-- State of charge -->
      <rect x="13" y="36" width="60" height="8" rx="1" fill="#0f2c52" stroke="#dbe6f5" stroke-width="0.8"/>
      <rect x="14" y="37" width="${barW}" height="6" fill="${fill}"/>
      <rect x="73" y="38.5" width="2" height="3" fill="#dbe6f5"/>
      <text x="80" y="43" text-anchor="start" font-family="sans-serif" font-size="6" fill="#fff" font-weight="bold">${Math.round(charge)}%</text>
      <!-- Protection board fold (kapton) -->
      <rect x="94" y="14" width="6" height="32" rx="1" fill="#d9a83a" stroke="#a87c22" stroke-width="0.6"/>
      <!-- Lead -->
      <path d="M100 24 C 104 24, 104 24, 110 24" stroke="#c62828" stroke-width="2.2" fill="none"/>
      <path d="M100 36 C 104 36, 104 36, 110 36" stroke="#222" stroke-width="2.2" fill="none"/>
      <!-- JST-PH plug -->
      <rect x="110" y="17" width="11" height="26" rx="1" fill="#f2f0e8" stroke="#9a978c" stroke-width="0.8"/>
      <!-- Terminals -->
      <line x1="121" y1="24" x2="128" y2="24" stroke="#b8a060" stroke-width="2"/>
      <line x1="121" y1="36" x2="128" y2="36" stroke="#b8a060" stroke-width="2"/>
      <text x="124" y="20" text-anchor="middle" font-family="sans-serif" font-size="7" font-weight="bold" fill="#c62828">+</text>
      <text x="124" y="47" text-anchor="middle" font-family="sans-serif" font-size="8" font-weight="bold" fill="#222">−</text>
    </svg>`;
}

class LipoBatteryElement extends HTMLElement {
  readonly pinInfo = [
    {
      name: '+',
      x: 128,
      y: 24,
      number: 1,
      signals: [{ type: 'power', signal: 'VCC' }] as Array<unknown>,
    },
    {
      name: '−',
      x: 128,
      y: 36,
      number: 2,
      signals: [{ type: 'power', signal: 'GND' }] as Array<unknown>,
    },
  ];
  private _charge = 80;
  private _capacity = 1100;

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.render();
  }

  get charge(): number {
    return this._charge;
  }
  set charge(v: unknown) {
    this._charge = clampPct(v, this._charge);
    this.render();
  }

  get capacity(): number {
    return this._capacity;
  }
  set capacity(v: unknown) {
    this._capacity = positive(v, this._capacity);
    this.render();
  }

  private render(): void {
    if (this.shadowRoot) this.shadowRoot.innerHTML = lipoSvg(this._charge, this._capacity);
  }
}

// ─── MAX17048 breakout ────────────────────────────────────────────────────────

/** Board size: the header runs along the bottom, the JSTs along the top. */
const GAUGE_W = 136;
const GAUGE_H = 70;

/** The 6-pin header along the bottom edge, left to right, as on the silk. */
const GAUGE_PINS = [
  { name: 'VIN', x: 23, signal: 'VCC', desc: 'Power for the I2C and INT pull-ups (10 kΩ) and the "on" LED: the board\'s logic voltage, 3-5 V' },
  { name: 'GND', x: 41, signal: 'GND', desc: 'Ground, the same copper as both JST − contacts and the battery pads\' GND' },
  { name: 'SCL', x: 59, signal: 'SCL', desc: 'I2C clock (10 kΩ pull-up to VIN)' },
  { name: 'SDA', x: 77, signal: 'SDA', desc: 'I2C data (10 kΩ pull-up to VIN)' },
  { name: 'INT', x: 95, signal: '', desc: 'Alert output (the chip\'s ALRT), open drain, active low (10 kΩ pull-up to VIN)' },
  { name: 'QStart', x: 113, signal: '', desc: 'Quick-start input: a rising edge restarts the fuel-gauge calculation' },
];

/** The JST-PH battery connectors along the top edge, − then + in each. */
const GAUGE_JST_PINS = [
  { name: 'JST1-', x: 26, signal: 'GND', desc: 'Battery connector 1, −' },
  { name: 'JST1+', x: 38, signal: 'VCC', desc: 'Battery connector 1, +' },
  { name: 'JST2-', x: 98, signal: 'GND', desc: 'Battery connector 2, −' },
  { name: 'JST2+', x: 110, signal: 'VCC', desc: 'Battery connector 2, +' },
];

/** The 2-hole battery pad pair (JP2), Bat left and GND right, seen from the top. */
const GAUGE_BAT_PAD_Y = 13;
const GAUGE_BAT_PINS = [
  { name: 'BAT', x: 60, signal: 'VCC', desc: 'Bat: the battery voltage (VBAT), the same copper as both JST + contacts' },
  { name: 'BAT_GND', x: 76, signal: 'GND', desc: 'GND next to Bat: ground, the same copper as the header GND' },
];

/**
 * The STEMMA QT / Qwiic sockets on the left (QT1) and right (QT2) edges, in
 * the connector's pin order: GND, V+ (VIN), SDA, SCL.
 */
const QT_ROWS = [
  { pin: 'GND', y: 24, color: '#222', signal: 'GND' },
  { pin: 'VIN', y: 31, color: '#c62828', signal: 'VCC' },
  { pin: 'SDA', y: 38, color: '#1e6fd9', signal: 'SDA' },
  { pin: 'SCL', y: 45, color: '#e6c229', signal: 'SCL' },
];
const GAUGE_QT_PINS = (['QT1', 'QT2'] as const).flatMap((qt) =>
  QT_ROWS.map((r) => ({
    name: `${qt}-${r.pin}`,
    x: qt === 'QT1' ? 0 : GAUGE_W,
    y: r.y,
    signal: r.signal,
    desc: `STEMMA QT socket ${qt === 'QT1' ? '1 (left)' : '2 (right)'}, ${r.pin}: the same copper as the header's ${r.pin}`,
  })),
);

function jstConnectorSvg(x: number): string {
  // x is the − contact; the + contact sits 12 px to its right (silk "−" left, "+" right).
  return `
      <rect x="${x - 5}" y="4" width="22" height="11" rx="1" fill="#f2f0e8" stroke="#9a978c" stroke-width="0.7"/>
      <rect x="${x - 2}" y="6" width="4" height="5" fill="#c9c6bb"/>
      <rect x="${x + 10}" y="6" width="4" height="5" fill="#c9c6bb"/>
      <line x1="${x}" y1="0" x2="${x}" y2="6" stroke="#222" stroke-width="1.6"/>
      <line x1="${x + 12}" y1="0" x2="${x + 12}" y2="6" stroke="#c62828" stroke-width="1.6"/>
      <text x="${x}" y="20.5" text-anchor="middle" font-family="sans-serif" font-size="5" font-weight="bold" fill="#dbe6f5">−</text>
      <text x="${x + 12}" y="20.5" text-anchor="middle" font-family="sans-serif" font-size="5" font-weight="bold" fill="#ffb3b3">+</text>`;
}

/** JP2: the two through-hole battery pads, Bat then GND. */
function batPadsSvg(): string {
  return GAUGE_BAT_PINS.map(
    (p, i) => `
      <circle cx="${p.x}" cy="${GAUGE_BAT_PAD_Y}" r="4" fill="#d4b35a" stroke="#8a6d1e" stroke-width="0.8"/>
      <circle cx="${p.x}" cy="${GAUGE_BAT_PAD_Y}" r="1.8" fill="#2a2a2a"/>
      <text x="${p.x}" y="${GAUGE_BAT_PAD_Y + 10}" text-anchor="middle" font-family="sans-serif" font-size="4.4" font-weight="bold" fill="#fff">${i === 0 ? 'Bat' : 'GND'}</text>`,
  ).join('');
}

function qtSocketSvg(left: boolean): string {
  // The socket body sits 3 px in from its edge; each contact runs out to it.
  const bodyX = left ? 3 : GAUGE_W - 13;
  const leads = QT_ROWS.map((r) => {
    const [x1, x2] = left ? [0, bodyX + 3] : [bodyX + 7, GAUGE_W];
    return `<line x1="${x1}" y1="${r.y}" x2="${x2}" y2="${r.y}" stroke="${r.color}" stroke-width="1.6"/>`;
  }).join('');
  return `
      <rect x="${bodyX}" y="19" width="10" height="31" rx="1" fill="#e9e9e9" stroke="#888" stroke-width="0.6"/>
      <rect x="${bodyX + 2.5}" y="21" width="5" height="27" rx="0.6" fill="#cfcfcf"/>
      ${leads}
      <text x="${bodyX + 5}" y="56" text-anchor="middle" font-family="sans-serif" font-size="3.6" fill="#dbe6f5">QT</text>`;
}

function gaugeSvg(): string {
  const pads = GAUGE_PINS.map(
    (p) => `
      <circle cx="${p.x}" cy="62" r="4.2" fill="#d4b35a" stroke="#8a6d1e" stroke-width="0.8"/>
      <circle cx="${p.x}" cy="62" r="1.8" fill="#2a2a2a"/>
      <line x1="${p.x}" y1="66" x2="${p.x}" y2="${GAUGE_H}" stroke="#b8a060" stroke-width="1.6"/>
      <text x="${p.x}" y="55" text-anchor="middle" font-family="sans-serif" font-size="${p.name.length > 4 ? 4.4 : 5.2}" font-weight="bold" fill="#fff">${p.name}</text>`,
  ).join('');
  const cx = GAUGE_W / 2;
  return `
    <style>${STYLE}</style>
    <svg width="${GAUGE_W}" height="${GAUGE_H}" viewBox="0 0 ${GAUGE_W} ${GAUGE_H}" xmlns="http://www.w3.org/2000/svg">
      <!-- Board -->
      <rect x="1" y="1" width="${GAUGE_W - 2}" height="${GAUGE_H - 4}" rx="6" fill="#1d5fa8" stroke="#0e3a6b" stroke-width="1.2"/>
      <circle cx="7" cy="7" r="2.6" fill="#0e3a6b" stroke="#d4b35a" stroke-width="0.8"/>
      <circle cx="${GAUGE_W - 7}" cy="7" r="2.6" fill="#0e3a6b" stroke="#d4b35a" stroke-width="0.8"/>
      <!-- JST-PH battery connectors (pass-through), − left, + right -->
      ${jstConnectorSvg(GAUGE_JST_PINS[0].x)}
      ${jstConnectorSvg(GAUGE_JST_PINS[2].x)}
      <!-- JP2 battery pads: Bat, GND -->
      ${batPadsSvg()}
      <!-- STEMMA QT sockets -->
      ${qtSocketSvg(true)}
      ${qtSocketSvg(false)}
      <!-- "on" LED (fed from VIN) -->
      <rect x="${cx + 26}" y="28" width="6" height="3.5" rx="0.6" fill="#3a8f4a" stroke="#1f5a2a" stroke-width="0.4"/>
      <text x="${cx + 29}" y="36.5" text-anchor="middle" font-family="sans-serif" font-size="3.6" fill="#dbe6f5">on</text>
      <!-- MAX17048 (DFN) -->
      <rect x="${cx - 10}" y="27" width="20" height="12" rx="1" fill="#222" stroke="#000" stroke-width="0.6"/>
      <circle cx="${cx - 7.5}" cy="29.5" r="0.8" fill="#666"/>
      <text x="${cx}" y="35.5" text-anchor="middle" font-family="monospace" font-size="3.6" fill="#bbb">0x36</text>
      <text x="${cx}" y="46" text-anchor="middle" font-family="sans-serif" font-size="5.5" font-weight="bold" fill="#fff">MAX17048</text>
      <!-- Header pads -->
      ${pads}
    </svg>`;
}

function gaugeSignals(signal: string): Array<unknown> {
  if (signal === 'VCC') return [{ type: 'power', signal: 'VCC' }];
  if (signal === 'GND') return [{ type: 'power', signal: 'GND' }];
  if (signal === 'SCL' || signal === 'SDA') return [{ type: 'i2c', signal }];
  return [];
}

class Max17048Element extends HTMLElement {
  readonly pinInfo = [
    ...GAUGE_PINS.map((p) => ({ ...p, y: GAUGE_H })),
    ...GAUGE_JST_PINS.map((p) => ({ ...p, y: 0 })),
    ...GAUGE_BAT_PINS.map((p) => ({ ...p, y: GAUGE_BAT_PAD_Y })),
    ...GAUGE_QT_PINS,
  ].map((p, i) => ({
    name: p.name,
    x: p.x,
    y: p.y,
    number: i + 1,
    description: p.desc,
    signals: gaugeSignals(p.signal),
  }));

  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = gaugeSvg();
  }
}

function def(tag: string, cls: CustomElementConstructor) {
  if (typeof customElements === 'undefined') return;
  if (!customElements.get(tag)) customElements.define(tag, cls);
}

def('velxio-lipo-battery', LipoBatteryElement);
def('velxio-max17048', Max17048Element);

export {};
