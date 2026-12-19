// @vitest-environment jsdom
/**
 * The WS2812B strip part (`neopixel-strip`) and the DIN -> DOUT chaining every
 * addressable part now shares (simulation/parts/ws2812Chain.ts,
 * attachWs2812Feed in SensorParts).
 *
 * A part with N pixels keeps the first N pixels of the stream on its DIN and
 * passes the rest on DOUT, so a piece wired behind another lights the pixels
 * after it, and a piece whose chain reaches no board pin lights nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../components/velxio-components/NeopixelStripElement';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/SensorParts';
import {
  resolveWs2812Feed,
  ws2812PixelCount,
  ws2812ChainFingerprint,
} from '../simulation/parts/ws2812Chain';
import { traceDetailed, type TraceState } from '../simulation/PinTrace';
import { useSimulatorStore, Esp32BridgeShim } from '../store/useSimulatorStore';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import { COMPONENT_RATINGS } from '../simulation/verify/componentRatings';
import { stripPixelCount, STRIP_MAX_PIXELS } from '../simulation/neopixelStrip';
import metadata from '../../public/components-metadata.json';
import { componentSearchKeywords } from '../data/componentSearchKeywords';
import { normalizeCategory, subcategoryOf } from '../data/componentTaxonomy';
import type { ComponentMetadata } from '../types/component-metadata';
import { runNetlist } from './helpers/testSolver';

type Rgb = { r: number; g: number; b: number };
type StripEl = HTMLElement & {
  pixels: unknown;
  spacing: unknown;
  pcb: unknown;
  pinInfo: Array<{ name: string; x: number; y: number }>;
  setPixel: (i: number, rgb: Rgb) => void;
  getPixel: (i: number) => Rgb;
  reset: () => void;
};

const OFF: Rgb = { r: 0, g: 0, b: 0 };

function makeStrip(pixels = 8): StripEl {
  const el = document.createElement('velxio-neopixel-strip') as StripEl;
  el.pixels = pixels;
  return el;
}

// ─── Circuit fixtures ────────────────────────────────────────────────────────

type Comp = {
  id: string;
  metadataId: string;
  x: number;
  y: number;
  properties: Record<string, unknown>;
};
type Wire = {
  id: string;
  start: { componentId: string; pinName: string; x: number; y: number };
  end: { componentId: string; pinName: string; x: number; y: number };
  waypoints: never[];
  color: string;
};

let wireSeq = 0;
function wire(a: string, ap: string, b: string, bp: string): Wire {
  return {
    id: `w${wireSeq++}`,
    start: { componentId: a, pinName: ap, x: 0, y: 0 },
    end: { componentId: b, pinName: bp, x: 0, y: 0 },
    waypoints: [],
    color: '#0f0',
  };
}
const strip = (id: string, pixels: number | string): Comp => ({
  id,
  metadataId: 'neopixel-strip',
  x: 0,
  y: 0,
  properties: { pixels },
});
const BOARD = { id: 'uno', boardKind: 'arduino-uno', x: 0, y: 0 };

function circuit(components: Comp[], wires: Wire[]): TraceState {
  return { components, wires, boards: [BOARD] } as unknown as TraceState;
}

/** A head strip on GPIO 6 and pieces chained behind it, DOUT -> DIN. */
function chain(...pieces: Array<[string, number]>): TraceState {
  const comps = pieces.map(([id, n]) => strip(id, n));
  const wires = [wire('uno', '6', pieces[0][0], 'DIN')];
  for (let i = 1; i < pieces.length; i++) {
    wires.push(wire(pieces[i - 1][0], 'DOUT', pieces[i][0], 'DIN'));
  }
  return circuit(comps, wires);
}

// ─── Simulators ──────────────────────────────────────────────────────────────

/** An ESP32-like board: the engine hands whole frames to every part on a pin. */
function makeRmtSimulator() {
  const sinks = new Map<number, Set<(px: Rgb[]) => void>>();
  return {
    pinManager: { onPinChange: vi.fn(() => () => {}), onPwmChange: vi.fn(() => () => {}) },
    getCurrentCycles: () => -1,
    subscribeWs2812: vi.fn((pin: number, sink: (px: Rgb[]) => void) => {
      if (!sinks.has(pin)) sinks.set(pin, new Set());
      sinks.get(pin)!.add(sink);
      return () => sinks.get(pin)!.delete(sink);
    }),
    emitFrame: (pin: number, px: Rgb[]) => sinks.get(pin)?.forEach((s) => s(px)),
    sinkCount: (pin: number) => sinks.get(pin)?.size ?? 0,
  };
}

