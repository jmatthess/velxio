/**
 * NeopixelStripElement.ts — a WS2812B 5050 flexible LED strip, or a piece cut
 * from one.
 *
 *   velxio-neopixel-strip  (44 + pixels × spacing) × 40 px
 *     input end   5V(0, 10)  DIN(0, 20)  GND(0, 30)
 *     output end  5V_OUT(W, 10)  DOUT(W, 20)  GND_OUT(W, 30)
 *
 * Drawn the way the reel looks: a white (or black) flex PCB, one 5050 LED and
 * its decoupling capacitor per segment, the +5V and GND buses along the edges,
 * a data-direction arrow on every segment, and a cut line with its copper
 * half-pads between segments. `pixels = 1` is a single cut piece: one segment
 * with the pads of a cut on both ends.
 *
 * The pins sit on the end pads, so the input pins never move and the output
 * pins move with the end of the strip; a change of length announces itself
 * with 'pininfo-change' so the wires follow.
 *
 * setPixel(index, { r, g, b }) takes 0..255 channels, the way the WS2812 part
 * simulation hands them over; reset() turns every pixel off.
 */
import {
  STRIP_DEFAULT_PIXELS,
  STRIP_DEFAULT_SPACING,
  stripPixelCount,
  stripSpacing,
} from '../../simulation/neopixelStrip';

const STYLE = ':host{display:inline-block;line-height:0}svg{display:block;overflow:visible}';

/** Width of the pad zone at each end, px. */
const END = 22;
const HEIGHT = 40;
/** Pin rows: +5V, data, GND. */
const ROW_5V = 10;
const ROW_DATA = 20;
const ROW_GND = 30;

type Rgb = { r: number; g: number; b: number };

interface PcbStyle {
  board: string;
  edge: string;
  bus: string;
  ink: string;
  cut: string;
}

const PCB: Record<'white' | 'black', PcbStyle> = {
  white: { board: '#f6f6f2', edge: '#c9c9c0', bus: '#e6dcc0', ink: '#5a5a55', cut: '#8a8a82' },
  black: { board: '#1c1c1c', edge: '#000000', bus: '#2f2f2f', ink: '#d8d8d8', cut: '#9a9a9a' },
};

function pcbColour(raw: unknown): 'white' | 'black' {
  return String(raw ?? '').toLowerCase() === 'black' ? 'black' : 'white';
}

function channel(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(255, Math.max(0, Math.round(n)));
}

/** Copper pad (one end of a cut). */
function pad(x: number, y: number, w: number): string {
  return `<rect x="${x}" y="${y - 3}" width="${w}" height="6" rx="1" fill="#d4a548" stroke="#a87c22" stroke-width="0.5"/>`;
}

