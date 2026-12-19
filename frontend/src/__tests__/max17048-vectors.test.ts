/**
 * max17048-vectors.test.ts
 *
 * The MAX17048 fuel gauge of the tab against the bus vectors it shares with
 * the worker's copy (test/fixtures/i2c-vectors/max17048.json, format in the
 * README next to it). The Python twin replays the same file in
 * test/backend/unit/test_i2c_slaves.py, so the two cannot drift.
 *
 * Every vector runs against the part on the bus fabric (the panel's cell
 * voltage, BAT unwired) and against the model alone under a host that never
 * says where a read begins, in both of the ways a repeated START is
 * delivered. The two behaviours the runner cannot express (it asserts every
 * ACK) are tested by name: no ACK while BAT is dead, and no ACK for the last
 * byte of the reset command. Then what only the part does: VCELL from the
 * solved BAT net, and the record and the updates it files for a QEMU worker.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/BatteryParts';
import {
  MAX17048_RULES,
  VirtualMAX17048,
  max17048Soc,
  max17048Vcell,
} from '../simulation/parts/max17048Model';
import { lipoMvFromSoc, lipoSocFromMv } from '../simulation/lipoOcv';
import { dispatchSensorUpdate } from '../simulation/SensorUpdateRegistry';
import { SENSOR_CONTROLS } from '../simulation/sensorControlConfig';
import { useElectricalStore } from '../store/useElectricalStore';
import { busRegistry, WORKER_I2C_MODELS } from '../simulation/buses';
import type { I2cControllerPort, I2cTransactionHandler, NetResolver } from '../simulation/buses';
import {
  BUS_FLAVOURS,
  hexText,
  loadBusVectors,
  replayVector,
  type VectorHost,
} from './helpers/busVectors';

const VECTORS = loadBusVectors('max17048.json');
const ADDR = parseInt(VECTORS.address, 16);

const BOARD = 'rig-board';
const SDA = 18;
const SCL = 19;
const PART = 'gauge';

beforeEach(() => {
  useElectricalStore.getState().reset();
});
afterEach(() => {
  busRegistry.clear();
  useElectricalStore.getState().reset();
});

/** One board with one I2C controller on SDA 18 / SCL 19, the part wired to it. */
function rig(): { bus: () => I2cTransactionHandler } {
  let handler: I2cTransactionHandler | null = null;
  const port: I2cControllerPort = {
    bus: 'i2c',
    unit: 0,
    name: 'TWI',
    setTransactionHandler(h) {
      handler = h;
    },
    routing: () => ({ sda: SDA, scl: SCL }),
  };
  const resolver: NetResolver = {
    resolve(ref) {
      if (ref.kind === 'board') return { kind: 'board', boardId: ref.boardId, pin: ref.pin };
      if (ref.componentId !== PART) return { kind: 'floating' };
      if (ref.pinName === 'SDA') return { kind: 'board', boardId: BOARD, pin: SDA };
      if (ref.pinName === 'SCL') return { kind: 'board', boardId: BOARD, pin: SCL };
      return { kind: 'floating' };
    },
    boardKind: () => 'arduino-uno',
    boards: () => [BOARD],
  };
  busRegistry.setResolver(resolver);
  busRegistry.bindEngine(BOARD, {
    pins: { onPinChange: () => () => {}, peekPinState: () => undefined },
    spi: [],
    i2c: [port],
    setResetHandler: () => {},
  });
  return { bus: () => handler! };
}

function attachPart(props: Record<string, unknown> = {}, simulator?: object): () => void {
  const element = {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    ...props,
  } as unknown as HTMLElement;
  const sim = simulator ?? {
    pinManager: { onPinChange: vi.fn().mockReturnValue(() => {}) },
    setPinState: vi.fn(),
  };
  return PartSimulationRegistry.get('max17048')!.attachEvents!(
    element,
    sim as never,
    () => null,
    PART,
  );
}

/** The vectors' `vcell_mv` as the panel's slider (volts) sends it. */
const panel = (values: Record<string, number>) => {
  if ('vcell_mv' in values) dispatchSensorUpdate(PART, { voltage: values.vcell_mv / 1000 });
};