/** An AVR-like board that bit-bangs the line: every part decodes the edges. */
function makeBitBangSimulator(clockHz = 16_000_000) {
  let cycles = 0;
  const handlers = new Map<number, Set<(pin: number, high: boolean) => void>>();
  return {
    pinManager: {
      onPinChange: vi.fn((pin: number, cb: (p: number, h: boolean) => void) => {
        if (!handlers.has(pin)) handlers.set(pin, new Set());
        handlers.get(pin)!.add(cb);
        return () => handlers.get(pin)!.delete(cb);
      }),
      onPwmChange: vi.fn(() => () => {}),
    },
    getClockHz: () => clockHz,
    getCurrentCycles: () => cycles,
    /** One frame: a latch gap, then 24 bits a pixel, GRB, MSB first. */
    sendFrame(pin: number, pixels: Rgb[]) {
      const us = (n: number) => Math.max(1, Math.round(clockHz * n * 1e-6));
      const edge = (high: boolean) => handlers.get(pin)?.forEach((h) => h(pin, high));
      cycles += us(80);
      for (const { r, g, b } of pixels) {
        for (const byte of [g, r, b]) {
          for (let i = 7; i >= 0; i--) {
            const one = (byte >> i) & 1;
            edge(true);
            cycles += one ? us(0.7) : us(0.35);
            edge(false);
            cycles += one ? us(0.55) : us(0.9);
          }
        }
      }
    },
  };
}

/** The pin helper the canvas hands a part: the same trace, against the store. */
const helperFor = (id: string) => (pin: string) =>
  traceDetailed(useSimulatorStore.getState() as unknown as TraceState, id, pin, 0).arduinoPin;

function setCircuit(state: TraceState): void {
  useSimulatorStore.setState(state as never);
}

const frame = (n: number): Rgb[] =>
  Array.from({ length: n }, (_, i) => ({ r: i + 1, g: 100 + i, b: 200 - i }));

let cleanups: Array<() => void> = [];
function attach(id: string, el: unknown, sim: unknown, metadataId = 'neopixel-strip') {
  const logic = PartSimulationRegistry.get(metadataId)!;
  const c = logic.attachEvents!(el as never, sim as never, helperFor(id), id);
  if (c) cleanups.push(c);
  return c;
}

let saved: { components: unknown; wires: unknown; boards: unknown };
beforeEach(() => {
  const s = useSimulatorStore.getState() as unknown as typeof saved;
  saved = { components: s.components, wires: s.wires, boards: s.boards };
});
afterEach(() => {
  cleanups.forEach((c) => c());
  cleanups = [];
  useSimulatorStore.setState(saved as never);
});

// ─── The element ─────────────────────────────────────────────────────────────

