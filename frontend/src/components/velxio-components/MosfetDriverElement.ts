/**
 * Adafruit MOSFET Driver, STEMMA JST PH 2 mm (Adafruit #5648): a low-side
 * N-channel switch (AO3406, 30 V, 70 mOhm) with a 1N4007 flyback diode, a
 * green ON LED on V+ and a red Sig LED on the input.
 *
 * Drawn as the board is seen from the top: the 3-pin JST PH input on the left
 * edge, the two-way terminal block on the right (- above +), the 0.1"
 * header along the bottom edge. 25.4 x 17.7 mm at 4 px/mm.
 *
 *   velxio-mosfet-driver (104 x 72 px)
 *     JST-IN(0, 22)  JST-V+(0, 34)  JST-GND(0, 46)         left, JST PH
 *     IN(40, 72)  V+(50, 72)  GND(60, 72)  OUT(70, 72)      bottom header
 *     LOAD-(104, 24)  LOAD+(104, 48)                        right, terminal block
 *
 * Same-named pads are the same copper (MosfetDriverParts registers them as
 * internal nets): JST-IN = IN, JST-V+ = V+ = LOAD+, JST-GND = GND, OUT = LOAD-.
 * `on` / `sig` light the two LEDs; the part layer sets them from the solve.
 */

const W = 104;
const H = 72;
const PCB = '#1b1b1b';
const PCB_EDGE = '#000';
const SILK = '#f4f4f4';
const PAD = '#d4b35a';
const PLASTIC = '#eee5cf';
const PLASTIC_EDGE = '#b8ad92';

const STYLE = ':host{display:inline-block;line-height:0}svg{display:block;overflow:visible}';

function ledSvg(x: number, y: number, lit: boolean, colour: string, glow: string): string {
  return `
      ${lit ? `<circle cx="${x + 3}" cy="${y + 1.5}" r="6" fill="${glow}" opacity="0.55"/>` : ''}
      <rect x="${x}" y="${y}" width="6" height="3" rx="0.4" fill="${lit ? colour : '#e8e2d0'}" stroke="#8c8c8c" stroke-width="0.4"/>`;
}

function headerHole(x: number, label: string): string {
  return `
      <circle cx="${x}" cy="${H - 7}" r="3.4" fill="${PAD}" stroke="#8a6d1e" stroke-width="0.6"/>
      <circle cx="${x}" cy="${H - 7}" r="1.5" fill="#111"/>
      <line x1="${x}" y1="${H - 3.6}" x2="${x}" y2="${H}" stroke="#b8a060" stroke-width="1.6"/>
      <text x="${x}" y="${H - 12.5}" text-anchor="middle" font-family="sans-serif" font-size="3.6" font-weight="bold" fill="${SILK}">${label}</text>`;
}

function jstPin(y: number): string {
  return `<rect x="0" y="${y - 1}" width="20" height="2" fill="#c8c8c8"/>`;
}

