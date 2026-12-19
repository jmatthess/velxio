// @vitest-environment jsdom
/**
 * The MAX17048 breakout's two JST-PH battery connectors (Adafruit #5580).
 * They are equivalent and wired straight through: the battery plugs into one
 * and the load or charger into the other, and both are the same copper as
 * the JP2 battery pads (BAT / BAT_GND) and the header GND. The part
 * registers those pins as internal nets (BatteryParts.ts) without being
 * "wiring only", so the gauge still gets every circuit check.
 */
import { describe, it, expect, afterEach } from 'vitest';
import '../simulation/parts/BatteryParts';
import { max17048SolvedMv } from '../simulation/parts/BatteryParts';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { breadboardGroupKey, hasInternalNets, isWiringOnly } from '../utils/breadboardNets';
import { useElectricalStore } from '../store/useElectricalStore';
import { lipoVoltsOf } from '../simulation/lipoOcv';
import { runNetlist } from './helpers/testSolver';
import type { BuildNetlistInput } from '../simulation/spice/types';
import { createStoreNetResolver } from '../simulation/buses/storeResolver';
import type { TraceState } from '../simulation/PinTrace';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { busRegistry } from '../simulation/buses';
import type { BoardPinHost } from '../simulation/customChips/busNets';
import { dispatchSensorUpdate } from '../simulation/SensorUpdateRegistry';

function w(
  id: string,
  from: [string, string],
  to: [string, string],
): BuildNetlistInput['wires'][number] {
  return {
    id,
    start: { componentId: from[0], pinName: from[1] },
    end: { componentId: to[0], pinName: to[1] },
  };
}

/** LiPo into JST1, a 1 k load (the board's battery pads) on JST2. */
function chained(): BuildNetlistInput {
  return {
    components: [
      { id: 'lipo', metadataId: 'lipo-battery', properties: { charge: 80 } },
      { id: 'gauge', metadataId: 'max17048', properties: {} },
      { id: 'load', metadataId: 'resistor', properties: { value: '1k' } },
    ],
    wires: [
      w('w1', ['lipo', '+'], ['gauge', 'JST1+']),
      w('w2', ['lipo', '−'], ['gauge', 'JST1-']),
      w('w3', ['gauge', 'JST2+'], ['load', '1']),
      w('w4', ['gauge', 'JST2-'], ['load', '2']),
    ],
    boards: [],
    analysis: { kind: 'op' },
  };
}

describe('max17048 — the pass-through battery connectors', () => {
  it('joins BAT with both JST +, GND with BAT_GND, both JST − and QT GND, and each QT socket to the header', () => {
    expect(hasInternalNets('max17048')).toBe(true);
    expect(isWiringOnly('max17048')).toBe(false);
    const key = (p: string) => breadboardGroupKey('max17048', p);
    expect(['BAT', 'JST1+', 'JST2+'].map(key)).toEqual(['bat', 'bat', 'bat']);
    expect(['GND', 'BAT_GND', 'JST1-', 'JST2-', 'QT1-GND', 'QT2-GND'].map(key)).toEqual(Array(6).fill('gnd'));
    for (const s of ['VIN', 'SDA', 'SCL'])
      expect([s, `QT1-${s}`, `QT2-${s}`].map(key)).toEqual(Array(3).fill(s.toLowerCase()));
    // The chip's own pins stay its own.
    expect(['INT', 'QStart'].map(key)).toEqual([null, null]);
  });

  it('puts the cell and the load on one node through the gauge', () => {
    const { pinNetMap, netlist } = buildNetlist(chained());
    const bat = pinNetMap.get('lipo:+');
    expect(bat).toBeDefined();
    expect(pinNetMap.get('gauge:JST1+')).toBe(bat);
    expect(pinNetMap.get('gauge:JST2+')).toBe(bat);
    expect(pinNetMap.get('load:1')).toBe(bat);
    expect(pinNetMap.get('gauge:JST2-')).toBe(pinNetMap.get('lipo:−'));
    // The chip's quiescent load sits on that node.
    expect(netlist).toMatch(new RegExp(`^R_gauge_q ${bat} \\S+ 170k$`, 'm'));
  });

  it(
    'ngspice: the load sees the cell, and the gauge reads it from a JST pin',
    { timeout: 30_000 },
    async () => {
      const { netlist, pinNetMap } = buildNetlist(chained());
      const bat = pinNetMap.get('lipo:+')!;
      const ret = pinNetMap.get('lipo:−')!;
      // Nothing here is circuit ground (no board), so the pair floats on the
      // auto pull-downs: the cell is the difference between the two nodes.
      const { dcValue } = await runNetlist(netlist);
      const vBat = dcValue(`v(${bat})`);
      const vRet = dcValue(`v(${ret})`);
      // 0.15 ohm ESR against 1 k || 170 k: a fraction of a millivolt.
      expect(vBat - vRet).toBeCloseTo(lipoVoltsOf(80), 2);

      // The gauge's header pads are unwired: it finds both nodes through the
      // JST pins, and measures against the JST − node, not circuit ground.
      useElectricalStore.setState({ pinNetMap, nodeVoltages: { [bat]: vBat, [ret]: vRet } });
      expect(max17048SolvedMv('gauge')).toBeCloseTo((vBat - vRet) * 1000, 0);
    },
  );

  it(
    'verifier: a gauge wired only through its JST connectors is powered and grounded',
    { timeout: 30_000 },
    async () => {
      const { errors, warnings } = await verifyCircuit(chained());
      const mine = [...errors, ...warnings].filter((x) => x.componentId === 'gauge');
      expect(mine).toEqual([]);
    },
  );
});