describe('velxio-neopixel-strip — the element', () => {
  it('registers and draws one LED per pixel', () => {
    expect(customElements.get('velxio-neopixel-strip')).toBeDefined();
    const el = makeStrip(8);
    expect(el.shadowRoot!.querySelectorAll('circle.lit')).toHaveLength(8);
    el.pixels = 1;
    expect(el.shadowRoot!.querySelectorAll('circle.lit')).toHaveLength(1);
    el.pixels = 500;
    expect(el.pixels).toBe(STRIP_MAX_PIXELS);
    expect(el.shadowRoot!.querySelectorAll('circle.lit')).toHaveLength(STRIP_MAX_PIXELS);
    el.pixels = '3';
    expect(el.shadowRoot!.querySelectorAll('circle.lit')).toHaveLength(3);
  });

  it('defaults to 8 pixels on a white PCB, 30 px apart', () => {
    const el = document.createElement('velxio-neopixel-strip') as StripEl;
    expect(el.pixels).toBe(8);
    expect(el.spacing).toBe(30);
    expect(el.pcb).toBe('white');
    el.pcb = 'black';
    expect(el.pcb).toBe('black');
    el.pcb = 'purple';
    expect(el.pcb).toBe('white');
  });

  it('has its pads at the two ends, the output end following the length', () => {
    const el = makeStrip(8);
    const pins = Object.fromEntries(el.pinInfo.map((p) => [p.name, p]));
    expect(Object.keys(pins)).toEqual(['5V', 'DIN', 'GND', '5V_OUT', 'DOUT', 'GND_OUT']);
    for (const n of ['5V', 'DIN', 'GND']) expect(pins[n].x).toBe(0);
    const w = Number(el.shadowRoot!.querySelector('svg')!.getAttribute('width'));
    for (const n of ['5V_OUT', 'DOUT', 'GND_OUT']) expect(pins[n].x).toBe(w);
    expect(pins.DIN.y).toBe(pins.DOUT.y);

    el.pixels = 1;
    const one = Object.fromEntries(el.pinInfo.map((p) => [p.name, p]));
    expect(one.DIN.x).toBe(0);
    expect(one.DOUT.x).toBeLessThan(pins.DOUT.x);
  });

  it('announces a change of length so the wires follow the pads', () => {
    const el = makeStrip(8);
    document.body.appendChild(el);
    const seen = vi.fn();
    el.addEventListener('pininfo-change', seen);
    el.pixels = 4;
    el.spacing = 40;
    el.pcb = 'black'; // colour only: the pads do not move
    expect(seen).toHaveBeenCalledTimes(2);
    el.remove();
  });

  it('lights the pixel it is given, and only that one', () => {
    const el = makeStrip(8);
    el.setPixel(3, { r: 255, g: 0, b: 0 });
    const lit = [...el.shadowRoot!.querySelectorAll('circle.lit')];
    expect(Number(lit[3].getAttribute('opacity'))).toBeGreaterThan(0.5);
    expect(lit[3].getAttribute('fill')).toBe('rgb(255,0,0)');
    lit.forEach((c, i) => i !== 3 && expect(c.getAttribute('opacity')).toBe('0'));
    expect(el.getPixel(3)).toEqual({ r: 255, g: 0, b: 0 });

    el.setPixel(8, { r: 1, g: 1, b: 1 }); // past the end: ignored
    el.setPixel(-1, { r: 1, g: 1, b: 1 });
    el.setPixel(3, OFF);
    expect(lit[3].getAttribute('opacity')).toBe('0');
  });

  it('keeps its colours across a re-render, and reset() turns them off', () => {
    const el = makeStrip(4);
    el.setPixel(1, { r: 0, g: 0, b: 64 });
    el.pcb = 'black';
    const lit = () => [...el.shadowRoot!.querySelectorAll('circle.lit')];
    expect(lit()[1].getAttribute('fill')).toBe('rgb(0,0,255)'); // hue at full value
    expect(Number(lit()[1].getAttribute('opacity'))).toBeLessThan(0.8); // dim
    el.reset();
    expect(lit()[1].getAttribute('opacity')).toBe('0');
  });
});

// ─── Resolving the chain ─────────────────────────────────────────────────────