function mosfetDriverSvg(on: boolean, sig: boolean): string {
  return `
    <style>${STYLE}</style>
    <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">
      <!-- PCB -->
      <rect x="3" y="2" width="${W - 6}" height="${H - 4}" rx="6" fill="${PCB}" stroke="${PCB_EDGE}" stroke-width="1"/>
      <rect x="4.5" y="3.5" width="${W - 9}" height="${H - 7}" rx="5" fill="none" stroke="#c9a24a" stroke-width="0.6"/>
      <!-- JST PH 3-pin input (left) -->
      ${jstPin(22)}${jstPin(34)}${jstPin(46)}
      <rect x="4" y="14" width="15" height="40" rx="1" fill="${PLASTIC}" stroke="${PLASTIC_EDGE}" stroke-width="0.7"/>
      <rect x="8" y="18" width="8" height="10" fill="#d9cfb4"/>
      <rect x="8" y="40" width="8" height="10" fill="#d9cfb4"/>
      <!-- ON / Sig LEDs -->
      ${ledSvg(14, 8, on, '#6dff7a', '#3cff55')}
      <text x="5" y="11.5" font-family="sans-serif" font-size="4.2" font-weight="bold" fill="${SILK}">ON</text>
      ${ledSvg(14, 58, sig, '#ff4a3a', '#ff2a1a')}
      <text x="5" y="61.5" font-family="sans-serif" font-size="4.2" font-weight="bold" fill="${SILK}">Sig</text>
      <!-- AO3406 (SOT-23) and passives -->
      <rect x="32" y="8" width="11" height="7" rx="0.5" fill="#222" stroke="#000" stroke-width="0.4"/>
      <text x="37.5" y="13" text-anchor="middle" font-family="monospace" font-size="3" fill="#bbb">A6ZL</text>
      <rect x="34" y="18" width="6" height="3" fill="#2b2b2b" stroke="#aaa" stroke-width="0.3"/>
      <rect x="28" y="22" width="6" height="3" fill="#2b2b2b" stroke="#aaa" stroke-width="0.3"/>
      <rect x="40" y="46" width="6" height="3" fill="#2b2b2b" stroke="#aaa" stroke-width="0.3"/>
      <!-- 1N4007 flyback (SMA) -->
      <rect x="54" y="45" width="9" height="5" rx="0.5" fill="#2a2a2a" stroke="#000" stroke-width="0.4"/>
      <rect x="61" y="45" width="2" height="5" fill="#bbb"/>
      <!-- Silk title -->
      <text x="59" y="10" text-anchor="middle" font-family="sans-serif" font-size="5" font-weight="bold" fill="${SILK}">Motor/</text>
      <text x="59" y="16" text-anchor="middle" font-family="sans-serif" font-size="5" font-weight="bold" fill="${SILK}">MOSFET</text>
      <text x="59" y="22" text-anchor="middle" font-family="sans-serif" font-size="5" font-weight="bold" fill="${SILK}">Driver</text>
      <!-- Terminal block (- above +) -->
      <line x1="${W - 12}" y1="24" x2="${W}" y2="24" stroke="#b8a060" stroke-width="1.6"/>
      <line x1="${W - 12}" y1="48" x2="${W}" y2="48" stroke="#b8a060" stroke-width="1.6"/>
      <rect x="49" y="26" width="38" height="24" rx="1.5" fill="${PLASTIC}" stroke="${PLASTIC_EDGE}" stroke-width="0.7"/>
      <rect x="52" y="28" width="22" height="8.5" rx="0.8" fill="#e2d8bf" stroke="${PLASTIC_EDGE}" stroke-width="0.5"/>
      <rect x="52" y="39" width="22" height="8.5" rx="0.8" fill="#e2d8bf" stroke="${PLASTIC_EDGE}" stroke-width="0.5"/>
      <circle cx="81" cy="32" r="2.6" fill="#d7ccb0" stroke="${PLASTIC_EDGE}" stroke-width="0.5"/>
      <circle cx="81" cy="44" r="2.6" fill="#d7ccb0" stroke="${PLASTIC_EDGE}" stroke-width="0.5"/>
      <!-- Mounting holes with - / + marks -->
      <circle cx="${W - 12}" cy="14" r="5.4" fill="${PAD}" stroke="#8a6d1e" stroke-width="0.6"/>
      <circle cx="${W - 12}" cy="14" r="3.2" fill="#3a3a3a"/>
      <circle cx="${W - 12}" cy="${H - 14}" r="5.4" fill="${PAD}" stroke="#8a6d1e" stroke-width="0.6"/>
      <circle cx="${W - 12}" cy="${H - 14}" r="3.2" fill="#3a3a3a"/>
      <circle cx="${W - 12}" cy="26" r="3" fill="${SILK}"/>
      <rect x="${W - 13.8}" y="25.4" width="3.6" height="1.2" fill="${PCB}"/>
      <circle cx="${W - 12}" cy="46" r="3" fill="${SILK}"/>
      <rect x="${W - 13.8}" y="45.4" width="3.6" height="1.2" fill="${PCB}"/>
      <rect x="${W - 12.6}" y="44.2" width="1.2" height="3.6" fill="${PCB}"/>
      <!-- 0.1" header (bottom) -->
      ${headerHole(40, 'IN')}
      ${headerHole(50, 'V+')}
      ${headerHole(60, 'GND')}
      ${headerHole(70, 'OUT')}
    </svg>`;
}

export const MOSFET_DRIVER_PINS = [
  { name: 'JST-IN', x: 0, y: 22, power: false, desc: 'JST PH In: the control signal, 2.5-20 V turns the load on. The same copper as the header IN' },
  { name: 'JST-V+', x: 0, y: 34, power: true, desc: 'JST PH V+: load supply, 3-30 V. The same copper as the header V+ and the + terminal' },
  { name: 'JST-GND', x: 0, y: 46, power: true, desc: 'JST PH GND: common ground for power and logic. The same copper as the header GND' },
  { name: 'IN', x: 40, y: H, power: false, desc: 'In: the control signal, 2.5-20 V turns the load on (10 kOhm pull-down on the board)' },
  { name: 'V+', x: 50, y: H, power: true, desc: 'V+: load supply, 3-30 V. Feeds the ON LED and the flyback diode; the same copper as the + terminal' },
  { name: 'GND', x: 60, y: H, power: true, desc: 'GND: common ground for power and logic, the MOSFET source' },
  { name: 'OUT', x: 70, y: H, power: false, desc: 'Out: the MOSFET drain, pulled to GND while In is high. The same copper as the - terminal' },
  { name: 'LOAD-', x: W, y: 24, power: false, desc: '- terminal: the load\'s negative side, switched to GND while In is high (1.5 A continuous, 3 A peak)' },
  { name: 'LOAD+', x: W, y: 48, power: true, desc: '+ terminal: the load\'s positive side, V+' },
] as const;

class MosfetDriverElement extends HTMLElement {
  readonly pinInfo = MOSFET_DRIVER_PINS.map((p, i) => ({
    name: p.name,
    x: p.x,
    y: p.y,
    number: i + 1,
    description: p.desc,
    signals: (p.power ? [{ type: 'power', signal: p.name.endsWith('GND') ? 'GND' : 'VCC' }] : []) as Array<unknown>,
  }));
  private _on = false;
  private _sig = false;

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.render();
  }

  /** The green ON LED (V+ present). */
  get on(): boolean {
    return this._on;
  }
  set on(v: unknown) {
    const next = Boolean(v);
    if (next === this._on) return;
    this._on = next;
    this.render();
  }

  /** The red Sig LED (the input is high). */
  get sig(): boolean {
    return this._sig;
  }
  set sig(v: unknown) {
    const next = Boolean(v);
    if (next === this._sig) return;
    this._sig = next;
    this.render();
  }

  private render(): void {
    if (this.shadowRoot) this.shadowRoot.innerHTML = mosfetDriverSvg(this._on, this._sig);
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('velxio-mosfet-driver')) {
  customElements.define('velxio-mosfet-driver', MosfetDriverElement);
}
