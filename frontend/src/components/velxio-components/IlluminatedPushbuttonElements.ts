/**
 * IlluminatedPushbuttonElements.ts — momentary pushbuttons with a built-in LED.
 *
 *   velxio-illuminated-pushbutton-16mm         Adafruit #1477 (The Pi Hut
 *                                              "16mm Illuminated Pushbutton –
 *                                              Momentary"), 76.8 × 100 px
 *   velxio-illuminated-pushbutton-mini-power   Adafruit #3105 (The Pi Hut
 *                                              "Mini Illuminated Momentary
 *                                              Pushbutton – Power Symbol"),
 *                                              38.4 × 58 px
 *
 * Both real parts are a normally-open SPST momentary switch plus an LED that
 * is electrically separate from the switch and has NO built-in resistor. So
 * both expose the same four pins (left → right along the bottom edge, on the
 * 0.1" / 9.6 px breadboard pitch):
 *
 *   SW1   switch contact 1   ┐ closed only while the button is held
 *   SW2   switch contact 2   ┘
 *   LED+  LED anode
 *   LED-  LED cathode
 *
 * Properties (set by the canvas from the component's properties):
 *   color       LED colour: blue | white | red | green | yellow (default blue)
 *   value       LED lit (boolean) — driven by BasicParts from the SPICE current
 *   brightness  0..1 — same contract as wokwi-led
 *   pressed     button held (boolean)
 *
 * Interaction matches wokwi-pushbutton: mouse / touch / Space press dispatches
 * `button-press`, release dispatches `button-release`; Ctrl/Cmd-click keeps it
 * held until the next click.
 */

export type IlluminatedButtonVariant = '16mm' | 'mini-power';

/** LED colours the picker offers, with their unlit / lit fills. */
export const ILLUMINATED_BUTTON_COLORS: Record<string, { lit: string; dim: string }> = {
  blue: { lit: '#4da3ff', dim: '#1d3b66' },
  white: { lit: '#ffffff', dim: '#b9bec6' },
  red: { lit: '#ff3b30', dim: '#6b1d1a' },
  green: { lit: '#3cff6a', dim: '#1d5a2c' },
  yellow: { lit: '#ffe14d', dim: '#6b5d1d' },
};

const PITCH = 9.6;

interface Geometry {
  width: number;
  height: number;
  pins: { name: string; x: number; y: number; description: string }[];
}

const PIN_NAMES = ['SW1', 'SW2', 'LED+', 'LED-'] as const;
const PIN_DESCRIPTIONS = [
  'Switch contact 1 (normally open)',
  'Switch contact 2 (normally open)',
  'LED anode (+), no built-in resistor',
  'LED cathode (−)',
];

function geometry(variant: IlluminatedButtonVariant): Geometry {
  const width = variant === '16mm' ? PITCH * 8 : PITCH * 4;
  const height = variant === '16mm' ? 100 : 58;
  // 16mm: lugs at 1, 3, 5, 7 pitches; mini: legs at 0.5, 1.5, 2.5, 3.5 pitches.
  const xs =
    variant === '16mm'
      ? [PITCH, PITCH * 3, PITCH * 5, PITCH * 7]
      : [PITCH * 0.5, PITCH * 1.5, PITCH * 2.5, PITCH * 3.5];
  return {
    width,
    height,
    pins: PIN_NAMES.map((name, i) => ({
      name,
      x: +xs[i]!.toFixed(2),
      y: height,
      description: PIN_DESCRIPTIONS[i]!,
    })),
  };
}

/** Pin table for a variant (exported for tests / tooling). */
export function illuminatedButtonPinInfo(variant: IlluminatedButtonVariant) {
  return geometry(variant).pins.map((p, i) => ({ ...p, number: i + 1, signals: [] as string[] }));
}

function colorOf(raw: unknown): { lit: string; dim: string } {
  const key = String(raw ?? 'blue').toLowerCase();
  return ILLUMINATED_BUTTON_COLORS[key] ?? ILLUMINATED_BUTTON_COLORS.blue!;
}

const STYLE = `
  :host { display: inline-block; line-height: 0; user-select: none; -webkit-user-select: none; }
  button { all: unset; display: block; cursor: pointer; touch-action: none; }
  button:focus-visible { outline: 1px dashed #4da3ff; outline-offset: 1px; }
  .cap { transition: transform 40ms linear; transform-box: fill-box; transform-origin: center; }
  .pressed .cap { transform: scale(0.92); }
  text { font-family: sans-serif; pointer-events: none; }
`;

