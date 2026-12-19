/**
 * BatteryParts.ts — the single-cell LiPo and the MAX17048 fuel gauge that
 * reads it.
 *
 *  - `lipo-battery`: its SPICE source is the open-circuit voltage of its
 *    `charge` (componentToSpice, lipoOcv.ts). The panel's Charge slider is a
 *    live input; the part mirrors it into the `charge` property, which is what
 *    makes the netlist re-solve with the new voltage (the LDR's `lux` does the
 *    same). Reset puts the project value back (applyLivePropertyChange).
 *
 *  - `max17048`: an I2C chip at 0x36 (max17048Model.ts) whose VCELL is the
 *    solved voltage of its VBAT net (the BAT pad or either JST +, minus its
 *    GND), read after every solve. With no solve for VBAT (unwired, or no circuit
 *    solved yet) it reads the panel's `voltage` slider instead. On a board
 *    whose firmware runs in a QEMU worker the worker's twin answers the guest
 *    (MAX17048Slave, esp32_i2c_slaves.py); every change of VCELL is pushed to
 *    it as `vcell_mv`.
 *
 *    The breakout (Adafruit #5580) around the chip: its two JST-PH battery
 *    connectors and its JP2 battery pads (BAT, BAT_GND) are one VBAT / GND
 *    pair, and its two STEMMA QT sockets are the same copper as the
 *    header's GND / VIN / SDA / SCL (internal nets, below). INT is the
 *    chip's open-drain ALRT output: wired to a board
 *    pin, it pulls that pin low while CONFIG.ALRT is set (the worker's twin
 *    drives it on a QEMU board, `int_pin`). VIN feeds the board's 10 kΩ
 *    pull-ups on SDA, SCL and INT: with VIN on a supply they go on the board
 *    pins those lines are wired to, as module pulls the worker also gets.
 *    QStart (quick-start) changes nothing here: SOC follows the voltage.
 */
import { PartSimulationRegistry } from './PartSimulationRegistry';
import { attachI2cPart } from './i2cPart';
import { emitPropertyChange, elementNumber } from './partUtils';
import { VirtualMAX17048 } from './max17048Model';
import { lipoCharge } from '../lipoOcv';
import { registerSensorUpdate, unregisterSensorUpdate } from '../SensorUpdateRegistry';
import { sensorControlDefault } from '../sensorControlConfig';
import { useElectricalStore } from '../../store/useElectricalStore';
import { registerInternalNetGroups } from '../../utils/breadboardNets';
import { busRegistry } from '../buses';
import { setBoardPinDrive, setBoardPinPull, type BoardPinHost } from '../customChips/busNets';
import { HIGHZ_DRIVE, Strength } from '../customChips/busLogic';
import { isSyntheticChipPin } from '../customChips/syntheticPins';

// ─── LiPo battery ────────────────────────────────────────────────────────────

PartSimulationRegistry.register('lipo-battery', {
  attachEvents: (element, _simulator, _getPin, componentId) => {
    const el = element as unknown as { charge?: unknown };
    registerSensorUpdate(componentId, (values) => {
      if (!('charge' in values)) return;
      const charge = lipoCharge(values.charge);
      el.charge = charge;
      // The netlist reads the property: this is what moves the SPICE source.
      emitPropertyChange(componentId, 'charge', charge);
    });
    return () => unregisterSensorUpdate(componentId);
  },
});

// ─── MAX17048 fuel gauge ─────────────────────────────────────────────────────

/**
 * The breakout's battery pins. Its two JST-PH connectors are equivalent and
 * wired straight through (battery into either, load or charger out of the
 * other), and both are the same copper as the JP2 battery pads (BAT,
 * BAT_GND) and the header's GND, so the pins of each list are one node:
 *   VBAT = JST1+, JST2+, BAT
 *   GND  = JST1-, JST2-, GND, BAT_GND, QT1-GND, QT2-GND
 * The rest (SCL, SDA, INT, QStart) are the chip's
 * own pins, so the part is not wiring-only: every circuit check still
 * applies to it.
 */
export const MAX17048_BAT_PINS = ['BAT', 'JST1+', 'JST2+'] as const;
export const MAX17048_GND_PINS = ['GND', 'BAT_GND', 'JST1-', 'JST2-', 'QT1-GND', 'QT2-GND'] as const;

/** The header pins each STEMMA QT socket repeats, and the socket's pin names. */
const QT_SIGNALS = ['VIN', 'SDA', 'SCL'] as const;
const qtPins = (signal: string) => [signal, `QT1-${signal}`, `QT2-${signal}`];

registerInternalNetGroups(
  'max17048',
  (pin) => {
    if ((MAX17048_BAT_PINS as readonly string[]).includes(pin)) return 'bat';
    if ((MAX17048_GND_PINS as readonly string[]).includes(pin)) return 'gnd';
    for (const signal of QT_SIGNALS) if (qtPins(signal).includes(pin)) return signal.toLowerCase();
    return null;
  },
  { wiringOnly: false },
);

/**
 * The solved voltage (mV) across the gauge's battery pins (BAT or either
 * JST +, against GND or any pin on its net), or null when the last solve has none
 * for them (unwired, nothing solved, a step that did not converge). An
 * unwired ground is circuit ground.
 */
