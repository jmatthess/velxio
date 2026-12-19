// @vitest-environment jsdom
/**
 * The adjustable DC-DC boost module (MT3608-style "2 A adjustable boost
 * board"): VIN+ / VIN- on the left, VOUT+ / VOUT- on the right, VIN- and
 * VOUT- one node. Its SPICE model holds VOUT+ at the trim-pot setting while
 * the input is at least about 2 V and draws P_out / (efficiency · V_in) from
 * the input, so a battery behind it sees the load scaled by Vout / Vin.
 */
import { describe, it, expect } from 'vitest';
import '../components/velxio-components/PowerElements';
import '../simulation/parts/PowerParts';
import '../simulation/parts/BatteryParts';
import { componentToSpice, isSpiceMapped } from '../simulation/spice/componentToSpice';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { breadboardGroupKey, hasInternalNets, isWiringOnly } from '../utils/breadboardNets';
import { isActiveComponent } from '../simulation/parts/ActiveParts';
import { lipoVoltsOf, LIPO_ESR_OHMS } from '../simulation/lipoOcv';
import { boostEfficiency, boostVout } from '../simulation/boostConverter';
import { runNetlist } from './helpers/testSolver';
import type { BuildNetlistInput } from '../simulation/spice/types';

type Wire = BuildNetlistInput['wires'][number];
const w = (id: string, a: [string, string], b: [string, string]): Wire => ({
  id,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
});

describe('boost-converter — the element', () => {
  it('has the four pads on the board edges, inputs left and outputs right', () => {
    const el = document.createElement('velxio-boost-converter') as HTMLElement & {
      pinInfo: Array<{ name: string; x: number; y: number }>;
      vout: unknown;
    };
    document.body.appendChild(el);
    expect(el.pinInfo.map((p) => [p.name, p.x, p.y])).toEqual([
      ['VIN+', 0, 18],
      ['VIN-', 0, 42],
      ['VOUT+', 132, 18],
      ['VOUT-', 132, 42],
    ]);
    el.vout = '12';
    expect(el.vout).toBe(12);
    expect(el.shadowRoot!.innerHTML).toContain('12.0 V');
    el.vout = 40;
    expect(el.vout).toBe(28);
    el.remove();
  });

  it('reads the dialog values as the module allows them', () => {
    expect(boostVout(undefined)).toBe(5);
    expect(boostVout('9V')).toBe(9);
    expect(boostVout(2)).toBe(5);
    expect(boostVout(30)).toBe(28);
    expect(boostEfficiency(undefined)).toBe(0.9);
    expect(boostEfficiency(85)).toBe(0.85);
    expect(boostEfficiency('0.8')).toBe(0.8);
    expect(boostEfficiency(0)).toBe(0.9);
  });

  it('joins VIN- and VOUT- as one node and is a real (checked) part', () => {
    expect(hasInternalNets('boost-converter')).toBe(true);
    expect(isWiringOnly('boost-converter')).toBe(false);
    const key = (p: string) => breadboardGroupKey('boost-converter', p);
    expect(['VIN-', 'VOUT-'].map(key)).toEqual(['gnd', 'gnd']);
    expect(['VIN+', 'VOUT+'].map(key)).toEqual([null, null]);
    expect(isSpiceMapped('boost-converter')).toBe(true);
    expect(isActiveComponent('boost-converter')).toBe(true);
  });
});

describe('boost-converter — SPICE cards', () => {
  const lookup = (p: string) =>
    p === 'VIN+' ? 'n_in' : p === 'VOUT+' ? 'n_out' : p === 'VIN-' || p === 'VOUT-' ? '0' : null;

  it('holds VOUT+ at the setting above 2 V in and mirrors the output power into VIN+', () => {
    const e = componentToSpice(
      { id: 'b1', metadataId: 'boost-converter', properties: { vout: 12, efficiency: 0.9 } },
      lookup,
      { vcc: 5 },
    )!;
    expect(e.cards).toEqual([
      'R_b1_q n_in 0 100k',
      'B_b1 b1_reg 0 V = min(1, max(0, ((V(n_in)-V(0))-1.8)/0.2))*max(12, (V(n_in)-V(0))-0.4)',
      'R_b1_out b1_reg b1_a 20m',
      'V_b1_iout b1_a n_out DC 0',
      'B_b1_iin n_in 0 I = max((V(n_out)-V(0)), 0)*max(i(V_b1_iout), 0)/(0.9*max((V(n_in)-V(0)), 1))',
    ]);
    expect(e.supplies).toEqual(['n_out']);
  });

  it('names the ground from whichever of VIN- / VOUT- is wired', () => {
    const e = componentToSpice(
      { id: 'b1', metadataId: 'boost-converter', properties: {} },
      (p) => (p === 'VIN+' ? 'n_in' : p === 'VOUT+' ? 'n_out' : p === 'VOUT-' ? 'n_g' : null),
      { vcc: 5 },
    )!;
    expect(e.cards[0]).toBe('R_b1_q n_in n_g 100k');
    expect(e.cards[1]).toMatch(/^B_b1 b1_reg n_g V = /);
  });

  it('emits nothing without an input, and only the quiescent load without an output', () => {
    expect(
      componentToSpice(
        { id: 'b1', metadataId: 'boost-converter', properties: {} },
        (p) => (p === 'VOUT+' ? 'n_out' : null),
        { vcc: 5 },
      ),
    ).toBeNull();
    const e = componentToSpice(
      { id: 'b1', metadataId: 'boost-converter', properties: {} },
      (p) => (p === 'VIN+' ? 'n_in' : null),
      { vcc: 5 },
    )!;
    expect(e.cards).toEqual(['R_b1_q n_in 0 100k']);
  });
});