describe('resolveWs2812Feed', () => {
  it('a part on a board pin heads its chain', () => {
    expect(resolveWs2812Feed(chain(['A', 8]), 'A')).toEqual({ pin: 6, offset: 0 });
  });

  it('a cut piece behind a strip of 8 starts at pixel 8', () => {
    expect(resolveWs2812Feed(chain(['A', 8], ['B', 1]), 'B')).toEqual({ pin: 6, offset: 8 });
  });

  it('three pieces of 3, 1 and 4 start at 0, 3 and 4', () => {
    const s = chain(['A', 3], ['B', 1], ['C', 4]);
    expect(resolveWs2812Feed(s, 'A')).toEqual({ pin: 6, offset: 0 });
    expect(resolveWs2812Feed(s, 'B')).toEqual({ pin: 6, offset: 3 });
    expect(resolveWs2812Feed(s, 'C')).toEqual({ pin: 6, offset: 4 });
  });

  it('reads the head through a series resistor on its DIN', () => {
    const s = circuit(
      [
        { id: 'R1', metadataId: 'resistor', x: 0, y: 0, properties: { value: '330' } },
        strip('A', 8),
        strip('B', 1),
      ],
      [wire('uno', '6', 'R1', '1'), wire('R1', '2', 'A', 'DIN'), wire('A', 'DOUT', 'B', 'DIN')],
    );
    expect(resolveWs2812Feed(s, 'B')).toEqual({ pin: 6, offset: 8 });
  });

  it('counts every kind of addressable part upstream', () => {
    const comps: Comp[] = [
      { id: 'px', metadataId: 'neopixel', x: 0, y: 0, properties: {} },
      { id: 'ring', metadataId: 'led-ring', x: 0, y: 0, properties: { pixels: '12' } },
      { id: 'mx', metadataId: 'neopixel-matrix', x: 0, y: 0, properties: { rows: '4', cols: 2 } },
      strip('S', 5),
    ];
    const s = circuit(comps, [
      wire('uno', '6', 'px', 'DIN'),
      wire('px', 'DOUT', 'ring', 'DIN'),
      wire('ring', 'DOUT', 'mx', 'DIN'),
      wire('mx', 'DOUT', 'S', 'DIN'),
    ]);
    expect(resolveWs2812Feed(s, 'ring')!.offset).toBe(1);
    expect(resolveWs2812Feed(s, 'mx')!.offset).toBe(13);
    expect(resolveWs2812Feed(s, 'S')!.offset).toBe(21);
  });

  it('a chain that reaches no board pin resolves to nothing', () => {
    // DIN wired to nothing.
    expect(resolveWs2812Feed(circuit([strip('A', 8)], []), 'A')).toBeNull();
    // DIN on a part that is not addressable.
    const led = { id: 'L', metadataId: 'led', x: 0, y: 0, properties: {} };
    expect(
      resolveWs2812Feed(circuit([led, strip('A', 8)], [wire('L', 'A', 'A', 'DIN')]), 'A'),
    ).toBeNull();
    // Head of the chain unwired.
    const s = circuit([strip('A', 8), strip('B', 1)], [wire('A', 'DOUT', 'B', 'DIN')]);
    expect(resolveWs2812Feed(s, 'B')).toBeNull();
    // A loop has no head.
    const loop = circuit(
      [strip('A', 2), strip('B', 2)],
      [wire('A', 'DOUT', 'B', 'DIN'), wire('B', 'DOUT', 'A', 'DIN')],
    );
    expect(resolveWs2812Feed(loop, 'A')).toBeNull();
    // DIN wired to the next piece's DIN, not its DOUT: no data source.
    const backwards = circuit(
      [strip('A', 2), strip('B', 2)],
      [wire('uno', '6', 'A', 'DOUT'), wire('A', 'DIN', 'B', 'DIN')],
    );
    expect(resolveWs2812Feed(backwards, 'B')).toBeNull();
  });

  it('survives a state with no circuit in it', () => {
    expect(resolveWs2812Feed({} as TraceState, 'A')).toBeNull();
  });

  it('pixel counts and the fingerprint follow the properties', () => {
    expect(ws2812PixelCount('neopixel-strip', {})).toBe(8);
    expect(ws2812PixelCount('neopixel-strip', { pixels: '0' })).toBe(1);
    expect(ws2812PixelCount('led-ring', {})).toBe(16);
    expect(ws2812PixelCount('neopixel-matrix', {})).toBe(64);
    expect(ws2812PixelCount('led', {})).toBeNull();
    const a = ws2812ChainFingerprint(chain(['A', 8]));
    expect(ws2812ChainFingerprint(chain(['A', 9]))).not.toBe(a);
  });
});

// ─── The part, end to end ────────────────────────────────────────────────────