export function max17048SolvedMv(componentId: string): number | null {
  const { nodeVoltages, pinNetMap } = useElectricalStore.getState();
  const netOf = (pins: readonly string[]) =>
    pins.map((p) => pinNetMap.get(`${componentId}:${p}`)).find((n) => n !== undefined);
  const net = netOf(MAX17048_BAT_PINS);
  if (!net) return null;
  const v = net === '0' ? 0 : nodeVoltages[net];
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const gndNet = netOf(MAX17048_GND_PINS);
  const g = !gndNet || gndNet === '0' ? 0 : nodeVoltages[gndNet];
  const ground = typeof g === 'number' && Number.isFinite(g) ? g : 0;
  // To 0.1 mV: below the chip's 78 uV LSB, above the solver's noise.
  return Math.round((v - ground) * 10_000) / 10;
}

/** A wired board pin (not a rail, not a net between chips), or null. */
function boardPinOf(getPin: (name: string) => number | null, name: string): number | null {
  const pin = getPin(name);
  return pin !== null && pin >= 0 && !isSyntheticChipPin(pin) ? pin : null;
}

/** Whether VIN (or a QT socket's V+) reaches a supply rail. */
function vinPowered(componentId: string): boolean {
  return qtPins('VIN').some((name) => {
    const net = busRegistry.resolvePin(componentId, name);
    return net.kind === 'rail' && net.rail === 'vcc';
  });
}

PartSimulationRegistry.register('max17048', {
  attachEvents: (element, simulator, getPin, componentId) => {
    const el = element as unknown as { voltage?: unknown };
    let fallbackMv =
      Math.round(
        elementNumber(el.voltage, sensorControlDefault('max17048', 'voltage', 3.85)) * 10_000,
      ) / 10;
    const cellMv = () => max17048SolvedMv(componentId) ?? fallbackMv;

    const dev = new VirtualMAX17048(cellMv());
    const intPin = boardPinOf(getPin, 'INT');
    const part = attachI2cPart({
      simulator,
      componentId,
      device: dev,
      worker: {
        type: 'max17048',
        // The worker's twin drives INT (the chip's ALRT) on the pin it is wired to.
        props: {
          vcell_mv: dev.vcellMv,
          voltage: fallbackMv / 1000,
          ...(intPin !== null ? { int_pin: intPin } : {}),
        },
      },
    });

    // The board pins this part puts something on, released on detach.
    const host = (simulator as { pinManager?: BoardPinHost } | null)?.pinManager;
    const sinkFor = (pin: number) => (level: boolean) => {
      try {
        (simulator as { setPinState?: (p: number, l: boolean) => void }).setPinState?.(pin, level);
      } catch {
        /* the board is not up yet */
      }
    };
    const placed: Array<[number, string]> = [];

    // VIN's 10 kΩ pull-ups on SDA, SCL and INT, when VIN is on a supply.
    if (host && vinPowered(componentId)) {
      for (const [line, names] of [
        ['SDA', qtPins('SDA')],
        ['SCL', qtPins('SCL')],
        ['INT', ['INT']],
      ] as const) {
        const pin = names.map((n) => boardPinOf(getPin, n)).find((p) => p !== null) ?? null;
        if (pin === null) continue;
        const id = `${componentId}::${line}~pull`;
        setBoardPinPull(host, pin, id, 'up', sinkFor(pin));
        placed.push([pin, id]);
      }
    }

    // The INT pad (the chip's ALRT output), when the firmware runs in this
    // tab (otherwise the worker's twin drives it): low while CONFIG.ALRT is
    // set, else let go.
    if (intPin !== null && !part.remote && host) {
      const id = `${componentId}::INT`;
      let last: string | null = null;
      dev.onIntChange = () => {
        const pad = dev.intPad();
        if (pad === last) return;
        last = pad;
        setBoardPinDrive(
          host,
          intPin,
          id,
          pad === 'low' ? { value: 0, strength: Strength.STRONG } : HIGHZ_DRIVE,
          sinkFor(intPin),
        );
      };
      dev.onIntChange();
      placed.push([intPin, id]);
    }

    const push = () => {
      const mv = cellMv();
      if (mv === dev.vcellMv) return;
      dev.vcellMv = mv;
      part.updateWorker({ vcell_mv: mv });
    };

    const unsubSolve = useElectricalStore.subscribe((state, prev) => {
      if (state.nodeVoltages !== prev.nodeVoltages || state.pinNetMap !== prev.pinNetMap) push();
    });

    registerSensorUpdate(componentId, (values) => {
      const v = values.voltage;
      if (typeof v !== 'number' || !Number.isFinite(v)) return;
      el.voltage = v;
      // To 0.1 mV, as the solved voltage: 3.633 V is 3633 mV, not 3633.0000000000005.
      fallbackMv = Math.round(v * 10_000) / 10;
      push();
    });

    return () => {
      unsubSolve();
      dev.onIntChange = null;
      if (host)
        for (const [pin, id] of placed) setBoardPinDrive(host, pin, id, HIGHZ_DRIVE, sinkFor(pin));
      part.dispose();
      unregisterSensorUpdate(componentId);
    };
  },
});
