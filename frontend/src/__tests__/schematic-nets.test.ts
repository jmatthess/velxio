import { describe, expect, it } from 'vitest';
import { schematicNets } from '../components/simulator/schematicNets';
import type { Wire } from '../types/wire';
import type { BoardInstance } from '../types/board';

function xiao(id: string): Pick<BoardInstance, 'id' | 'boardKind'> {
  return { id, boardKind: 'xiao-esp32c6' };
}

function wire(id: string, from: [string, string], to: [string, string]): Wire {
  return {
    id,
    start: { componentId: from[0], pinName: from[1], x: 0, y: 0 },
    end: { componentId: to[0], pinName: to[1], x: 0, y: 0 },
    color: '#000',
    waypoints: [],
  };
}

describe('schematic connections', () => {
  it('follows junctions and breadboard strips without crossing the centre gap', () => {
    const board = xiao('xiao');
    const parts = [
      { id: 'junction', metadataId: 'junction' },
      { id: 'breadboard', metadataId: 'breadboard' },
      { id: 'gauge', metadataId: 'max17048' },
    ];
    const wires = [
      wire('1', ['xiao', 'D9'], ['junction', 'J']),
      wire('2', ['junction', 'J'], ['breadboard', '18t.a']),
      wire('3', ['breadboard', '18t.b'], ['gauge', 'SDA']),
      wire('4', ['breadboard', '18b.f'], ['gauge', 'SCL']),
    ];
    const nets = schematicNets([board], parts, wires);
    expect(nets.get('xiao')?.get('D9')).toMatch(/ · SDA$/);
    expect(nets.get('xiao')?.get('D9')).toBe(nets.get('gauge')?.get('SDA'));
    expect(nets.get('gauge')?.get('SDA')).not.toBe(nets.get('gauge')?.get('SCL'));
    expect(nets.has('junction')).toBe(false);
    expect(nets.has('breadboard')).toBe(false);
    expect(schematicNets([board], parts, wires.reverse())).toEqual(nets);
  });

  it('joins known ground pads on one board and keeps unconnected supplies separate', () => {
    const boards = ['left', 'right'].map(xiao);
    const parts = ['gauge', 'strip'].map((id) => ({ id, metadataId: id }));
    const nets = schematicNets(boards, parts, [
      wire('1', ['left', 'GND'], ['gauge', 'GND']),
      wire('2', ['left', 'BAT-'], ['left', 'D1']),
      wire('3', ['right', 'GND'], ['strip', 'GND']),
      wire('4', ['left', '5V'], ['gauge', 'VIN']),
      wire('5', ['right', '5V'], ['strip', '5V']),
    ]);
    expect(nets.get('left')?.get('GND')).toBe(nets.get('left')?.get('BAT-'));
    expect(nets.get('left')?.get('GND')).not.toBe(nets.get('right')?.get('GND'));
    expect(nets.get('left')?.get('5V')).not.toBe(nets.get('right')?.get('5V'));
  });
});