describe('neopixel-strip part — frames from a hardware peripheral (ESP32 RMT)', () => {
  it('keeps its own pixels of the frame and drops the rest', () => {
    setCircuit(chain(['A', 8]));
    const el = makeStrip(8);
    const sim = makeRmtSimulator();
    attach('A', el, sim);
    sim.emitFrame(6, frame(10));
    for (let i = 0; i < 8; i++) expect(el.getPixel(i)).toEqual(frame(10)[i]);
  });

  it('a cut piece on the DOUT of a strip of 8 shows pixel 8', () => {
    setCircuit(chain(['A', 8], ['B', 1]));
    const a = makeStrip(8);
    const b = makeStrip(1);
    const sim = makeRmtSimulator();
    attach('A', a, sim);
    attach('B', b, sim);
    expect(sim.sinkCount(6)).toBe(2);
    const f = frame(9);
    sim.emitFrame(6, f);
    expect(a.getPixel(7)).toEqual(f[7]);
    expect(b.getPixel(0)).toEqual(f[8]);
  });

  it('pieces of 3, 1 and 4 show 0-2, 3 and 4-7', () => {
    setCircuit(chain(['A', 3], ['B', 1], ['C', 4]));
    const [a, b, c] = [makeStrip(3), makeStrip(1), makeStrip(4)];
    const sim = makeRmtSimulator();
    attach('A', a, sim);
    attach('B', b, sim);
    attach('C', c, sim);
    const f = frame(8);
    sim.emitFrame(6, f);
    expect([0, 1, 2].map((i) => a.getPixel(i))).toEqual(f.slice(0, 3));
    expect(b.getPixel(0)).toEqual(f[3]);
    expect([0, 1, 2, 3].map((i) => c.getPixel(i))).toEqual(f.slice(4, 8));
  });

  it('a frame too short for a piece leaves it dark', () => {
    setCircuit(chain(['A', 8], ['B', 1]));
    const b = makeStrip(1);
    const sim = makeRmtSimulator();
    attach('B', b, sim);
    sim.emitFrame(6, frame(8));
    expect(b.getPixel(0)).toEqual(OFF);
  });

  it('a broken chain shows nothing and does not throw', () => {
    setCircuit(circuit([strip('A', 8), strip('B', 1)], [wire('A', 'DOUT', 'B', 'DIN')]));
    const b = makeStrip(1);
    const sim = makeRmtSimulator();
    expect(() => attach('B', b, sim)).not.toThrow();
    expect(sim.subscribeWs2812).not.toHaveBeenCalled();
    sim.emitFrame(6, frame(9));
    expect(b.getPixel(0)).toEqual(OFF);
  });

  it('follows the chain when the wiring upstream changes', () => {
    const base = chain(['A', 8], ['B', 1]);
    const head = base.wires.slice(0, 1);
    const link = base.wires.slice(1);
    // The cut piece is placed first, its DIN on the strip's DOUT; the strip
    // is not on the board yet.
    setCircuit(circuit(base.components as Comp[], link as Wire[]));
    const b = makeStrip(1);
    const sim = makeRmtSimulator();
    attach('B', b, sim);
    sim.emitFrame(6, frame(9));
    expect(b.getPixel(0)).toEqual(OFF);

    // Wire the strip to GPIO 6: the piece now lights pixel 8.
    setCircuit(circuit(base.components as Comp[], [...head, ...link] as Wire[]));
    sim.emitFrame(6, frame(9));
    expect(b.getPixel(0)).toEqual(frame(9)[8]);

    // The strip grows to 10: the piece is now pixel 10.
    setCircuit(circuit([strip('A', 10), strip('B', 1)], [...head, ...link] as Wire[]));
    sim.emitFrame(6, frame(11));
    expect(b.getPixel(0)).toEqual(frame(11)[10]);

    // Cut the link: the piece goes dark and stays dark.
    setCircuit(circuit([strip('A', 10), strip('B', 1)], head as Wire[]));
    expect(b.getPixel(0)).toEqual(OFF);
    sim.emitFrame(6, frame(11));
    expect(b.getPixel(0)).toEqual(OFF);
    expect(sim.sinkCount(6)).toBe(0);
  });

  it('a single neopixel, a ring and a matrix chain the same way', () => {
    const comps: Comp[] = [
      strip('S', 2),
      { id: 'px', metadataId: 'neopixel', x: 0, y: 0, properties: {} },
      { id: 'ring', metadataId: 'led-ring', x: 0, y: 0, properties: { pixels: 3 } },
      { id: 'mx', metadataId: 'neopixel-matrix', x: 0, y: 0, properties: { rows: 2, cols: 2 } },
    ];
    setCircuit(
      circuit(comps, [
        wire('uno', '6', 'S', 'DIN'),
        wire('S', 'DOUT', 'px', 'DIN'),
        wire('px', 'DOUT', 'ring', 'DIN'),
        wire('ring', 'DOUT', 'mx', 'DIN'),
      ]),
    );
    const sim = makeRmtSimulator();
    const px = { r: 0, g: 0, b: 0 } as Record<string, number>;
    const ring = { setPixel: vi.fn(), pixels: 3 };
    const mx = { setPixel: vi.fn(), cols: 2, rows: 2 };
    attach('S', makeStrip(2), sim);
    attach('px', px, sim, 'neopixel');
    attach('ring', ring, sim, 'led-ring');
    attach('mx', mx, sim, 'neopixel-matrix');
    const f = frame(10);
    sim.emitFrame(6, f);

    expect(px.r).toBeCloseTo(f[2].r / 255);
    expect(ring.setPixel.mock.calls).toEqual([
      [0, f[3]],
      [1, f[4]],
      [2, f[5]],
    ]);
    expect(mx.setPixel.mock.calls).toEqual([
      [0, 0, f[6]],
      [0, 1, f[7]],
      [1, 0, f[8]],
      [1, 1, f[9]],
    ]);
  });

  it('a single neopixel wired straight to the board keeps pixel 0, not the last', () => {
    const sim = makeRmtSimulator();
    const px = { r: 0, g: 0, b: 0 } as Record<string, number>;
    const logic = PartSimulationRegistry.get('neopixel')!;
    cleanups.push(
      logic.attachEvents!(px as never, sim as never, (n) => (n === 'DIN' ? 6 : null), 'p')!,
    );
    sim.emitFrame(6, [
      { r: 255, g: 0, b: 0 },
      { r: 0, g: 0, b: 255 },
    ]);
    expect(px.r).toBe(1);
    expect(px.b).toBe(0);
  });
});

