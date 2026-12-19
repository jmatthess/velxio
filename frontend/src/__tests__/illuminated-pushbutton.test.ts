// @vitest-environment jsdom
/**
 * Illuminated momentary pushbuttons (Adafruit #1477 16 mm, #3105 mini
 * power-symbol): a normally-open switch (SW1-SW2) plus a separate LED
 * (LED+ -> LED-) with no built-in resistor.
 *
 * Covers the whole path a user touches: the element's pins and press events,
 * the catalog entry, the SPICE cards, the solved circuit (a press pulls a
 * pulled-up input to ground, the LED carries current through its resistor),
 * and the part logic (press -> `pressed` property, SPICE current -> glow).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import metadata from '../../public/components-metadata.json';
import '../components/velxio-components/IlluminatedPushbuttonElements';
import { illuminatedButtonPinInfo } from '../components/velxio-components/IlluminatedPushbuttonElements';
import { componentToSpice, isSpiceMapped } from '../simulation/spice/componentToSpice';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { PROPERTY_CHANGE_EVENT } from '../simulation/parts/partUtils';
import '../simulation/parts/BasicParts';
import { useElectricalStore } from '../store/useElectricalStore';
import { isKeyBindable } from '../utils/keyButtonBindings';
import { tagOwnsPointer } from '../utils/partOwnsPointer';
import { componentSearchKeywords } from '../data/componentSearchKeywords';
import { runNetlist } from './helpers/testSolver';
import type { Wire } from '../types/wire';

const PARTS = [
  { id: 'illuminated-pushbutton-16mm', tag: 'velxio-illuminated-pushbutton-16mm', w: 76.8, h: 100 },
  {
    id: 'illuminated-pushbutton-mini-power',
    tag: 'velxio-illuminated-pushbutton-mini-power',
    w: 38.4,
    h: 58,
  },
] as const;

const PIN_NAMES = ['SW1', 'SW2', 'LED+', 'LED-'];

interface MetaEntry {
  id: string;
  tagName: string;
  category: string;
  pinCount: number;
  properties: { name: string; control?: string; options?: string[]; defaultValue?: unknown }[];
  defaultValues: Record<string, unknown>;
}

type ButtonEl = HTMLElement & {
  pinInfo: { name: string; x: number; y: number }[];
  pressed: boolean;
  value: boolean;
  brightness: number;
  color: string;
};

describe.each(PARTS)('$id — element', ({ tag, w, h }) => {
  const mount = () => {
    const el = document.createElement(tag) as ButtonEl;
    document.body.appendChild(el);
    return el;
  };

  it('is a registered custom element with the four pins in order', () => {
    expect(customElements.get(tag)).toBeDefined();
    const el = mount();
    expect(el.pinInfo.map((p) => p.name)).toEqual(PIN_NAMES);
  });

  it('puts every pin tip on the bottom edge, on the 0.1" pitch, inside the drawing', () => {
    const el = mount();
    const svg = el.shadowRoot!.querySelector('svg')!;
    expect(Number(svg.getAttribute('width'))).toBeCloseTo(w, 5);
    expect(Number(svg.getAttribute('height'))).toBe(h);
    for (const p of el.pinInfo) {
      expect(p.y).toBe(h);
      expect(p.x).toBeGreaterThan(0);
      expect(p.x).toBeLessThan(w);
    }
    const xs = el.pinInfo.map((p) => p.x);
    for (let i = 1; i < xs.length; i++) {
      // 9.6 px = 0.1" (breadboard pitch); the 16 mm lugs sit two pitches apart.
      const gap = xs[i]! - xs[i - 1]!;
      expect(gap / 9.6).toBeCloseTo(Math.round(gap / 9.6), 5);
    }
  });

  it('dispatches button-press / button-release on mouse down / up', () => {
    const el = mount();
    const events: string[] = [];
    el.addEventListener('button-press', () => events.push('press'));
    el.addEventListener('button-release', () => events.push('release'));
    const btn = el.shadowRoot!.querySelector('button')!;
    btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(el.pressed).toBe(true);
    btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    expect(el.pressed).toBe(false);
    expect(events).toEqual(['press', 'release']);
  });

  it('Ctrl-click latches it held until the next click', () => {
    const el = mount();
    const events: string[] = [];
    el.addEventListener('button-press', () => events.push('press'));
    el.addEventListener('button-release', () => events.push('release'));
    const btn = el.shadowRoot!.querySelector('button')!;
    btn.dispatchEvent(new MouseEvent('mousedown'));
    btn.dispatchEvent(new MouseEvent('mouseup', { ctrlKey: true }));
    btn.dispatchEvent(new MouseEvent('mouseleave'));
    expect(el.pressed).toBe(true);
    btn.dispatchEvent(new MouseEvent('mousedown'));
    expect(el.pressed).toBe(false);
    expect(events).toEqual(['press', 'release']);
  });

  it('defaults to blue and draws the chosen colour, brighter when lit', () => {
    const el = mount();
    expect(el.color).toBe('blue');
    el.color = 'red';
    const dark = el.shadowRoot!.innerHTML;
    expect(dark).toContain('#6b1d1a'); // red, unlit
    el.value = true;
    el.brightness = 1;
    expect(el.shadowRoot!.innerHTML).toContain('#ff3b30'); // red, lit
    expect(el.shadowRoot!.innerHTML).not.toBe(dark);
  });

  it('lets the canvas pass presses through to it', () => {
    expect(tagOwnsPointer(tag)).toBe(true);
  });
});

describe.each(PARTS)('$id — catalog', ({ id, tag }) => {
  const entry = (metadata as { components: MetaEntry[] }).components.find((c) => c.id === id);

  it('is in components-metadata.json under input with 4 pins', () => {
    expect(entry, `${id} missing from components-metadata.json`).toBeDefined();
    expect(entry!.tagName).toBe(tag);
    expect(entry!.category).toBe('input');
    expect(entry!.pinCount).toBe(4);
  });

  it('offers a colour select like the LED, defaulting to blue', () => {
    const color = entry!.properties.find((p) => p.name === 'color')!;
    expect(color.control).toBe('select');
    expect(color.options).toEqual(['blue', 'white', 'red', 'green', 'yellow']);
    expect(entry!.defaultValues.color).toBe('blue');
  });

  it('matches the element pin table', () => {
    const variant = id.endsWith('16mm') ? '16mm' : 'mini-power';
    expect(illuminatedButtonPinInfo(variant).map((p) => p.name)).toEqual(PIN_NAMES);
  });

  it('is searchable, key-bindable and SPICE-mapped', () => {
    expect(componentSearchKeywords(id)).toContain('illuminated');
    expect(isKeyBindable(id)).toBe(true);
    expect(isSpiceMapped(id)).toBe(true);
  });
});

describe.each(PARTS)('$id — SPICE cards', ({ id }) => {
  const lookup = (wired: Record<string, string>) => (pin: string) => wired[pin] ?? null;
  const emit = (wired: Record<string, string>, props: Record<string, unknown> = {}) =>
    componentToSpice({ id: 'b1', metadataId: id, properties: props }, lookup(wired), { vcc: 5 });

  it('emits an open switch, then a closed one while pressed', () => {
    expect(emit({ SW1: 'gpio', SW2: '0' })!.cards).toEqual(['R_b1_sw gpio 0 1000000000']);
    expect(emit({ SW1: 'gpio', SW2: '0' }, { pressed: true })!.cards).toEqual([
      'R_b1_sw gpio 0 0.01',
    ]);
  });

  it('emits the LED with a sense source and no internal resistor, blue by default', () => {
    const e = emit({ 'LED+': 'a', 'LED-': '0' })!;
    expect(e.cards).toEqual(['V_b1_sense a b1_sense_mid DC 0', 'D_b1 b1_sense_mid 0 LED_BLUE']);
    expect([...e.modelsUsed][0]).toMatch(/^\.model LED_BLUE D\(/);
  });

  it('uses the diode curve of the chosen colour', () => {
    const e = emit({ 'LED+': 'a', 'LED-': '0' }, { color: 'red' })!;
    expect(e.cards[1]).toBe('D_b1 b1_sense_mid 0 LED_RED');
  });

  it('emits both halves together, and nothing when unwired', () => {
    expect(emit({ SW1: 'g', SW2: '0', 'LED+': 'a', 'LED-': '0' })!.cards).toHaveLength(3);
    expect(emit({})).toBeNull();
  });
});

const wire = (id: string, a: [string, string], b: [string, string]) =>
  ({ id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] } }) as Wire;

async function solve(id: string, pressed: boolean) {
  // 9 V -> 10k pull-up -> SW1 ; SW2 -> GND.   9 V -> 1k -> LED+ ; LED- -> GND.
  const wires: Wire[] = [
    wire('w1', ['bat', '+'], ['rpu', '1']),
    wire('w2', ['rpu', '2'], ['btn', 'SW1']),
    wire('w3', ['btn', 'SW2'], ['bat', '−']),
    wire('w4', ['bat', '+'], ['rled', '1']),
    wire('w5', ['rled', '2'], ['btn', 'LED+']),
    wire('w6', ['btn', 'LED-'], ['bat', '−']),
  ];
  const { netlist, pinNetMap } = buildNetlist({
    components: [
      { id: 'bat', metadataId: 'battery-9v', properties: {} },
      { id: 'rpu', metadataId: 'resistor-10k', properties: { value: '10000' } },
      { id: 'rled', metadataId: 'resistor-1k', properties: { value: '1000' } },
      { id: 'btn', metadataId: id, properties: { pressed, color: 'blue' } },
    ],
    wires,
    boards: [],
    analysis: { kind: 'op' },
  });
  const result = await runNetlist(netlist);
  const gpioNet = pinNetMap.get('btn:SW1')!;
  const gndNet = pinNetMap.get('btn:SW2')!;
  const v = (net: string) => (net === '0' ? 0 : result.dcValue(`v(${net})`));
  return {
    vInput: v(gpioNet) - v(gndNet),
    ledCurrent: Math.abs(result.dcValue('i(v_btn_sense)')),
  };
}

describe.each(PARTS)('$id — solved circuit', ({ id }) => {
  it('reads HIGH through the pull-up when released, LOW while pressed', { timeout: 30_000 }, async () => {
    const released = await solve(id, false);
    const pressed = await solve(id, true);
    expect(released.vInput).toBeGreaterThan(8.9);
    expect(pressed.vInput).toBeLessThan(0.01);
  });

  it('lights the LED through its series resistor whether or not it is pressed', { timeout: 30_000 }, async () => {
    // Blue LED, ~3.1 V forward: (9 - 3.1) / 1k ≈ 5.9 mA. The switch is separate.
    for (const pressed of [false, true]) {
      const { ledCurrent } = await solve(id, pressed);
      expect(ledCurrent).toBeGreaterThan(5e-3);
      expect(ledCurrent).toBeLessThan(7e-3);
    }
  });
});

describe.each(PARTS)('$id — part logic', ({ id }) => {
  afterEach(() => {
    useElectricalStore.setState({ branchCurrents: {}, timeWaveforms: undefined });
  });

  function attach(spiceDrivenInputs: boolean) {
    const listeners: Record<string, () => void> = {};
    const el = {
      addEventListener: vi.fn((t: string, h: () => void) => (listeners[t] = h)),
      removeEventListener: vi.fn(),
      pressed: false,
      value: false,
      brightness: 0,
    };
    const sim = {
      spiceDrivenInputs,
      pinManager: { onPinChange: vi.fn().mockReturnValue(() => {}) },
      setPinState: vi.fn(),
    };
    const pins: Record<string, number> = { SW1: 7, SW2: -1, 'LED+': 9, 'LED-': -1 };
    const cleanup = PartSimulationRegistry.get(id)!.attachEvents!(
      el as unknown as HTMLElement,
      sim as any,
      (name) => (name in pins ? pins[name]! : null),
      'btn',
    );
    return { el, sim, listeners, cleanup };
  }

  it('a press sets `pressed` (re-solving the circuit) and a release clears it', () => {
    const { el, sim, listeners } = attach(true);
    const changes: unknown[] = [];
    const onChange = (e: Event) => changes.push((e as CustomEvent).detail);
    window.addEventListener(PROPERTY_CHANGE_EVENT, onChange);
    listeners['button-press']!();
    expect(el.pressed).toBe(true);
    listeners['button-release']!();
    expect(el.pressed).toBe(false);
    window.removeEventListener(PROPERTY_CHANGE_EVENT, onChange);
    expect(changes).toEqual([
      { componentId: 'btn', propName: 'pressed', value: true },
      { componentId: 'btn', propName: 'pressed', value: false },
    ]);
    // SPICE-driven boards read the level from the wiring, never a direct seed.
    expect(sim.setPinState).not.toHaveBeenCalled();
  });

  it('on a board without SPICE-driven inputs, pulls the wired GPIO low while held', () => {
    const { sim, listeners } = attach(false);
    expect(sim.setPinState).toHaveBeenLastCalledWith(7, true); // idle pull-up seed
    listeners['button-press']!();
    expect(sim.setPinState).toHaveBeenLastCalledWith(7, false);
    listeners['button-release']!();
    expect(sim.setPinState).toHaveBeenLastCalledWith(7, true);
  });

  it('glows from the LED+ -> LED- SPICE current and goes dark without it', () => {
    const { el } = attach(true);
    useElectricalStore.setState({ branchCurrents: { v_btn_sense: 0.005 } });
    expect(el.value).toBe(true);
    expect(el.brightness).toBeGreaterThan(0.2);
    useElectricalStore.setState({ branchCurrents: { v_btn_sense: 0 } });
    expect(el.value).toBe(false);
  });

  it('detaches its listeners on cleanup', () => {
    const { el, cleanup } = attach(true);
    cleanup();
    const removed = el.removeEventListener.mock.calls.map((c) => c[0]);
    expect(removed).toEqual(expect.arrayContaining(['button-press', 'button-release']));
  });
});
