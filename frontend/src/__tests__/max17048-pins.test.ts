// @vitest-environment jsdom
/**
 * The MAX17048 breakout's pins as on the real Adafruit #5580 board: the
 * 6-pin header VIN, GND, SCL, SDA, INT, QStart (left to right), the two JST-PH
 * connectors − left of + on both, the JP2 battery pads (BAT left, BAT_GND
 * right) between them, and the STEMMA QT sockets on the sides. Projects saved
 * with the old names (BAT+, ALRT, QSTRT) are renamed on load.
 */
import { describe, it, expect } from 'vitest';
import '../components/velxio-components/BatteryElements';
import '../simulation/parts/BatteryParts';
import { breadboardGroupKey } from '../utils/breadboardNets';
import { currentPinName, migrateLegacyPinNames } from '../utils/legacyPinNames';

type Pin = { name: string; x: number; y: number };

function gaugePins(): Pin[] {
  const el = document.createElement('velxio-max17048') as HTMLElement & { pinInfo: Pin[] };
  return el.pinInfo.map((p) => ({ name: p.name, x: p.x, y: p.y }));
}

describe('max17048 — pins match the board', () => {
  it('has the 6-pin header in silk order along the bottom edge', () => {
    const header = gaugePins().filter((p) => p.y === 70);
    expect(header.map((p) => p.name)).toEqual(['VIN', 'GND', 'SCL', 'SDA', 'INT', 'QStart']);
    const xs = header.map((p) => p.x);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
  });

  it('puts − left of + on both JST connectors', () => {
    const at = Object.fromEntries(gaugePins().map((p) => [p.name, p]));
    expect(at['JST1-']!.x).toBeLessThan(at['JST1+']!.x);
    expect(at['JST2-']!.x).toBeLessThan(at['JST2+']!.x);
    for (const n of ['JST1-', 'JST1+', 'JST2-', 'JST2+']) expect(at[n]!.y).toBe(0);
  });

  it('has the JP2 battery pads between the JSTs, Bat left of GND', () => {
    const at = Object.fromEntries(gaugePins().map((p) => [p.name, p]));
    expect(at.BAT!.x).toBeLessThan(at.BAT_GND!.x);
    expect(at.BAT!.x).toBeGreaterThan(at['JST1+']!.x);
    expect(at.BAT_GND!.x).toBeLessThan(at['JST2-']!.x);
    expect(at.BAT!.y).toBe(at.BAT_GND!.y);
  });

  it('no longer has BAT+, ALRT or QSTRT, and every pin name is unique', () => {
    const names = gaugePins().map((p) => p.name);
    for (const old of ['BAT+', 'ALRT', 'QSTRT']) expect(names).not.toContain(old);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBe(20);
  });

  it('VBAT = JST1+, JST2+, BAT; GND = JST1-, JST2-, GND, BAT_GND, QT GND', () => {
    const key = (p: string) => breadboardGroupKey('max17048', p);
    expect(['JST1+', 'JST2+', 'BAT'].map(key)).toEqual(Array(3).fill('bat'));
    expect(['JST1-', 'JST2-', 'GND', 'BAT_GND', 'QT1-GND', 'QT2-GND'].map(key)).toEqual(Array(6).fill('gnd'));
    expect(['VIN', 'QT1-VIN', 'QT2-VIN'].map(key)).toEqual(Array(3).fill('vin'));
  });
});

describe('max17048 — old pin names in saved projects', () => {
  it('maps BAT+ / ALRT / QSTRT to BAT / INT / QStart, and nothing else', () => {
    expect(currentPinName('max17048', 'BAT+')).toBe('BAT');
    expect(currentPinName('max17048', 'ALRT')).toBe('INT');
    expect(currentPinName('max17048', 'QSTRT')).toBe('QStart');
    expect(currentPinName('max17048', 'SDA')).toBe('SDA');
    // Other parts keep their BAT+ (the XIAO boards' battery pad).
    expect(currentPinName('xiao-esp32c6', 'BAT+')).toBe('BAT+');
  });

  it('renames gauge endpoints only', () => {
    const components = [
      { id: 'gauge', metadataId: 'max17048' },
      { id: 'lipo', metadataId: 'lipo-battery' },
    ];
    const wires = [
      { start: { componentId: 'lipo', pinName: '+' }, end: { componentId: 'gauge', pinName: 'BAT+' } },
      { start: { componentId: 'gauge', pinName: 'ALRT' }, end: { componentId: 'xiao', pinName: 'BAT+' } },
      { start: { componentId: 'gauge', pinName: 'SDA' }, end: { componentId: 'xiao', pinName: 'D4' } },
    ];
    expect(migrateLegacyPinNames(components, wires)).toBe(2);
    expect(wires[0]!.end.pinName).toBe('BAT');
    expect(wires[1]!.start.pinName).toBe('INT');
    expect(wires[1]!.end.pinName).toBe('BAT+');
    expect(wires[2]!.start.pinName).toBe('SDA');
  });
});