/** The part on the rig's bus, as a board whose firmware runs in the tab reaches it. */
function partHost(bus: I2cTransactionHandler): VectorHost {
  return {
    start: (read) => bus.start(ADDR, read),
    write: (byte) => bus.write(byte),
    read: () => bus.read(),
    stop: () => bus.stop(),
    inputs: panel,
    dump: () => {
      const target = busRegistry.fabric(BOARD).i2cBuses.get(SDA)!.targetsAt(ADDR)[0].target;
      return (target as { dumpRegisters?: () => Uint8Array }).dumpRegisters!();
    },
  };
}

/** The model alone, under a host that only clears the pointer flag on a START for writing. */
function bareHost(dev: VirtualMAX17048): VectorHost {
  return {
    start: (read) => {
      if (!read) dev.stop();
      return dev.powered();
    },
    write: (byte) => dev.writeByte(byte),
    read: () => dev.readByte(),
    stop: () => dev.stop(),
    inputs: (values) => {
      if ('vcell_mv' in values) dev.vcellMv = values.vcell_mv;
    },
    dump: () => dev.dumpRegisters(),
    intPad: () => dev.intPad(),
  };
}

/** Pointer write, repeated START, `n` bytes read. */
function readRegs(bus: I2cTransactionHandler, reg: number, n: number): number[] {
  expect(bus.start(ADDR, false)).toBe(true);
  bus.write(reg);
  expect(bus.start(ADDR, true)).toBe(true);
  const out = Array.from({ length: n }, () => bus.read());
  bus.stop();
  return out;
}

const word = (bytes: number[]) => (bytes[0] << 8) | bytes[1];

describe('max17048 — the rules table and the start', () => {
  it('starts every vector from the cell the panel starts from', () => {
    expect(VECTORS.inputs).toEqual({
      vcell_mv: Number(SENSOR_CONTROLS.max17048.defaultValues.voltage) * 1000,
    });
    expect(new VirtualMAX17048().vcellMv).toBe(VECTORS.inputs.vcell_mv);
  });

  it('reads its SOC through the same curve the LiPo battery takes its voltage from', () => {
    expect(MAX17048_RULES.ocv_curve).toEqual(VECTORS.rules.ocv_curve);
    for (const pct of [0, 10, 28, 59, 80, 84.5, 100]) {
      expect(lipoSocFromMv(lipoMvFromSoc(pct))).toBeCloseTo(pct, 9);
    }
  });

  it('is the format the runner reads', () => {
    expect(VECTORS.format).toBe(1);
    expect(VECTORS.device).toBe('max17048');
    expect(VECTORS.vectors.length).toBeGreaterThanOrEqual(9);
  });

  it('is a model a QEMU worker hosts', () => {
    expect(WORKER_I2C_MODELS.has('max17048')).toBe(true);
  });
});

describe('max17048 — shared bus vectors', () => {
  const named = VECTORS.vectors.map((v) => [v.name, v] as const);

  describe.each(BUS_FLAVOURS)('the part on the bus fabric, %s', (flavour) => {
    it.each(named)('%s', (_name, vector) => {
      const { bus } = rig();
      attachPart();
      const host = partHost(bus());
      host.inputs(VECTORS.inputs);
      replayVector(host, vector, flavour);
    });
  });

  describe.each(BUS_FLAVOURS)(
    'the model under a host that does not announce START, %s',
    (flavour) => {
      it.each(named)('%s', (_name, vector) => {
        const host = bareHost(new VirtualMAX17048());
        host.inputs(VECTORS.inputs);
        replayVector(host, vector, flavour);
      });
    },
  );
});

