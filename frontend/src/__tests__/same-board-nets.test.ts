/**
 * Same-board nets (c6-loopback contract, items 1-2): wires that join pads of
 * ONE worker-backed ESP32 and nothing else are sent to the worker as
 * `board_nets`, which relays them in guest time, and the Interconnect builds
 * no route for them, so a pad is never driven twice.
 *
 * Two layers: the pure net finder (simulation/sameBoardNets.ts), and the
 * Interconnect with a fake runtime (no store): which wires get a route, and
 * what the bridge is told.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

import { inSameNet, netsSignature, sameBoardNets } from '../simulation/sameBoardNets';
import {
  bindBoard,
  getRouteCount,
  getSameBoardNets,
  resetInterconnect,
  setInterconnectRuntime,
  updateWires,
} from '../simulation/Interconnect';
import type { Wire } from '../types/wire';

const BOARD = 'xiao-esp32c6';
// The XIAO C6 pads the hardware loopback test jumpers (sketch.ino).
const PIN: Record<string, number> = { D0: 0, D1: 1, D2: 2, D3: 21, D6: 16, D7: 17, D4: 22 };
const pinToNumber = (name: string): number | null =>
  name === 'GND' || name === '3V3' ? -1 : (PIN[name] ?? null);

let n = 0;
function wire(a: [string, string], b: [string, string]): Wire {
  return {
    id: `w${n++}`,
    start: { componentId: a[0], pinName: a[1], x: 0, y: 0 },
    end: { componentId: b[0], pinName: b[1], x: 0, y: 0 },
    waypoints: [],
    color: '#000',
  };
}

const parts: Record<string, string> = {
  led1: 'led',
  bb: 'breadboard',
  j1: 'junction',
};

function nets(wires: Wire[]): number[][] {
  return sameBoardNets({ boardId: BOARD, wires, partOf: (id) => parts[id], pinToNumber });
}

describe('sameBoardNets', () => {
  it('finds the three loopback jumpers', () => {
    expect(
      nets([
        wire([BOARD, 'D0'], [BOARD, 'D1']),
        wire([BOARD, 'D2'], [BOARD, 'D3']),
        wire([BOARD, 'D6'], [BOARD, 'D7']),
      ]),
    ).toEqual([
      [0, 1],
      [2, 21],
      [16, 17],
    ]);
  });

  it('merges chained wires into one net', () => {
    expect(nets([wire([BOARD, 'D0'], [BOARD, 'D1']), wire([BOARD, 'D1'], [BOARD, 'D2'])])).toEqual([[0, 1, 2]]);
  });

  it('passes through junctions and breadboard strips', () => {
    expect(
      nets([
        wire([BOARD, 'D0'], ['j1', 'J']),
        wire(['j1', 'J'], [BOARD, 'D1']),
        wire([BOARD, 'D2'], ['bb', '10t.a']),
        wire(['bb', '10t.e'], [BOARD, 'D3']),
      ]),
    ).toEqual([
      [0, 1],
      [2, 21],
    ]);
  });

  it('leaves a net with another part on it to the circuit', () => {
    expect(
      nets([wire([BOARD, 'D0'], [BOARD, 'D1']), wire([BOARD, 'D1'], ['led1', 'A'])]),
    ).toEqual([]);
  });

  it('leaves a net with a power pin or another board on it', () => {
    expect(nets([wire([BOARD, 'D0'], [BOARD, 'D1']), wire([BOARD, 'D1'], [BOARD, 'GND'])])).toEqual([]);
    expect(nets([wire([BOARD, 'D0'], [BOARD, 'D1']), wire([BOARD, 'D1'], ['other-board', 'D1'])])).toEqual(
      [],
    );
  });

  it('a wire from a pad to itself, or to a different strip, is no net', () => {
    expect(nets([wire([BOARD, 'D0'], [BOARD, 'D0'])])).toEqual([]);
    expect(nets([wire([BOARD, 'D0'], ['bb', '1t.a']), wire(['bb', '2t.a'], [BOARD, 'D1'])])).toEqual([]);
  });

  it('helpers', () => {
    expect(inSameNet([[0, 1], [2, 21]], 2, 21)).toBe(true);
    expect(inSameNet([[0, 1], [2, 21]], 1, 2)).toBe(false);
    expect(netsSignature([[0, 1], [2, 21]])).toBe('0,1;2,21');
  });
});

describe('Interconnect and same-board nets', () => {
  let bridge: {
    onPinChange: unknown;
    sendPinEvent: ReturnType<typeof vi.fn>;
    sendBoardNets: ReturnType<typeof vi.fn>;
    sendSerialBytes: ReturnType<typeof vi.fn>;
  };
  let components: Array<{ id: string; metadataId: string }>;

  beforeEach(() => {
    resetInterconnect();
    bridge = {
      onPinChange: null,
      sendPinEvent: vi.fn(),
      sendBoardNets: vi.fn(),
      sendSerialBytes: vi.fn(),
    };
    components = [{ id: 'led1', metadataId: 'led' }];
    setInterconnectRuntime({
      getBoardSimulator: () => undefined,
      getBoardPinManager: () => undefined,
      getBoardBridge: () => undefined,
      getEsp32Bridge: (id: string) => (id === BOARD ? bridge : undefined),
      getStm32Bridge: () => undefined,
      getChipNetState: () => ({ wires: [], components, boards: [{ id: BOARD, boardKind: BOARD }] }),
    });
    bindBoard(BOARD, BOARD);
  });

  it('builds no route for the jumpers and tells the bridge the nets', () => {
    updateWires([
      wire([BOARD, 'D0'], [BOARD, 'D1']),
      wire([BOARD, 'D2'], [BOARD, 'D3']),
      wire([BOARD, 'D6'], [BOARD, 'D7']),
    ]);
    expect(getRouteCount()).toBe(0);
    expect(getSameBoardNets(BOARD)).toEqual([
      [0, 1],
      [2, 21],
      [16, 17],
    ]);
    expect(bridge.sendBoardNets).toHaveBeenCalledTimes(1);
    expect(bridge.sendBoardNets).toHaveBeenLastCalledWith([
      [0, 1],
      [2, 21],
      [16, 17],
    ]);
    // A pin the guest drives is not relayed by the tab.
    (bridge.onPinChange as ((p: number, s: boolean) => void) | null)?.(0, true);
    expect(bridge.sendPinEvent).not.toHaveBeenCalled();
  });

  it('keeps relaying a same-board wire that has a part on its net', () => {
    updateWires([wire([BOARD, 'D0'], [BOARD, 'D1']), wire([BOARD, 'D1'], ['led1', 'A'])]);
    expect(getSameBoardNets(BOARD)).toEqual([]);
    expect(getRouteCount()).toBe(1);
    (bridge.onPinChange as (p: number, s: boolean) => void)(0, true);
    expect(bridge.sendPinEvent).toHaveBeenCalledWith(1, true);
  });

  it('sends the nets again only when they change, and an empty list when they go', () => {
    const w = [wire([BOARD, 'D0'], [BOARD, 'D1'])];
    updateWires(w);
    updateWires([...w, wire([BOARD, 'D4'], ['led1', 'A'])]); // unrelated wire: same nets
    expect(bridge.sendBoardNets).toHaveBeenCalledTimes(1);
    updateWires([]);
    expect(bridge.sendBoardNets).toHaveBeenCalledTimes(2);
    expect(bridge.sendBoardNets).toHaveBeenLastCalledWith([]);
  });
});

describe('Esp32Bridge board_nets', () => {
  it('replays the last nets in the start bus map and sends changes when connected', async () => {
    const { Esp32Bridge } = await import('../simulation/Esp32Bridge');
    const b = new Esp32Bridge('xiao-esp32c6', 'xiao-esp32c6' as never);
    const sent: unknown[] = [];
    (b as unknown as { _send: (m: unknown) => void })._send = (m) => sent.push(m);
    b.sendBoardNets([[0, 1]]);
    expect(sent).toEqual([]); // not connected: kept for the start
    const start = (b as unknown as { startBusMap: () => Record<string, unknown> }).startBusMap();
    expect(start.board_nets).toEqual([[0, 1]]);
    // The start asks for the nets as they are now, too.
    b.onBusMapRequest = () => ({ board_nets: [[2, 21]] });
    expect((b as unknown as { startBusMap: () => Record<string, unknown> }).startBusMap().board_nets).toEqual([
      [2, 21],
    ]);
    (b as unknown as { _connected: boolean })._connected = true;
    b.sendBoardNets([]);
    expect(sent).toEqual([{ type: 'esp32_bus_map', data: { board_nets: [] } }]);
  });
});