function lugs(g: Geometry, variant: IlluminatedButtonVariant, top: number): string {
  const labels = ['1', '2', '+', '−'];
  return g.pins
    .map((p, i) => {
      if (variant === '16mm') {
        // Flat solder lug with a hole, the way the real part's terminals look.
        return `
          <rect x="${p.x - 2.5}" y="${top}" width="5" height="${g.height - top}" fill="#c9ccd1" stroke="#7d828a" stroke-width="0.5"/>
          <circle cx="${p.x}" cy="${top + 9}" r="1.3" fill="#3a3d42"/>
          <text x="${p.x + 4}" y="${top + 11}" font-size="7" fill="#9aa0a8">${labels[i]}</text>`;
      }
      return `<rect x="${p.x - 1}" y="${top}" width="2" height="${g.height - top}" fill="#c9ccd1"/>`;
    })
    .join('');
}

function render16mm(g: Geometry, c: { lit: string; dim: string }, lit: number): string {
  const cx = g.width / 2;
  const cy = 36;
  return `
    <svg width="${g.width}" height="${g.height}" viewBox="0 0 ${g.width} ${g.height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <radialGradient id="bezel" cx="40%" cy="35%" r="70%">
          <stop offset="0" stop-color="#f4f5f7"/><stop offset="0.6" stop-color="#b8bcc3"/><stop offset="1" stop-color="#6f747c"/>
        </radialGradient>
        <radialGradient id="glow" cx="50%" cy="50%" r="50%">
          <stop offset="0" stop-color="${c.lit}" stop-opacity="0.9"/><stop offset="1" stop-color="${c.lit}" stop-opacity="0"/>
        </radialGradient>
      </defs>
      ${lugs(g, '16mm', 70)}
      <rect x="6" y="64" width="${g.width - 12}" height="8" rx="2" fill="#2a2d31"/>
      <circle cx="${cx}" cy="${cy}" r="${cx}" fill="url(#glow)" opacity="${(lit * 0.8).toFixed(3)}"/>
      <circle cx="${cx}" cy="${cy}" r="34" fill="url(#bezel)" stroke="#5c6168" stroke-width="0.8"/>
      <circle cx="${cx}" cy="${cy}" r="27" fill="#3b3f45"/>
      <g class="cap">
        <circle cx="${cx}" cy="${cy}" r="24" fill="${c.dim}" stroke="#1c1f23" stroke-width="0.8"/>
        <circle cx="${cx}" cy="${cy}" r="24" fill="${c.lit}" opacity="${lit.toFixed(3)}"/>
        <ellipse cx="${cx - 7}" cy="${cy - 9}" rx="9" ry="5" fill="#ffffff" opacity="0.25"/>
      </g>
    </svg>`;
}

function renderMini(g: Geometry, c: { lit: string; dim: string }, lit: number): string {
  const cx = g.width / 2;
  const cy = 19;
  // IEC 5009 power symbol: an open ring with a bar through the gap.
  const r = 6.5;
  const a = (40 * Math.PI) / 180;
  const x1 = cx - r * Math.sin(a);
  const x2 = cx + r * Math.sin(a);
  const y = cy - r * Math.cos(a) + 1;
  const symbolColor = lit > 1e-3 ? c.lit : c.dim;
  return `
    <svg width="${g.width}" height="${g.height}" viewBox="0 0 ${g.width} ${g.height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <radialGradient id="glow" cx="50%" cy="50%" r="50%">
          <stop offset="0" stop-color="${c.lit}" stop-opacity="0.9"/><stop offset="1" stop-color="${c.lit}" stop-opacity="0"/>
        </radialGradient>
      </defs>
      ${lugs(g, 'mini-power', 36)}
      <rect x="2" y="2" width="${g.width - 4}" height="35" rx="3" fill="#222428" stroke="#0e0f11" stroke-width="0.8"/>
      <circle cx="${cx}" cy="${cy}" r="18" fill="url(#glow)" opacity="${(lit * 0.7).toFixed(3)}"/>
      <g class="cap">
        <circle cx="${cx}" cy="${cy}" r="14.5" fill="#2e3136" stroke="#08090a" stroke-width="0.8"/>
        <circle cx="${cx}" cy="${cy}" r="13" fill="#383c42"/>
        <path d="M ${x1.toFixed(2)} ${(y + 1).toFixed(2)} A ${r} ${r} 0 1 0 ${x2.toFixed(2)} ${(y + 1).toFixed(2)}"
              fill="none" stroke="${symbolColor}" stroke-width="2" stroke-linecap="round"/>
        <line x1="${cx}" y1="${cy - r - 1.5}" x2="${cx}" y2="${cy}" stroke="${symbolColor}" stroke-width="2" stroke-linecap="round"/>
        <ellipse cx="${cx - 4}" cy="${cy - 6}" rx="5" ry="2.5" fill="#ffffff" opacity="0.12"/>
      </g>
      <text x="${PITCH * 2.5 + 2}" y="${g.height - 6}" font-size="5" fill="#9aa0a8">+</text>
      <text x="${PITCH * 3.5 + 2}" y="${g.height - 6}" font-size="5" fill="#9aa0a8">−</text>
    </svg>`;
}