function stripSvg(pixels: number, spacing: number, pcb: 'white' | 'black'): string {
  const c = PCB[pcb];
  const W = END * 2 + pixels * spacing;
  const led = Math.max(8, Math.min(15, spacing - 6));
  const parts: string[] = [];

  // Board and the two supply buses.
  parts.push(
    `<rect x="0.5" y="1" width="${W - 1}" height="${HEIGHT - 2}" rx="1.5" fill="${c.board}" stroke="${c.edge}" stroke-width="1"/>`,
    `<line x1="${END}" y1="${ROW_5V}" x2="${W - END}" y2="${ROW_5V}" stroke="${c.bus}" stroke-width="2.2"/>`,
    `<line x1="${END}" y1="${ROW_GND}" x2="${W - END}" y2="${ROW_GND}" stroke="${c.bus}" stroke-width="2.2"/>`,
  );

  // End pads and their silk.
  const silk = (x: number, y: number, t: string, anchor: string) =>
    `<text x="${x}" y="${y + 1.6}" text-anchor="${anchor}" font-family="sans-serif" font-size="4.6" font-weight="bold" fill="${c.ink}">${t}</text>`;
  for (const [y, inLabel, outLabel] of [
    [ROW_5V, '+5V', '+5V'],
    [ROW_DATA, 'Din', 'Do'],
    [ROW_GND, 'GND', 'GND'],
  ] as const) {
    parts.push(pad(1.5, y, 8), silk(11, y, inLabel, 'start'));
    parts.push(pad(W - 9.5, y, 8), silk(W - 11, y, outLabel, 'end'));
  }

  // Cut lines between segments, each with its three pairs of half-pads.
  for (let i = 1; i < pixels; i++) {
    const x = END + i * spacing;
    parts.push(
      `<line x1="${x}" y1="2" x2="${x}" y2="${HEIGHT - 2}" stroke="${c.cut}" stroke-width="0.6" stroke-dasharray="1.6 1.2"/>`,
    );
    for (const y of [ROW_5V, ROW_DATA, ROW_GND]) {
      parts.push(pad(x - 4.5, y, 3.6), pad(x + 0.9, y, 3.6));
    }
  }

  // One segment per pixel: LED, capacitor, data arrow.
  for (let i = 0; i < pixels; i++) {
    const cx = END + (i + 0.5) * spacing;
    const cy = ROW_DATA;
    const h = led / 2;
    const lens = led * 0.36;
    parts.push(
      // Capacitor (0603) across the supply, above the LED.
      `<rect x="${cx - 2}" y="${ROW_5V - 1.2}" width="4" height="2.4" fill="#b08a5a" stroke="#7a5a32" stroke-width="0.3"/>`,
      // 5050 package.
      `<rect x="${cx - h}" y="${cy - h}" width="${led}" height="${led}" rx="1" fill="#fbfbf8" stroke="#b9b9b0" stroke-width="0.6"/>`,
      `<circle cx="${cx}" cy="${cy}" r="${lens}" fill="#e7e3cf" stroke="#cfc9ad" stroke-width="0.4"/>`,
      `<rect x="${cx - 1}" y="${cy - 1}" width="2" height="2" fill="#a9a48a"/>`,
      // Light: a soft glow and the lit lens, both off until a pixel arrives.
      `<circle class="glow" data-i="${i}" cx="${cx}" cy="${cy}" r="${led * 0.85}" fill="#000" opacity="0" filter="url(#blur)" pointer-events="none"/>`,
      `<circle class="lit" data-i="${i}" cx="${cx}" cy="${cy}" r="${lens}" fill="#000" opacity="0" pointer-events="none"/>`,
      // Data direction.
      `<path d="M${cx - 4} ${ROW_GND + 4.5} h6" stroke="${c.ink}" stroke-width="0.7"/>`,
      `<path d="M${cx + 2} ${ROW_GND + 3} l2.4 1.5 l-2.4 1.5 z" fill="${c.ink}"/>`,
    );
  }

  return `
    <style>${STYLE}</style>
    <svg width="${W}" height="${HEIGHT}" viewBox="0 0 ${W} ${HEIGHT}" xmlns="http://www.w3.org/2000/svg">
      <defs><filter id="blur" x="-1" y="-1" width="3" height="3"><feGaussianBlur stdDeviation="2.2"/></filter></defs>
      ${parts.join('\n      ')}
    </svg>`;
}