/** A DC source of `vin` volts into the boost (set to `vout`), `load` ohms on its output. */
function bench(vin: number, vout: number, load: string, eff = 0.9): BuildNetlistInput {
  return {
    components: [
      {
        id: 'src',
        metadataId: 'signal-generator',
        properties: { waveform: 'dc', offset: vin, amplitude: 0, frequency: 1 },
      },
      { id: 'u1', metadataId: 'boost-converter', properties: { vout, efficiency: eff } },
      { id: 'rl', metadataId: 'resistor', properties: { value: load } },
    ],
    wires: [
      w('w1', ['src', 'SIG'], ['u1', 'VIN+']),
      w('w2', ['src', 'GND'], ['u1', 'VIN-']),
      w('w3', ['u1', 'VOUT+'], ['rl', '1']),
      w('w4', ['rl', '2'], ['u1', 'VOUT-']),
    ],
    boards: [],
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
  return { r, v, netlist };
}

describe('boost-converter — ngspice', () => {
  it('3.7 V in, 12 V set, 120 ohm: 12 V out, and the input carries P_out / (0.9 · V_in)', { timeout: 30_000 }, async () => {
    const { r, v } = await solve(bench(3.7, 12, '120'));
    const out = v('u1:VOUT+') - v('u1:VOUT-');
    expect(out).toBeCloseTo(12, 1);
    // The signal generator's branch current is what the module draws.
    const iIn = Math.abs(r.dcValue('i(v_src)'));
    const pOut = (out * out) / 120;
    const vIn = v('u1:VIN+') - v('u1:VIN-');
    expect(iIn).toBeCloseTo(pOut / (0.9 * vIn) + vIn / 100e3, 3);
  });

  it.each([0, 1.5])('%s V in: the controller is off, 0 V out, nothing drawn', async (vin) => {
    const { r, v } = await solve(bench(vin, 12, '120'));
    expect(v('u1:VOUT+') - v('u1:VOUT-')).toBeCloseTo(0, 6);
    expect(Math.abs(r.dcValue('i(v_src)'))).toBeLessThan(2e-5);
  });

  it('input above the setting passes through, one rectifier drop down', async () => {
    const { v } = await solve(bench(9, 5, '1k'));
    expect(v('u1:VOUT+') - v('u1:VOUT-')).toBeCloseTo(8.6, 1);
  });

  it(
    'on a LiPo the cell sags by its ESR under the scaled-up input current',
    { timeout: 30_000 },
    async () => {
      const input: BuildNetlistInput = {
        components: [
          { id: 'lipo', metadataId: 'lipo-battery', properties: { charge: 80 } },
          { id: 'u1', metadataId: 'boost-converter', properties: { vout: 5, efficiency: 0.9 } },
          { id: 'rl', metadataId: 'resistor', properties: { value: '10' } },
        ],
        wires: [
          w('w1', ['lipo', '+'], ['u1', 'VIN+']),
          w('w2', ['lipo', '−'], ['u1', 'VIN-']),
          w('w3', ['u1', 'VOUT+'], ['rl', '1']),
          w('w4', ['rl', '2'], ['u1', 'VOUT-']),
        ],
        boards: [],
        analysis: { kind: 'op' },
      };
      const { v } = await solve(input);
      const out = v('u1:VOUT+') - v('u1:VOUT-');
      expect(out).toBeCloseTo(5, 1);
      const vCell = v('lipo:+') - v('lipo:−');
      const ocv = lipoVoltsOf(80);
      // 2.5 W out at 90 % from ~4 V: about 0.69 A through 0.15 ohm.
      const iIn = (ocv - vCell) / LIPO_ESR_OHMS;
      expect(iIn).toBeCloseTo((out * out) / 10 / (0.9 * vCell) + vCell / 100e3, 2);
      expect(ocv - vCell).toBeGreaterThan(0.09);
    },
  );

  it(
    'verifier: a boost on a LiPo driving a load reports no source conflict',
    { timeout: 30_000 },
    async () => {
      const input: BuildNetlistInput = {
        components: [
          { id: 'lipo', metadataId: 'lipo-battery', properties: { charge: 80 } },
          { id: 'u1', metadataId: 'boost-converter', properties: { vout: 12 } },
          { id: 'rl', metadataId: 'resistor', properties: { value: '1k' } },
        ],
        wires: [
          w('w1', ['lipo', '+'], ['u1', 'VIN+']),
          w('w2', ['lipo', '−'], ['u1', 'VIN-']),
          w('w3', ['u1', 'VOUT+'], ['rl', '1']),
          w('w4', ['rl', '2'], ['u1', 'VOUT-']),
        ],
        boards: [],
        analysis: { kind: 'op' },
      };
      const { errors, warnings } = await verifyCircuit(input);
      const mine = [...errors, ...warnings].filter((x) => x.componentId === 'u1');
      expect(mine).toEqual([]);
      expect(errors.filter((e) => /conflict/i.test(`${e.code} ${e.message}`))).toEqual([]);
    },
  );
});