afterEach(() => {
  useElectricalStore.setState({ pinNetMap: new Map(), nodeVoltages: {} });
});

// ─── The breakout around the chip: QT sockets, VIN pull-ups, the INT pad ────

/** An Uno with the gauge on QT1 only (SDA A4, SCL A5, V+ 5V), INT on D2. */
function qtState(): TraceState {
  const w = (id: string, a: [string, string], b: [string, string]) => ({
    id,
    start: { componentId: a[0], pinName: a[1], x: 0, y: 0 },
    end: { componentId: b[0], pinName: b[1], x: 0, y: 0 },
    color: '#000',
  });
  return {
    boards: [{ id: 'uno', boardKind: 'arduino-uno', x: 0, y: 0 }],
    components: [{ id: 'gauge', metadataId: 'max17048', x: 0, y: 0, properties: {} }],
    wires: [
      w('w1', ['gauge', 'QT1-SDA'], ['uno', 'A4']),
      w('w2', ['gauge', 'QT1-SCL'], ['uno', 'A5']),
      w('w3', ['gauge', 'QT1-VIN'], ['uno', '5V']),
      w('w4', ['gauge', 'QT1-GND'], ['uno', 'GND.1']),
      w('w5', ['gauge', 'INT'], ['uno', '2']),
    ],
  } as unknown as TraceState;
}

describe('max17048 — the breakout: QT sockets, VIN pull-ups, the INT pad', () => {
  afterEach(() => busRegistry.clear());

  it('reaches the board through a QT socket alone: SDA, SCL, and VIN on the supply', () => {
    const r = createStoreNetResolver(() => qtState());
    const at = (pinName: string) => r.resolve({ kind: 'component', componentId: 'gauge', pinName });
    expect(at('SDA')).toMatchObject({ kind: 'board', pin: 18 });
    expect(at('SCL')).toMatchObject({ kind: 'board', pin: 19 });
    expect(at('VIN')).toEqual({ kind: 'rail', rail: 'vcc' });
  });

  it('puts the VIN pull-ups on SDA, SCL and INT, and pulls INT low on an alert', () => {
    const state = qtState();
    busRegistry.setResolver(createStoreNetResolver(() => state));
    const levels = new Map<number, boolean>();
    const host = {
      triggerPinChange: () => {},
    } as unknown as BoardPinHost;
    const sim = {
      pinManager: host,
      setPinState: (pin: number, level: boolean) => levels.set(pin, level),
    };
    const pins: Record<string, number> = { 'QT1-SDA': 18, 'QT1-SCL': 19, INT: 2 };
    // The trace of the store, as the canvas hands it to the part.
    const r = createStoreNetResolver(() => state);
    const getPin = (name: string) => {
      const hit = r.resolve({ kind: 'component', componentId: 'gauge', pinName: name });
      return hit.kind === 'board' ? hit.pin : (pins[name] ?? null);
    };
    const el = Object.assign(new EventTarget(), { voltage: 3.85 }) as unknown as HTMLElement;
    const off = PartSimulationRegistry.get('max17048')!.attachEvents!(el, sim as never, getPin, 'gauge')!;
    // Idle: the pull-ups hold every line high.
    expect(levels.get(18)).toBe(true);
    expect(levels.get(19)).toBe(true);
    expect(levels.get(2)).toBe(true);
    // 59 % to about 2 %: SOC falls through the power-on ATHD threshold (4 %),
    // HD sets CONFIG.ALRT, and the open-drain pad beats the pull-up.
    dispatchSensorUpdate('gauge', { voltage: 3.45 });
    expect(levels.get(2)).toBe(false);
    off();
  });

  it('with VIN unwired, places no pull-ups (the board pull-ups are unpowered)', () => {
    const state = qtState();
    state.wires = state.wires.filter((w) => w.start.pinName !== 'QT1-VIN');
    busRegistry.setResolver(createStoreNetResolver(() => state));
    const levels = new Map<number, boolean>();
    const sim = {
      pinManager: { triggerPinChange: () => {} } as unknown as BoardPinHost,
      setPinState: (pin: number, level: boolean) => levels.set(pin, level),
    };
    const pins: Record<string, number> = { INT: 2 };
    const el = Object.assign(new EventTarget(), { voltage: 3.85 }) as unknown as HTMLElement;
    const off = PartSimulationRegistry.get('max17048')!.attachEvents!(
      el,
      sim as never,
      (n: string) => pins[n] ?? null,
      'gauge',
    )!;
    expect(levels.has(18)).toBe(false);
    expect(levels.has(19)).toBe(false);
    off();
  });
});