class NeopixelStripElement extends HTMLElement {
  private _pixels = STRIP_DEFAULT_PIXELS;
  private _spacing = STRIP_DEFAULT_SPACING;
  private _pcb: 'white' | 'black' = 'white';
  private colours: Rgb[] = [];
  private glows: SVGElement[] = [];
  private lits: SVGElement[] = [];

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.render();
  }

  get pixels(): number {
    return this._pixels;
  }
  set pixels(v: unknown) {
    const n = stripPixelCount(v);
    if (n === this._pixels) return;
    this._pixels = n;
    this.colours.length = Math.min(this.colours.length, n);
    this.render();
    this.announcePins();
  }

  get spacing(): number {
    return this._spacing;
  }
  set spacing(v: unknown) {
    const n = stripSpacing(v);
    if (n === this._spacing) return;
    this._spacing = n;
    this.render();
    this.announcePins();
  }

  get pcb(): string {
    return this._pcb;
  }
  set pcb(v: unknown) {
    const p = pcbColour(v);
    if (p === this._pcb) return;
    this._pcb = p;
    this.render();
  }

  /** Width on the canvas, px. */
  get stripWidth(): number {
    return END * 2 + this._pixels * this._spacing;
  }

  get pinInfo() {
    const W = this.stripWidth;
    const vcc = [{ type: 'power', signal: 'VCC' }] as Array<unknown>;
    const gnd = [{ type: 'power', signal: 'GND' }] as Array<unknown>;
    return [
      { name: '5V', x: 0, y: ROW_5V, number: 1, signals: vcc, description: '+5V in' },
      { name: 'DIN', x: 0, y: ROW_DATA, number: 2, signals: [], description: 'Data in' },
      { name: 'GND', x: 0, y: ROW_GND, number: 3, signals: gnd, description: 'Ground in' },
      {
        name: '5V_OUT',
        x: W,
        y: ROW_5V,
        number: 4,
        signals: vcc,
        description: '+5V out (same net as 5V)',
      },
      {
        name: 'DOUT',
        x: W,
        y: ROW_DATA,
        number: 5,
        signals: [],
        description: 'Data out to the next piece',
      },
      {
        name: 'GND_OUT',
        x: W,
        y: ROW_GND,
        number: 6,
        signals: gnd,
        description: 'Ground out (same net as GND)',
      },
    ];
  }

  /** Light pixel `index` with 0..255 channels; all zero is off. */
  setPixel(index: number, rgb: Partial<Rgb>): void {
    if (!Number.isInteger(index) || index < 0 || index >= this._pixels) return;
    const c = { r: channel(rgb?.r), g: channel(rgb?.g), b: channel(rgb?.b) };
    this.colours[index] = c;
    this.paint(index);
  }

  /** The colour pixel `index` was last given (off when never). */
  getPixel(index: number): Rgb {
    return { ...(this.colours[index] ?? { r: 0, g: 0, b: 0 }) };
  }

  /** Turn every pixel off. */
  reset(): void {
    this.colours = [];
    for (let i = 0; i < this._pixels; i++) this.paint(i);
  }

  private paint(i: number): void {
    const glow = this.glows[i];
    const lit = this.lits[i];
    if (!glow || !lit) return;
    const { r, g, b } = this.colours[i] ?? { r: 0, g: 0, b: 0 };
    const m = Math.max(r, g, b);
    if (m === 0) {
      glow.setAttribute('opacity', '0');
      lit.setAttribute('opacity', '0');
      return;
    }
    // Hue at full value, brightness as opacity: a dim pixel reads as a dim
    // version of its colour rather than as grey.
    const k = 255 / m;
    const fill = `rgb(${Math.round(r * k)},${Math.round(g * k)},${Math.round(b * k)})`;
    const level = m / 255;
    glow.setAttribute('fill', fill);
    glow.setAttribute('opacity', (0.25 + 0.6 * level).toFixed(2));
    lit.setAttribute('fill', fill);
    lit.setAttribute('opacity', (0.55 + 0.45 * level).toFixed(2));
  }

  private announcePins(): void {
    if (this.isConnected) this.dispatchEvent(new CustomEvent('pininfo-change'));
  }

  private render(): void {
    const root = this.shadowRoot;
    if (!root) return;
    root.innerHTML = stripSvg(this._pixels, this._spacing, this._pcb);
    this.glows = Array.from(root.querySelectorAll<SVGElement>('circle.glow'));
    this.lits = Array.from(root.querySelectorAll<SVGElement>('circle.lit'));
    for (let i = 0; i < this._pixels; i++) this.paint(i);
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('velxio-neopixel-strip')) {
  customElements.define('velxio-neopixel-strip', NeopixelStripElement);
}

export {};
