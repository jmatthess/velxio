// @vitest-environment jsdom
// The XIAO ESP32-S3's underside LiPo pads, as the XIAO ESP32-C6's.
import { describe, it, expect } from 'vitest';
import '../components/velxio-components/Esp32Element';
import { boardPinToNumber } from '../utils/boardPinMapping';
import { railOf } from '../simulation/buses/storeResolver';

const KIND = 'xiao-esp32-s3';

function render(kind: string): HTMLElement {
  const el = document.createElement('velxio-esp32');
  el.setAttribute('board-kind', kind);
  document.body.appendChild(el);
  return el;
}

describe('XIAO ESP32-S3 battery pads', () => {
  it('pinInfo carries BAT+ and BAT- beside the edge pads, inside the board', () => {
    const el = render(KIND);
    const info = (el as unknown as { pinInfo: Array<{ name: string; x: number; y: number }> }).pinInfo;
    el.remove();
    const names = info.map((p) => p.name);
    for (const pad of ['D0', 'D10', '3V3', 'GND', '5V', 'BAT+', 'BAT-']) expect(names).toContain(pad);
    for (const p of info.filter((q) => q.name.startsWith('BAT'))) {
      expect(p.x).toBeGreaterThan(0);
      expect(p.x).toBeLessThan(91);
      expect(p.y).toBeGreaterThan(0);
      expect(p.y).toBeLessThan(117);
    }
  });

  it('draws both pads; BAT- is ground, BAT+ supply; neither is a GPIO', () => {
    const el = render(KIND);
    const drawn = [...el.shadowRoot!.querySelectorAll('[data-pad]')].map((d) => d.getAttribute('data-pad'));
    el.remove();
    expect(drawn).toEqual(['GND.2', 'MTMS', 'MTDI', 'MTDO', 'MTCK', 'EN', 'BAT+', 'BAT-']);
    expect(railOf('BAT-')).toBe('gnd');
    expect(railOf('BAT+')).toBe('vcc');
    expect(boardPinToNumber(KIND, 'BAT+')).toBe(-1);
    expect(boardPinToNumber(KIND, 'BAT-')).toBe(-1);
  });

  it('the underside test pads: JTAG pads are GPIO39-42, GND.2 is ground, EN is no GPIO', () => {
    const el = render(KIND);
    const info = (el as unknown as { pinInfo: Array<{ name: string; x: number; y: number }> }).pinInfo;
    el.remove();
    const names = info.map((p) => p.name);
    for (const pad of ['GND.2', 'MTMS', 'MTDI', 'MTDO', 'MTCK', 'EN']) expect(names).toContain(pad);
    expect(new Set(names).size).toBe(names.length);
    expect(boardPinToNumber(KIND, 'MTCK')).toBe(39);
    expect(boardPinToNumber(KIND, 'MTDO')).toBe(40);
    expect(boardPinToNumber(KIND, 'MTDI')).toBe(41);
    expect(boardPinToNumber(KIND, 'MTMS')).toBe(42);
    expect(boardPinToNumber(KIND, 'EN')).toBe(-1);
    expect(boardPinToNumber(KIND, 'GND.2')).toBe(-1);
    expect(railOf('GND.2')).toBe('gnd');
    expect(railOf('EN')).toBeNull();
  });

  it('the XIAO ESP32-C3, which shares the S3 edge pads, still has none', () => {
    const el = render('xiao-esp32-c3');
    expect(el.shadowRoot!.querySelectorAll('[data-pad]').length).toBe(0);
    const names = (el as unknown as { pinInfo: Array<{ name: string }> }).pinInfo.map((p) => p.name);
    el.remove();
    expect(names).not.toContain('BAT+');
  });
});
