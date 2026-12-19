/**
 * PowerElements.ts — Custom Web Components for power-supply parts.
 *
 * Includes:
 *   wokwi-reg-7805   / -7812  / -7905   / -lm317  — linear voltage regulators
 *   wokwi-battery-9v / -aa / -coin-cell              — discrete battery cells
 *   wokwi-signal-generator                            — benchtop AC / DC source
 *
 * Regulator pin layout (72 × 48 px): VIN(0, 24)  GND(36, 48)  VOUT(72, 24)
 *                           LM317:    VIN(0, 24)  ADJ(36, 48)  VOUT(72, 24)
 * Battery    (48 × 64 px):  +(24, 0)  −(24, 64)
 * SigGen     (80 × 64 px):  SIG(80, 32)  GND(80, 48)
 * Boost      (132 × 60 px): VIN+(0, 18)  VIN-(0, 42)  VOUT+(132, 18)  VOUT-(132, 42)
 */

import {
  BOOST_EFFICIENCY_DEFAULT,
  BOOST_VOUT_DEFAULT,
  boostEfficiency,
  boostVout,
} from '../../simulation/boostConverter';

const FILL = '#eaefea';
const STROKE = '#2a2a2a';
const LEAD = '#555555';
const LABEL = '#333333';
const RED = '#b03a2e';
const BLACK = '#1a1a1a';
const STYLE = ':host{display:inline-block;line-height:0}';

// ─── Linear regulator (TO-220 style) ──────────────────────────────────────────

function regulatorSvg(label: string, middlePinLabel: string): string {
  return `
    <style>${STYLE}</style>
    <svg width="72" height="56" xmlns="http://www.w3.org/2000/svg">
      <!-- Leads -->
      <line x1="0"  y1="24" x2="18" y2="24" stroke="${LEAD}" stroke-width="2"/>
      <line x1="36" y1="40" x2="36" y2="56" stroke="${LEAD}" stroke-width="2"/>
      <line x1="54" y1="24" x2="72" y2="24" stroke="${LEAD}" stroke-width="2"/>
      <!-- Body (rectangular TO-220) -->
      <rect x="18" y="8" width="36" height="32" rx="3" fill="${FILL}" stroke="${STROKE}" stroke-width="1.5"/>
      <!-- Heatsink tab on top -->
      <rect x="22" y="2" width="28" height="6" fill="${STROKE}"/>
      <!-- Pin labels -->
      <text x="2"  y="20" font-family="sans-serif" font-size="6" fill="${LABEL}">VIN</text>
      <text x="56" y="20" font-family="sans-serif" font-size="6" fill="${LABEL}">VOUT</text>
      <text x="32" y="54" font-family="sans-serif" font-size="6" fill="${LABEL}">${middlePinLabel}</text>
      <!-- Part number -->
      <text x="36" y="28" text-anchor="middle" font-family="sans-serif" font-size="9" fill="${LABEL}" font-weight="bold">${label}</text>
    </svg>`;
}

function makeRegulatorClass(label: string, middlePinName: 'GND' | 'ADJ') {
  return class extends HTMLElement {
    readonly pinInfo = [
      { name: 'VIN', x: 0, y: 24, number: 1, signals: [] as string[] },
      { name: middlePinName, x: 36, y: 56, number: 2, signals: [] as string[] },
      { name: 'VOUT', x: 72, y: 24, number: 3, signals: [] as string[] },
    ];
    constructor() {
      super();
      this.attachShadow({ mode: 'open' }).innerHTML = regulatorSvg(label, middlePinName);
    }
  };
}

const Reg7805 = makeRegulatorClass('7805', 'GND');
const Reg7812 = makeRegulatorClass('7812', 'GND');
const Reg7905 = makeRegulatorClass('7905', 'GND');
const RegLM317 = makeRegulatorClass('LM317', 'ADJ');