describe('neopixel-strip part — a bit-banged line (AVR / RP2040 decoders)', () => {
  for (const [name, hz] of [
    ['16 MHz AVR', 16_000_000],
    ['125 MHz RP2040', 125_000_000],
  ] as const) {
    it(`decodes the chain on a ${name}`, () => {
      setCircuit(chain(['A', 3], ['B', 1], ['C', 4]));
      const [a, b, c] = [makeStrip(3), makeStrip(1), makeStrip(4)];
      const sim = makeBitBangSimulator(hz);
      attach('A', a, sim);
      attach('B', b, sim);
      attach('C', c, sim);
      const f = frame(8);
      sim.sendFrame(6, f);
      expect([0, 1, 2].map((i) => a.getPixel(i))).toEqual(f.slice(0, 3));
      expect(b.getPixel(0)).toEqual(f[3]);
      expect([0, 1, 2, 3].map((i) => c.getPixel(i))).toEqual(f.slice(4, 8));
    });
  }
});

describe('Esp32BridgeShim — every part on a pin gets the frame', () => {
  it('publishes to each sink, and an unsubscribe removes only its own', () => {
    const bridge = {
      boardId: 'esp',
      boardKind: 'esp32',
      sendSerialBytes: () => {},
    };
    const shim = new Esp32BridgeShim(bridge as never, {} as never);
    const a = vi.fn();
    const b = vi.fn();
    const offA = shim.subscribeWs2812(5, a);
    shim.subscribeWs2812(5, b);
    shim.publishWs2812(5, [OFF]);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    offA();
    shim.publishWs2812(5, [OFF]);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);

    // A rebuilt shim takes the sinks over, and the old unsubscribes still work.
    const c = vi.fn();
    const offC = shim.subscribeWs2812(5, c);
    const next = new Esp32BridgeShim(bridge as never, {} as never);
    next.adoptPartsFrom(shim);
    next.publishWs2812(5, [OFF]);
    expect(b).toHaveBeenCalledTimes(3);
    expect(c).toHaveBeenCalledTimes(1);
    offC();
    next.publishWs2812(5, [OFF]);
    expect(c).toHaveBeenCalledTimes(1);
  });
});

// ─── SPICE, ratings, library ─────────────────────────────────────────────────