describe('max17048 — registers', () => {
  it('VERSION, CONFIG and HIBRT power on as the datasheet says', () => {
    const { bus } = rig();
    attachPart();
    expect(word(readRegs(bus(), 0x08, 2))).toBe(0x0012);
    expect(word(readRegs(bus(), 0x0c, 2))).toBe(0x971c);
    expect(word(readRegs(bus(), 0x0a, 2))).toBe(0x8030);
  });

  it('VCELL is 78.125 uV per LSB and SOC is whole % in the high byte', () => {
    expect(max17048Vcell(3850)).toBe(0xc080);
    expect(max17048Vcell(4200)).toBe(0xd200);
    expect(max17048Soc(3850)).toBe(59 * 256);
    expect(max17048Soc(4200)).toBe(100 * 256);
    expect(max17048Soc(3300)).toBe(0);
  });

  it('a 2-byte read moves the pointer on per byte, from VCELL into SOC', () => {
    const { bus } = rig();
    attachPart();
    expect(hexText(readRegs(bus(), 0x02, 4))).toBe('C0 80 3B 00');
    expect(hexText(readRegs(bus(), 0x03, 2))).toBe('80 3B');
  });

  it('CMD 0x5400 resets the registers and does not acknowledge its last byte', () => {
    const { bus } = rig();
    attachPart();
    const b = bus();
    b.start(ADDR, false);
    b.write(0x0c);
    b.write(0x00);
    b.write(0x00);
    b.stop();
    expect(word(readRegs(b, 0x0c, 2))).toBe(0);
    expect(b.start(ADDR, false)).toBe(true);
    expect(b.write(0xfe)).toBe(true);
    expect(b.write(0x54)).toBe(true);
    expect(b.write(0x00), 'the chip resets before it ACKs').toBe(false);
    b.stop();
    expect(word(readRegs(b, 0x0c, 2))).toBe(0x971c);
    expect(word(readRegs(b, 0x1a, 2))).toBe(0x0100);
  });

  it('with no supply on BAT the chip does not acknowledge its address', () => {
    const { bus } = rig();
    attachPart({ voltage: 2.0 });
    expect(bus().start(ADDR, false)).toBe(false);
    dispatchSensorUpdate(PART, { voltage: 3.7 });
    expect(word(readRegs(bus(), 0x02, 2))).toBe(0xb900);
  });
});

describe('max17048 — VCELL is the solved BAT net', () => {
  function solve(volts: Record<string, number>, pins: Record<string, string>) {
    useElectricalStore.getState().setSolveResult({
      ...useElectricalStore.getState(),
      nodeVoltages: volts,
      pinNetMap: new Map(Object.entries(pins).map(([pin, net]) => [`${PART}:${pin}`, net])),
    });
  }

  it('follows the battery net after every solve, and the panel when BAT has none', () => {
    const { bus } = rig();
    attachPart();
    solve({ n_bat: 4.0091 }, { BAT: 'n_bat', GND: '0' });
    expect(word(readRegs(bus(), 0x02, 2))).toBe(max17048Vcell(4009.1));
    expect(readRegs(bus(), 0x04, 1)[0]).toBe(80);
    solve({ n_bat: 3.7 }, { BAT: 'n_bat', GND: '0' });
    expect(word(readRegs(bus(), 0x04, 2))).toBe(28 * 256);
    // Unwired: the panel's 3.85 V again.
    solve({}, {});
    expect(word(readRegs(bus(), 0x02, 2))).toBe(0xc080);
  });

  it('measures BAT against its own GND net', () => {
    const { bus } = rig();
    attachPart();
    solve({ n_bat: 4.7, n_gnd: 1.0 }, { BAT: 'n_bat', GND: 'n_gnd' });
    expect(word(readRegs(bus(), 0x02, 2))).toBe(0xb900);
  });

  it('a BAT net solved at 0 V is a dead cell: no ACK', () => {
    const { bus } = rig();
    attachPart();
    solve({ n_bat: 0 }, { BAT: 'n_bat' });
    expect(bus().start(ADDR, false)).toBe(false);
  });
});

describe('max17048 — the record a QEMU worker gets', () => {
  it('files a max17048 record at 0x36 with the cell, and sends each new cell as vcell_mv', () => {
    const sim = {
      registerSensor: vi.fn(),
      updateSensor: vi.fn(),
      unregisterSensor: vi.fn(),
      pinManager: { onPinChange: vi.fn().mockReturnValue(() => {}) },
      setPinState: vi.fn(),
    };
    const off = attachPart({}, sim);
    expect(sim.registerSensor).toHaveBeenCalledTimes(1);
    const [type, , props] = sim.registerSensor.mock.calls[0];
    expect(type).toBe('max17048');
    expect(props).toMatchObject({ addr: 0x36, owner: PART, vcell_mv: 3850, voltage: 3.85 });

    useElectricalStore.getState().setSolveResult({
      ...useElectricalStore.getState(),
      nodeVoltages: { n_bat: 3.7 },
      pinNetMap: new Map([[`${PART}:BAT`, 'n_bat']]),
    });
    expect(sim.updateSensor).toHaveBeenLastCalledWith(expect.any(Number), { vcell_mv: 3700 });
    off();
    expect(sim.unregisterSensor).toHaveBeenCalled();
  });
});