// ─── Battery ──────────────────────────────────────────────────────────────────

function batterySvg(label: string, color: string): string {
  return `
    <style>${STYLE}</style>
    <svg width="48" height="72" xmlns="http://www.w3.org/2000/svg">
      <!-- + terminal lead -->
      <line x1="24" y1="0" x2="24" y2="8" stroke="${LEAD}" stroke-width="2"/>
      <!-- Body (rounded rectangle) -->
      <rect x="8" y="8" width="32" height="56" rx="3" fill="${color}" stroke="${STROKE}" stroke-width="1.5"/>
      <!-- Top cap (positive) -->
      <rect x="18" y="4" width="12" height="6" fill="${BLACK}" stroke="${STROKE}" stroke-width="1"/>
      <!-- − terminal lead -->
      <line x1="24" y1="64" x2="24" y2="72" stroke="${LEAD}" stroke-width="2"/>
      <!-- + / − markers -->
      <text x="24" y="22" text-anchor="middle" font-family="sans-serif" font-size="12" fill="white" font-weight="bold">+</text>
      <text x="24" y="56" text-anchor="middle" font-family="sans-serif" font-size="14" fill="white" font-weight="bold">−</text>
      <!-- Label -->
      <text x="24" y="42" text-anchor="middle" font-family="sans-serif" font-size="8" fill="white" font-weight="bold">${label}</text>
    </svg>`;
}

function makeBatteryClass(label: string, color: string) {
  return class extends HTMLElement {
    readonly pinInfo = [
      { name: '+', x: 24, y: 0, number: 1, signals: [] as string[] },
      { name: '−', x: 24, y: 72, number: 2, signals: [] as string[] },
    ];
    constructor() {
      super();
      this.attachShadow({ mode: 'open' }).innerHTML = batterySvg(label, color);
    }
  };
}

const Battery9V = makeBatteryClass('9V', RED);
const BatteryAA = makeBatteryClass('AA', '#336699');
const BatteryCoin = makeBatteryClass('3V', '#666');

// ─── Signal generator (benchtop instrument) ───────────────────────────────────