describe('neopixel-strip — SPICE card', () => {
  const nets: Record<string, string> = {
    '5V': 'vcc_rail',
    GND: '0',
    '5V_OUT': 'n_v2',
    GND_OUT: 'n_g2',
  };
  const cardsFor = (
    pixels: unknown,
    lookup: (p: string) => string | null = (p) => nets[p] ?? null,
  ) =>
    componentToSpice({ id: 'S', metadataId: 'neopixel-strip', properties: { pixels } }, lookup, {
      vcc: 5,
    })?.cards ?? null;
  const ohms = (cards: string[], name: string) =>
    Number(
      cards
        .find((c) => c.startsWith(`${name} `))!
        .split(/\s+/)
        .pop(),
    );

  it('draws about 1 mA a pixel from 5 V, scaled by the pixel count', () => {
    expect(ohms(cardsFor(8)!, 'R_S_q')).toBeCloseTo(625, 6);
    expect(ohms(cardsFor(1)!, 'R_S_q')).toBeCloseTo(5000, 6);
    expect(ohms(cardsFor(144)!, 'R_S_q')).toBeCloseTo(5 / 0.144, 3);
  });

  it('joins the power pads of the two ends, so power daisy-chains', () => {
    const c = cardsFor(8)!;
    expect(c).toContain('R_S_vbus vcc_rail n_v2 0.16');
    expect(c).toContain('R_S_gbus 0 n_g2 0.16');
  });

  it('is fed from either end, and from nothing when no +5V pad is wired', () => {
    const outOnly = cardsFor(2, (p) => (p === '5V_OUT' ? 'n_v' : p === 'GND_OUT' ? '0' : null))!;
    expect(outOnly).toEqual(['R_S_q n_v 0 2500']);
    expect(cardsFor(8, (p) => (p === 'GND' ? '0' : null))).toBeNull();
    expect(stripPixelCount(undefined)).toBe(8);
  });

  it('sags a weak supply in proportion to its length, through a chained piece too', async () => {
    // A 5 V source behind 10 Ω (a weak supply), a strip of 144 and a cut
    // piece powered from its output pads.
    const head = componentToSpice(
      { id: 'A', metadataId: 'neopixel-strip', properties: { pixels: 144 } },
      (p) => ({ '5V': 'n_in', GND: '0', '5V_OUT': 'n_mid', GND_OUT: '0' })[p] ?? null,
      { vcc: 5 },
    )!.cards;
    const piece = componentToSpice(
      { id: 'B', metadataId: 'neopixel-strip', properties: { pixels: 1 } },
      (p) => ({ '5V': 'n_mid', GND: '0' })[p] ?? null,
      { vcc: 5 },
    )!.cards;
    const { dcValue } = await runNetlist(
      ['strip', 'V1 n_src 0 DC 5', 'R_src n_src n_in 10', ...head, ...piece, '.op', '.end'].join(
        '\n',
      ),
    );
    // 145 mA quiescent through 10 Ω: about 1.3 V lost.
    const vin = dcValue('v(n_in)');
    expect(vin).toBeLessThan(4);
    expect(vin).toBeGreaterThan(3.5);
    // The piece sees the strip's output pad, a trace drop below its input.
    const vmid = dcValue('v(n_mid)');
    expect(vmid).toBeLessThan(vin);
    expect(vin - vmid).toBeLessThan(0.01);
  });

  it('is rated like the single NeoPixel, on either +5V pad', () => {
    const r = COMPONENT_RATINGS['neopixel-strip'];
    expect(r.supplyPins.map((p) => p.name)).toEqual(['5V', '5V_OUT']);
    expect(
      r.supplyPins.every(
        (p) => p.absMaxVoltage === COMPONENT_RATINGS.neopixel.supplyPins[0].absMaxVoltage,
      ),
    ).toBe(true);
    expect(r.gndPins).toEqual(['GND', 'GND_OUT']);
  });
});

describe('neopixel-strip — in the library', () => {
  const entry = (metadata as { components: ComponentMetadata[] }).components.find(
    (c) => c.id === 'neopixel-strip',
  )!;

  it('is in the generated metadata with its properties and pins', () => {
    expect(entry).toBeDefined();
    expect(entry.tagName).toBe('velxio-neopixel-strip');
    expect(entry.name).toBe('NeoPixel Strip (WS2812B)');
    expect(entry.pinCount).toBe(6);
    expect(entry.defaultValues).toEqual({ pixels: 8, spacing: 30, pcb: 'white' });
    expect(entry.thumbnail).toMatch(/^<svg/);
  });

  it('sits with the LEDs in the picker', () => {
    expect(normalizeCategory(entry.category)).toBe('output');
    const neopixel = (metadata as { components: ComponentMetadata[] }).components.find(
      (c) => c.id === 'neopixel',
    )!;
    expect(subcategoryOf(entry)).toBe(subcategoryOf(neopixel));
  });

  it('is found by what people call it', () => {
    const words = `${componentSearchKeywords('neopixel-strip')} ${entry.tags.join(' ')}`;
    for (const w of [
      'neopixel strip',
      'ws2812b strip',
      'led strip',
      'addressable',
      'cut',
      'segment',
    ]) {
      expect(words).toContain(w);
    }
  });
});
