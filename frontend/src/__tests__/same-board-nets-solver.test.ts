/**
 * The circuit solve never drives a pad of a same-board net
 * (connectDigitalInputsToMcu + sameBoardNets, XIAO C6 loopback run 2).
 *
 * With a D0-D1 jumper the SPICE deck sees D0 as a source and D1 as an input
 * on a sourced net, so every solve pushed D1's level into QEMU through
 * setPinState. That arrives late and out of guest time, after the worker had
 * already relayed D0's level in guest time, and the loopback read 18-19 of
 * 20 in the browser only. Those pads are the worker's; the connector skips
 * them and keeps driving every other input as before.
 */
import { describe, it, expect, vi } from 'vitest';

const sim = { setPinState: vi.fn(), spiceDrivenInputs: true, ownsPin: () => false };
const pinManager = { getOutputPins: () => new Set<number>([0]) };

vi.mock('../store/useSimulatorStore', async () => {
  const boards = [{ id: 'xiao-esp32c6', boardKind: 'xiao-esp32c6', vcc: 3.3 }];
  return {
    useSimulatorStore: { getState: () => ({ boards }), subscribe: () => () => {} },
    getBoardSimulator: () => sim,
    getBoardPinManager: () => pinManager,
  };
});

const nets: Record<string, number[][]> = { 'xiao-esp32c6': [[0, 1]] };
vi.mock('../simulation/Interconnect', () => ({
  getSameBoardNets: (id: string) => nets[id] ?? [],
}));

const electrical = {
  nodeVoltages: { n_d1: 3.3, n_d2: 0 } as Record<string, number>,
  // D1 sits on D0's jumper net; D2 has a pull-down of its own.
  pinNetMap: new Map<string, string>([
    ['xiao-esp32c6:D1', 'n_d1'],
    ['xiao-esp32c6:D2', 'n_d2'],
  ]),
  sourcedNets: new Set<string>(['n_d1', 'n_d2']),
  voltageSources: ['v_xiao_esp32c6_d0'] as string[] | undefined,
};
vi.mock('../store/useElectricalStore', () => ({
  useElectricalStore: { getState: () => electrical, subscribe: () => () => {} },
}));

const { connectDigitalInputsToMcu } = await import('../simulation/spice/connectDigitalInputsToMcu');

describe('the solve and a same-board net', () => {
  it('leaves the netted input to the worker and drives the others', () => {
    connectDigitalInputsToMcu()();
    expect(sim.setPinState.mock.calls).toEqual([[2, false]]);
  });

  it('drives the pad again once the jumper is gone', () => {
    sim.setPinState.mockClear();
    nets['xiao-esp32c6'] = [];
    connectDigitalInputsToMcu()();
    expect(sim.setPinState.mock.calls).toEqual([
      [1, true],
      [2, false],
    ]);
  });
});
