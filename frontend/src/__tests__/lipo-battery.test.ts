// @vitest-environment jsdom
/**
 * The single-cell LiPo battery: its SPICE source is the open-circuit voltage
 * of its `charge` on the curve the MAX17048 gauge reads back
 * (simulation/lipoOcv.ts), behind 0.15 Ω; the panel's Charge slider writes
 * the property while the circuit runs, which is what re-solves it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import {
  LIPO_DEFAULT_CHARGE,
  LIPO_ESR_OHMS,
  lipoCharge,
  lipoMvFromSoc,
  lipoSocFromMv,
  lipoVoltsOf,
} from '../simulation/lipoOcv';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/BatteryParts';
import { PROPERTY_CHANGE_EVENT, type PropertyChangeDetail } from '../simulation/parts/partUtils';
import { dispatchSensorUpdate } from '../simulation/SensorUpdateRegistry';
import { SENSOR_CONTROLS } from '../simulation/sensorControlConfig';
import { max17048Soc } from '../simulation/parts/max17048Model';
import { runNetlist } from './helpers/testSolver';

const lookup = (pin: string) => (pin === '+' ? 'n_bat' : pin === '−' ? '0' : null);

function cards(properties: Record<string, unknown>): string[] {
  return componentToSpice({ id: 'bat', metadataId: 'lipo-battery', properties }, lookup, {
    vcc: 5,
  })!.cards;
}

/** The DC value of the battery's V card. */
function sourceVolts(properties: Record<string, unknown>): number {
  const v = cards(properties).find((c) => c.startsWith('V_bat '))!;
  return Number(v.split(/\s+/).pop());
}

describe('lipo-battery — the OCV curve', () => {
  it('maps the charge to the open-circuit voltage at the curve points', () => {
    expect(lipoMvFromSoc(0)).toBe(3400);
    expect(lipoMvFromSoc(10)).toBe(3600);
    expect(lipoMvFromSoc(28)).toBe(3700);
    expect(lipoMvFromSoc(52)).toBe(3800);
    expect(lipoMvFromSoc(100)).toBe(4200);
    expect(lipoMvFromSoc(-5)).toBe(3400);
    expect(lipoMvFromSoc(150)).toBe(4200);
  });

  it('is linear between points, and the gauge direction is its inverse', () => {
    expect(lipoMvFromSoc(34)).toBeCloseTo(3725, 9);
    expect(lipoSocFromMv(3725)).toBeCloseTo(34, 9);
    expect(lipoSocFromMv(3300)).toBe(0);
    expect(lipoSocFromMv(4300)).toBe(100);
  });

  it('reads the charge property as the dialog stores it', () => {
    expect(lipoCharge(undefined)).toBe(LIPO_DEFAULT_CHARGE);
    expect(lipoCharge('62')).toBe(62);
    expect(lipoCharge('62%')).toBe(62);
    expect(lipoCharge('x')).toBe(LIPO_DEFAULT_CHARGE);
    expect(lipoCharge(120)).toBe(100);
    expect(lipoCharge(-3)).toBe(0);
  });
});

describe('lipo-battery — SPICE card', () => {
  it('is a source at the OCV of its charge behind 0.15 ohm, listed as a supply', () => {
    const e = componentToSpice(
      { id: 'bat', metadataId: 'lipo-battery', properties: { charge: 80 } },
      lookup,
      { vcc: 5 },
    )!;
    expect(e.cards).toEqual([
      'V_bat n_bat bat_int DC 4.0091',
      `R_bat_esr bat_int 0 ${LIPO_ESR_OHMS}`,
    ]);
    expect(e.supplies).toEqual(['n_bat']);
  });

  it.each([
    [100, 4.2],
    [80, 4.0091],
    [52, 3.8],
    [28, 3.7],
    [10, 3.6],
    [0, 3.4],
  ])('charge %d %% is %f V', (charge, volts) => {
    expect(sourceVolts({ charge })).toBe(volts);
    expect(lipoVoltsOf(charge)).toBe(volts);
  });

  it('an unset charge is the 80 % default, a string is read as a number', () => {
    expect(sourceVolts({})).toBe(4.0091);
    expect(sourceVolts({ charge: '28' })).toBe(3.7);
  });

  it('emits nothing with a pole unwired', () => {
    expect(
      componentToSpice(
        { id: 'bat', metadataId: 'lipo-battery', properties: {} },
        (p) => (p === '+' ? 'n' : null),
        {
          vcc: 5,
        },
      ),
    ).toBeNull();
  });

  it(
    'ngspice: 37 ohm on a full cell drops 0.15/37.15 of 4.2 V; the gauge sees the rest',
    { timeout: 30_000 },
    async () => {
      const gauge = componentToSpice(
        { id: 'g', metadataId: 'max17048', properties: {} },
        (p) => (p === 'BAT' ? 'n_bat' : p === 'GND' ? '0' : null),
        { vcc: 5 },
      )!;
      expect(gauge.cards).toEqual(['R_g_q n_bat 0 170k']);
      const { dcValue } = await runNetlist(
        [
          'lipo',
          ...cards({ charge: 100 }),
          ...gauge.cards,
          'R_load n_bat 0 37',
          '.op',
          '.end',
        ].join('\n'),
      );
      const v = dcValue('v(n_bat)');
      expect(v).toBeCloseTo(4.2 * (37 / 37.15), 3);
      // What the gauge then reports: just under 99 %.
      expect(max17048Soc(v * 1000) / 256).toBeGreaterThan(98);
      expect(max17048Soc(v * 1000) / 256).toBeLessThan(100);
    },
  );
});

describe('lipo-battery — the Charge slider', () => {
  const offs: Array<() => void> = [];
  afterEach(() => {
    for (const off of offs.splice(0)) off();
  });

  it('has a panel slider whose default is the property default', () => {
    const def = SENSOR_CONTROLS['lipo-battery'];
    expect(def.defaultValues).toEqual({ charge: LIPO_DEFAULT_CHARGE });
    expect(def.controls[0]).toMatchObject({ type: 'slider', key: 'charge', min: 0, max: 100 });
  });

  it('writes the charge property (so the netlist re-solves) and redraws the cell', () => {
    const heard: PropertyChangeDetail[] = [];
    const listen = (e: Event) => heard.push((e as CustomEvent<PropertyChangeDetail>).detail);
    window.addEventListener(PROPERTY_CHANGE_EVENT, listen);
    offs.push(() => window.removeEventListener(PROPERTY_CHANGE_EVENT, listen));

    const element = Object.assign(new EventTarget(), { charge: 80 }) as unknown as HTMLElement;
    offs.push(
      PartSimulationRegistry.get('lipo-battery')!.attachEvents!(
        element,
        {} as never,
        () => null,
        'bat1',
      )!,
    );

    dispatchSensorUpdate('bat1', { charge: 35 });
    expect(heard).toEqual([{ componentId: 'bat1', propName: 'charge', value: 35 }]);
    expect((element as unknown as { charge: number }).charge).toBe(35);
    expect(sourceVolts({ charge: heard[0].value })).toBe(lipoVoltsOf(35));
  });
});