function makeIlluminatedButtonClass(variant: IlluminatedButtonVariant) {
  const g = geometry(variant);
  return class IlluminatedPushbuttonElement extends HTMLElement {
    static get observedAttributes() {
      return ['color'];
    }

    private _color = 'blue';
    private _value = false;
    private _brightness = 1;
    private _pressed = false;
    private _sticky = false;
    private _button: HTMLButtonElement | null = null;

    readonly pinInfo = illuminatedButtonPinInfo(variant);

    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${STYLE}</style><button type="button" aria-label="illuminated pushbutton"></button>`;
      this._button = root.querySelector('button');
      const b = this._button!;
      const down = (e: Event) => {
        if (e.type === 'touchstart') e.preventDefault();
        this.down();
      };
      const up = (e: Event) => this.up(e as MouseEvent);
      b.addEventListener('mousedown', down);
      b.addEventListener('touchstart', down, { passive: false });
      b.addEventListener('mouseup', up);
      b.addEventListener('touchend', up);
      b.addEventListener('mouseleave', (e) => {
        if (!this._sticky) this.up(e as MouseEvent);
      });
      b.addEventListener('keydown', (e) => {
        if (e.key === ' ' || e.key === 'Spacebar') {
          e.preventDefault();
          this.down();
        }
      });
      b.addEventListener('keyup', (e) => {
        if (e.key === ' ' || e.key === 'Spacebar') this.up(e as unknown as MouseEvent);
      });
      this.render();
    }

    attributeChangedCallback(name: string, _old: string | null, value: string | null) {
      if (name === 'color' && value !== null) this.color = value;
    }

    get color() {
      return this._color;
    }
    set color(v: string) {
      const next = String(v ?? 'blue').toLowerCase();
      if (next === this._color) return;
      this._color = next;
      this.render();
    }

    get value() {
      return this._value;
    }
    set value(v: boolean) {
      const next = Boolean(v);
      if (next === this._value) return;
      this._value = next;
      this.render();
    }

    get brightness() {
      return this._brightness;
    }
    set brightness(v: number) {
      const n = Number(v);
      const next = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
      if (Math.abs(next - this._brightness) < 1e-3) return;
      this._brightness = next;
      this.render();
    }

    get pressed() {
      return this._pressed;
    }
    set pressed(v: boolean) {
      const next = Boolean(v);
      if (next === this._pressed) return;
      this._pressed = next;
      if (!next) this._sticky = false;
      this._button?.classList.toggle('pressed', next);
    }

    /** Press (idempotent): dispatches `button-press` once per press. */
    down() {
      if (this._pressed) {
        // A second click on a Ctrl/Cmd-latched button releases it.
        if (this._sticky) {
          this._sticky = false;
          this.pressed = false;
          this.dispatchEvent(new Event('button-release'));
        }
        return;
      }
      this.pressed = true;
      this.dispatchEvent(new Event('button-press'));
    }

    /** Release; Ctrl/Cmd held keeps it pressed (same as wokwi-pushbutton). */
    up(e?: MouseEvent | KeyboardEvent) {
      if (!this._pressed || this._sticky) return;
      if (e && (e.ctrlKey || e.metaKey)) {
        this._sticky = true;
        return;
      }
      this.pressed = false;
      this.dispatchEvent(new Event('button-release'));
    }

    private render() {
      if (!this._button) return;
      const c = colorOf(this._color);
      // wokwi-led contract: lit when value && brightness > 0, intensity by brightness.
      const lit = this._value && this._brightness > 0 ? 0.3 + 0.7 * this._brightness : 0;
      this._button.innerHTML = variant === '16mm' ? render16mm(g, c, lit) : renderMini(g, c, lit);
      this._button.classList.toggle('pressed', this._pressed);
    }
  };
}

function def(tag: string, cls: CustomElementConstructor) {
  if (typeof customElements === 'undefined') return;
  if (!customElements.get(tag)) customElements.define(tag, cls);
}

def('velxio-illuminated-pushbutton-16mm', makeIlluminatedButtonClass('16mm'));
def('velxio-illuminated-pushbutton-mini-power', makeIlluminatedButtonClass('mini-power'));

export {};