class SignalGeneratorElement extends HTMLElement {
  readonly pinInfo = [
    { name: 'SIG', x: 80, y: 24, number: 1, signals: [] as string[] },
    { name: 'GND', x: 80, y: 48, number: 2, signals: [] as string[] },
  ];
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>${STYLE}</style>
      <svg width="80" height="64" xmlns="http://www.w3.org/2000/svg">
        <!-- Body -->
        <rect x="0" y="0" width="64" height="64" rx="4" fill="#1a1a2e" stroke="${STROKE}" stroke-width="1.5"/>
        <!-- Screen -->
        <rect x="6" y="6" width="52" height="28" fill="#0a3a0a"/>
        <!-- Sine waveform -->
        <path d="M10,20 Q16,8 22,20 T34,20 T46,20 T58,20" fill="none" stroke="#5af55a" stroke-width="1.5"/>
        <!-- Knobs -->
        <circle cx="14" cy="48" r="6" fill="#444" stroke="${STROKE}" stroke-width="1"/>
        <circle cx="32" cy="48" r="6" fill="#444" stroke="${STROKE}" stroke-width="1"/>
        <circle cx="50" cy="48" r="6" fill="#444" stroke="${STROKE}" stroke-width="1"/>
        <!-- Output leads -->
        <line x1="64" y1="24" x2="80" y2="24" stroke="${LEAD}" stroke-width="2"/>
        <line x1="64" y1="48" x2="80" y2="48" stroke="${LEAD}" stroke-width="2"/>
        <text x="66" y="20" font-family="sans-serif" font-size="6" fill="${LABEL}">SIG</text>
        <text x="66" y="44" font-family="sans-serif" font-size="6" fill="${LABEL}">GND</text>
      </svg>`;
  }
}

// ─── DC-DC boost converter module (MT3608-style "2 A adjustable") ────────────
//
// The common blue breakout: input pads on the left edge, output pads on the
// right, the inductor and the SOT-23-6 controller in between and the brass
// multi-turn trim pot that sets the output. `vout` (5-28 V) is the trim pot
// setting; the label shows it. VIN- and VOUT- are the same copper
// (BoostConverterParts registers them as one internal net).
//
//   velxio-boost-converter (132 × 60 px)
//     VIN+(0, 18)   VIN-(0, 42)   VOUT+(132, 18)   VOUT-(132, 42)

const BOOST_W = 132;
const BOOST_H = 60;
const BOOST_PCB = '#1d4fa0';
const BOOST_PCB_EDGE = '#0d2f66';
const BOOST_SILK = '#f2f5fa';
const BOOST_PAD = '#d4b35a';

function boostPad(x: number, y: number, edge: number, label: string, labelX: number, anchor: string): string {
  return `
      <circle cx="${x}" cy="${y}" r="4.6" fill="${BOOST_PAD}" stroke="#8a6d1e" stroke-width="0.8"/>
      <circle cx="${x}" cy="${y}" r="2" fill="#2a2a2a"/>
      <line x1="${Math.min(x, edge)}" y1="${y}" x2="${Math.max(x, edge)}" y2="${y}" stroke="#b8a060" stroke-width="2"/>
      <text x="${labelX}" y="${y + 2}" text-anchor="${anchor}" font-family="sans-serif" font-size="5.6" font-weight="bold" fill="${BOOST_SILK}">${label}</text>`;
}

function boostSvg(vout: number): string {
  const label = `${vout.toFixed(1)} V`;
  return `
    <style>${STYLE}svg{display:block;overflow:visible}</style>
    <svg width="${BOOST_W}" height="${BOOST_H}" viewBox="0 0 ${BOOST_W} ${BOOST_H}" xmlns="http://www.w3.org/2000/svg">
      <!-- PCB -->
      <rect x="6" y="2" width="${BOOST_W - 12}" height="${BOOST_H - 4}" rx="3" fill="${BOOST_PCB}" stroke="${BOOST_PCB_EDGE}" stroke-width="1.2"/>
      <!-- Input / output pads (left: IN, right: OUT) -->
      ${boostPad(13, 18, 0, 'IN+', 20, 'start')}
      ${boostPad(13, 42, 0, 'IN-', 20, 'start')}
      ${boostPad(BOOST_W - 13, 18, BOOST_W, 'OUT+', BOOST_W - 20, 'end')}
      ${boostPad(BOOST_W - 13, 42, BOOST_W, 'OUT-', BOOST_W - 20, 'end')}
      <!-- Input capacitor -->
      <rect x="36" y="9" width="7" height="12" rx="1" fill="#c9a26a" stroke="#7a5e30" stroke-width="0.5"/>
      <!-- Inductor (22 uH shielded power inductor) -->
      <rect x="40" y="25" width="24" height="24" rx="3" fill="#3a3a3a" stroke="#111" stroke-width="0.8"/>
      <circle cx="52" cy="37" r="8" fill="#4a4a4a" stroke="#222" stroke-width="0.6"/>
      <text x="52" y="39.5" text-anchor="middle" font-family="monospace" font-size="6.5" font-weight="bold" fill="#cfcfcf">220</text>
      <!-- MT3608 controller (SOT-23-6) -->
      <rect x="68" y="34" width="11" height="7" rx="0.6" fill="#1b1b1b" stroke="#000" stroke-width="0.4"/>
      <g stroke="#c0c0c0" stroke-width="0.9">
        <line x1="70" y1="32" x2="70" y2="34"/><line x1="73.5" y1="32" x2="73.5" y2="34"/><line x1="77" y1="32" x2="77" y2="34"/>
        <line x1="70" y1="41" x2="70" y2="43"/><line x1="73.5" y1="41" x2="73.5" y2="43"/><line x1="77" y1="41" x2="77" y2="43"/>
      </g>
      <!-- Output rectifier + capacitor -->
      <rect x="68" y="46" width="12" height="6" rx="0.6" fill="#2a2a2a" stroke="#000" stroke-width="0.4"/>
      <rect x="68" y="46" width="2.2" height="6" fill="#bbb"/>
      <rect x="88" y="38" width="7" height="12" rx="1" fill="#c9a26a" stroke="#7a5e30" stroke-width="0.5"/>
      <!-- Multi-turn trim pot (3296, blue body, brass screw) -->
      <rect x="66" y="6" width="26" height="22" rx="1.5" fill="#2f6fd0" stroke="#163f80" stroke-width="0.8"/>
      <circle cx="85" cy="12" r="4" fill="#d8b04a" stroke="#8a6d1e" stroke-width="0.8"/>
      <line x1="82.2" y1="14.8" x2="87.8" y2="9.2" stroke="#7a5a10" stroke-width="1.1"/>
      <text x="75" y="24" text-anchor="middle" font-family="sans-serif" font-size="4.6" fill="#dbe6f5">103</text>
      <!-- Set voltage -->
      <rect x="96" y="24" width="22" height="11" rx="1.5" fill="#0d2f66"/>
      <text x="107" y="31.8" text-anchor="middle" font-family="monospace" font-size="6.2" font-weight="bold" fill="#7ee08a">${label}</text>
      <text x="50" y="56" text-anchor="middle" font-family="sans-serif" font-size="4.6" fill="${BOOST_SILK}">BOOST 2A</text>
    </svg>`;
}

const BOOST_PINS = [
  { name: 'VIN+', x: 0, y: 18, signal: 'VCC', desc: 'IN+: input supply, 2-24 V' },
  { name: 'VIN-', x: 0, y: 42, signal: 'GND', desc: 'IN-: input ground, the same copper as OUT-' },
  { name: 'VOUT+', x: BOOST_W, y: 18, signal: 'VCC', desc: 'OUT+: boosted output, set by the trim pot (vout, 5-28 V)' },
  { name: 'VOUT-', x: BOOST_W, y: 42, signal: 'GND', desc: 'OUT-: output ground, the same copper as IN-' },
];

class BoostConverterElement extends HTMLElement {
  readonly pinInfo = BOOST_PINS.map((p, i) => ({
    name: p.name,
    x: p.x,
    y: p.y,
    number: i + 1,
    description: p.desc,
    signals: [{ type: 'power', signal: p.signal }] as Array<unknown>,
  }));
  private _vout = BOOST_VOUT_DEFAULT;
  private _efficiency = BOOST_EFFICIENCY_DEFAULT;

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.render();
  }

  get vout(): number {
    return this._vout;
  }
  set vout(v: unknown) {
    this._vout = boostVout(v, this._vout);
    this.render();
  }

  get efficiency(): number {
    return this._efficiency;
  }
  set efficiency(v: unknown) {
    this._efficiency = boostEfficiency(v, this._efficiency);
  }

  private render(): void {
    if (this.shadowRoot) this.shadowRoot.innerHTML = boostSvg(this._vout);
  }
}

function def(tag: string, cls: CustomElementConstructor) {
  if (typeof customElements === 'undefined') return;
  if (!customElements.get(tag)) customElements.define(tag, cls);
}

def('wokwi-reg-7805', Reg7805);
def('wokwi-reg-7812', Reg7812);
def('wokwi-reg-7905', Reg7905);
def('wokwi-reg-lm317', RegLM317);
def('wokwi-battery-9v', Battery9V);
def('wokwi-battery-aa', BatteryAA);
def('wokwi-battery-coin-cell', BatteryCoin);
def('wokwi-signal-generator', SignalGeneratorElement);
def('velxio-boost-converter', BoostConverterElement);
