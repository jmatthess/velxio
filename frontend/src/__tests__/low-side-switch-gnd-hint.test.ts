// @vitest-environment jsdom
/**
 * A part's GND pin pins its net to ground only when nothing switches that
 * net: a load switched low-side (its GND on an N-MOSFET's drain or an NPN's
 * collector, the source / emitter on ground) must lose power when the gate
 * or base goes low. The hint used to short the switch out.
 */
import { describe, it, expect } from 'vitest';
import { buildNetlist, isSwitchedTerminal } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from './helpers/testSolver';
import type { BuildNetlistInput } from '../simulation/spice/types';

type Wire = BuildNetlistInput['wires'][number];
const w = (id: string, a: [string, string], b: [string, string]): Wire => ({
  id,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
});

/** A 5 V supply into a 5-pixel strip whose GND goes through `sw` to the board. */
function lowSide(sw: 'mosfet-2n7000' | 'bjt-2n2222', gate: number): BuildNetlistInput {
  const [d, g, s] = sw.startsWith('mosfet') ? ['D', 'G', 'S'] : ['C', 'B', 'E'];
  return {
    components: [
      {
        id: 'src',
        metadataId: 'signal-generator',
        properties: { waveform: 'dc', offset: 5, amplitude: 0, frequency: 1 },
      },
      { id: 'strip', metadataId: 'neopixel-strip', properties: { pixels: 5 } },
      { id: 'q1', metadataId: sw, properties: {} },
      { id: 'rg', metadataId: 'resistor', properties: { value: sw.startsWith('bjt') ? '1k' : '100' } },
      { id: 'rpd', metadataId: 'resistor', properties: { value: '10k' } },
    ],
    wires: [
      w('w1', ['src', 'SIG'], ['strip', '5V']),
      w('w2', ['src', 'GND'], ['mcu', 'GND']),
      w('w3', ['strip', 'GND'], ['q1', d]),
      w('w4', ['q1', s], ['mcu', 'GND']),
      w('w5', ['mcu', 'D3'], ['rg', '1']),
      w('w6', ['rg', '2'], ['q1', g]),
      w('w7', ['q1', g], ['rpd', '1']),
      w('w8', ['rpd', '2'], ['mcu', 'GND']),
    ],
    boards: [
      {
        id: 'mcu',
        boardKind: 'xiao-esp32c6',
        vcc: 3.3,
        pins: { D3: { type: 'digital', v: gate } },
        groundPinNames: ['GND'],
      },
    ],
    analysis: { kind: 'op' },
  };
}

async function stripVolts(input: BuildNetlistInput): Promise<number> {
  const { netlist, pinNetMap } = buildNetlist(input);
  const r = await runNetlist(netlist);
  const v = (key: string) => {
    const net = pinNetMap.get(key)!;
    return net === '0' ? 0 : r.dcValue(`v(${net})`);
  };
  return v('strip:5V') - v('strip:GND');
}

describe('low-side switch vs the GND pin-name hint', () => {
  it('names drains and collectors as switched terminals', () => {
    expect(isSwitchedTerminal('mosfet-2n7000', 'D')).toBe(true);
    expect(isSwitchedTerminal('mosfet-2n7000', 'S')).toBe(false);
    expect(isSwitchedTerminal('bjt-2n2222', 'C')).toBe(true);
    expect(isSwitchedTerminal('bjt-2n2222', 'E')).toBe(false);
    expect(isSwitchedTerminal('resistor', 'D')).toBe(false);
  });

  it('keeps a switched GND pin off ground', () => {
    const { pinNetMap } = buildNetlist(lowSide('mosfet-2n7000', 0));
    expect(pinNetMap.get('strip:GND')).not.toBe('0');
    expect(pinNetMap.get('q1:S')).toBe('0');
  });

  it.each(['mosfet-2n7000', 'bjt-2n2222'] as const)(
    '%s: the strip is powered with the control high and dark with it low',
    { timeout: 30_000 },
    async (sw) => {
      expect(await stripVolts(lowSide(sw, 3.3))).toBeGreaterThan(4.5);
      expect(await stripVolts(lowSide(sw, 0))).toBeLessThan(0.5);
    },
  );

  it('a GND pin on a plain net is still ground', () => {
    const input = lowSide('mosfet-2n7000', 3.3);
    input.wires.push(w('w9', ['strip', 'GND'], ['mcu', 'GND']));
    const { pinNetMap } = buildNetlist(input);
    expect(pinNetMap.get('strip:GND')).toBe('0');
  });
});
