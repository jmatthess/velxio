import { describe, expect, it } from 'vitest';
import { routeSchematic, type SchematicPort } from '../components/simulator/routeSchematic';

const pin = (net: string, x: number, y: number, side: -1 | 1): SchematicPort => ({
  net,
  x,
  y,
  side,
});

describe('schematic routing', () => {
  it('routes around module bodies and marks independent crossings', () => {
    const left = { x: 0, y: 10, w: 90, h: 160 };
    const right = { x: 420, y: 10, w: 90, h: 160 };
    const middle = { x: 200, y: 50, w: 100, h: 60 };
    const ports = [
      pin('N01', 90, 60, 1),
      pin('N01', 420, 130, -1),
      pin('N02', 90, 130, 1),
      pin('N02', 420, 60, -1),
    ];
    const result = routeSchematic(ports, [left, middle, right]);
    expect(result.fallback.size).toBe(0);
    expect(result.crossings.length).toBeGreaterThan(0);
    expect(result.joins).toHaveLength(0);
    for (const { a, b } of result.segments) {
      const horizontal = a.y === b.y;
      expect(horizontal || a.x === b.x).toBe(true);
      if (horizontal && a.y > middle.y && a.y < middle.y + middle.h) {
        expect(Math.max(a.x, b.x) <= middle.x || Math.min(a.x, b.x) >= middle.x + middle.w).toBe(
          true,
        );
      }
      if (!horizontal && a.x > middle.x && a.x < middle.x + middle.w) {
        expect(Math.max(a.y, b.y) <= middle.y || Math.min(a.y, b.y) >= middle.y + middle.h).toBe(
          true,
        );
      }
    }
    for (const port of ports) {
      expect(
        result.segments.some(
          ({ a, b, net }) =>
            net === port.net && [a, b].some((point) => point.x === port.x && point.y === port.y),
        ),
      ).toBe(true);
    }
  });

  it('shows a local ground symbol in place of routing ground around the sheet', () => {
    const result = routeSchematic([pin('N01 · GND', 30, 25, 1), pin('N01 · GND', 90, 45, -1)], []);
    expect(result.segments).toHaveLength(0);
    expect(result.fallback.size).toBe(0);
  });
});
