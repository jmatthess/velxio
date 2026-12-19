// @vitest-environment jsdom
/**
 * Adafruit MOSFET Driver, STEMMA JST PH (#5648): a low-side AO3406 switch.
 * The load goes between + (LOAD+, V+) and - (LOAD-, OUT); IN high pulls - to
 * GND. The JST PH and header pads are twins of each other.
 */
import { describe, it, expect } from 'vitest';
import '../components/velxio-components/MosfetDriverElement';
import '../simulation/parts/MosfetDriverParts';
import '../simulation/parts/PowerParts';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { isSpiceMapped } from '../simulation/spice/componentToSpice';
import { breadboardGroupKey, isWiringOnly } from '../utils/breadboardNets';
import { runNetlist } from './helpers/testSolver';
import type { BuildNetlistInput } from '../simulation/spice/types';

type Wire = BuildNetlistInput['wires'][number];
const w = (id: string, a: [string, string], b: [string, string]): Wire => ({
  id,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
});

describe('mosfet-driver — the element', () => {
  it('has the JST PH on the left, the header along the bottom, the terminal block on the right', () => {
    const el = document.createElement('velxio-mosfet-driver') as HTMLElement & {
      pinInfo: Array<{ name: string; x: number; y: number }>;
      on: boolean;
      sig: boolean;
    };
    document.body.appendChild(el);
    expect(el.pinInfo.map((p) => [p.name, p.x, p.y])).toEqual([
      ['JST-IN', 0, 22],
      ['JST-V+', 0, 34],
      ['JST-GND', 0, 46],
      ['IN', 40, 72],
      ['V+', 50, 72],
      ['GND', 60, 72],
      ['OUT', 70, 72],
      ['LOAD-', 104, 24],
      ['LOAD+', 104, 48],
    ]);
    expect(el.shadowRoot!.innerHTML).not.toContain('#6dff7a');
    el.on = true;
    el.sig = true;
    expect(el.shadowRoot!.innerHTML).toContain('#6dff7a');
    expect(el.shadowRoot!.innerHTML).toContain('#ff4a3a');
    el.remove();
  });

  it('joins each JST pad, header pad and terminal that share copper', () => {
    const key = (p: string) => breadboardGroupKey('mosfet-driver', p);
    expect(key('JST-IN')).toBe(key('IN'));
    expect(key('JST-V+')).toBe(key('V+'));
    expect(key('LOAD+')).toBe(key('V+'));
    expect(key('JST-GND')).toBe(key('GND'));
    expect(key('LOAD-')).toBe(key('OUT'));
    expect(new Set(['IN', 'V+', 'GND', 'OUT'].map(key)).size).toBe(4);
    expect(isWiringOnly('mosfet-driver')).toBe(false);
    expect(isSpiceMapped('mosfet-driver')).toBe(true);
  });
});

/**
 * 5 V bench supply, a 100 ohm load from + to -, the driver's IN on a 3.3 V
 * board pin. `via` picks which pads carry each connection.
 */
function bench(control: number, via: 'header' | 'jst'): BuildNetlistInput {
  const [inPin, vPin, gPin] = via === 'header' ? ['IN', 'V+', 'GND'] : ['JST-IN', 'JST-V+', 'JST-GND'];
  return {
    components: [
      {
        id: 'src',
        metadataId: 'signal-generator',
        properties: { waveform: 'dc', offset: 5, amplitude: 0, frequency: 1 },
      },
      { id: 'drv', metadataId: 'mosfet-driver', properties: {} },
      { id: 'rl', metadataId: 'resistor', properties: { value: '100' } },
    ],
    wires: [
      w('w1', ['src', 'SIG'], ['drv', vPin]),
      w('w2', ['src', 'GND'], ['mcu', 'GND']),
      w('w3', ['drv', gPin], ['mcu', 'GND']),
      w('w4', ['mcu', 'D3'], ['drv', inPin]),
      w('w5', ['drv', 'LOAD+'], ['rl', '1']),
      w('w6', ['rl', '2'], ['drv', 'LOAD-']),
    ],
    boards: [
      { id: 'mcu', boardKind: 'xiao-esp32c6', vcc: 3.3, pins: { D3: { type: 'digital', v: control } }, groundPinNames: ['GND'] },
    ],
    analysis: { kind: 'op' },
  };
}

async function solve(input: BuildNetlistInput) {
  const { netlist, pinNetMap } = buildNetlist(input);
  const r = await runNetlist(netlist);
  const v = (key: string) => {
    const net = pinNetMap.get(key)!;
    return net === '0' ? 0 : r.dcValue(`v(${net})`);
  };
  const i = (name: string) => Math.abs(r.dcValue(`i(${name})`));
  return { v, i, netlist };
}

describe('mosfet-driver — ngspice', () => {
  it.each(['header', 'jst'] as const)(
    'IN high: the load sees nearly the full 5 V (via the %s pads); IN low: none',
    { timeout: 30_000 },
    async (via) => {
      const on = await solve(bench(3.3, via));
      // 50 mA through ~0.1 ohm: a few mV across the switch.
      expect(on.v('rl:1') - on.v('rl:2')).toBeGreaterThan(4.9);
      expect(on.v('drv:LOAD-')).toBeLessThan(0.05);
      const off = await solve(bench(0, via));
      expect(Math.abs(off.v('rl:1') - off.v('rl:2'))).toBeLessThan(0.01);
    },
  );

  it('lights ON from V+ and Sig only while IN is high', { timeout: 30_000 }, async () => {
    const on = await solve(bench(3.3, 'header'));
    expect(on.i('v_drv_on_sense')).toBeGreaterThan(2e-4);
    expect(on.i('v_drv_sig_sense')).toBeGreaterThan(2e-4);
    const off = await solve(bench(0, 'header'));
    expect(off.i('v_drv_on_sense')).toBeGreaterThan(2e-4);
    expect(off.i('v_drv_sig_sense')).toBeLessThan(1e-6);
  });

  it('switches a load whose own pin is named GND (a strip on LOAD-)', { timeout: 30_000 }, async () => {
    const input = bench(0, 'header');
    input.components[2] = { id: 'strip', metadataId: 'neopixel-strip', properties: { pixels: 5 } };
    input.wires = input.wires.filter((x) => x.id !== 'w5' && x.id !== 'w6');
    input.wires.push(w('w5', ['src', 'SIG'], ['strip', '5V']), w('w6', ['strip', 'GND'], ['drv', 'LOAD-']));
    const off = await solve(input);
    expect(off.v('strip:5V') - off.v('strip:GND')).toBeLessThan(0.5);
    input.boards[0].pins.D3 = { type: 'digital', v: 3.3 };
    const on = await solve(input);
    expect(on.v('strip:5V') - on.v('strip:GND')).toBeGreaterThan(4.9);
  });

  it('clamps the - terminal to about a diode drop above V+ (the flyback)', () => {
    const { netlist } = buildNetlist(bench(3.3, 'header'));
    expect(netlist).toMatch(/^D_drv_fly \S+ \S+ D1N4007$/m);
    expect(netlist).toMatch(/^M_drv \S+ \S+ 0 MAO3406$/m);
  });
});
