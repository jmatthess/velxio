import {
  routeAroundObstacles,
  type ObstacleRect,
  type WireSegment,
} from '../../utils/wireAutoRoute';

interface Point {
  x: number;
  y: number;
}
export interface SchematicPort extends Point {
  side: -1 | 1;
  net?: string;
}
interface Segment extends WireSegment {
  net: string;
}
const equal = (a: Point, b: Point) => a.x === b.x && a.y === b.y;
const between = (n: number, a: number, b: number) => n >= Math.min(a, b) && n <= Math.max(a, b);
const length = (a: Point, b: Point) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

function toSegments(points: Point[], net: string): Segment[] {
  const segments: Segment[] = [];
  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1];
    const b = points[index];
    if (equal(a, b)) continue;
    const prior = segments.at(-1);
    if (prior && ((prior.a.x === a.x && a.x === b.x) || (prior.a.y === a.y && a.y === b.y))) {
      prior.b = b;
      if (equal(prior.a, b)) segments.pop();
    } else {
      segments.push({ a, b, net });
    }
  }
  return segments;
}

function contact(a: Segment, b: Segment) {
  const horizontal = a.a.y === a.b.y ? a : b;
  const vertical = a.a.y === a.b.y ? b : a;
  if (horizontal.a.y !== horizontal.b.y || vertical.a.x !== vertical.b.x) return;
  const point = { x: vertical.a.x, y: horizontal.a.y };
  if (
    between(point.x, horizontal.a.x, horizontal.b.x) &&
    between(point.y, vertical.a.y, vertical.b.y)
  )
    return point;
}

function conflicts(a: Segment, b: Segment): boolean {
  if (a.net === b.net) return false;
  if (a.a.y === a.b.y && b.a.y === b.b.y) {
    return (
      a.a.y === b.a.y &&
      Math.max(Math.min(a.a.x, a.b.x), Math.min(b.a.x, b.b.x)) <=
        Math.min(Math.max(a.a.x, a.b.x), Math.max(b.a.x, b.b.x))
    );
  }
  if (a.a.x === a.b.x && b.a.x === b.b.x) {
    return (
      a.a.x === b.a.x &&
      Math.max(Math.min(a.a.y, a.b.y), Math.min(b.a.y, b.b.y)) <=
        Math.min(Math.max(a.a.y, a.b.y), Math.max(b.a.y, b.b.y))
    );
  }
  const point = contact(a, b);
  return !!point && [a.a, a.b, b.a, b.b].some((end) => equal(end, point));
}

function hitsPart({ a, b }: Segment, { x, y, w, h }: ObstacleRect) {
  if (a.x === b.x)
    return a.x > x && a.x < x + w && Math.min(a.y, b.y) < y + h && Math.max(a.y, b.y) > y;
  return a.y > y && a.y < y + h && Math.min(a.x, b.x) < x + w && Math.max(a.x, b.x) > x;
}

function route(a: SchematicPort, b: SchematicPort, rects: ObstacleRect[], occupied: Segment[]) {
  const net = a.net!;
  const middleY = (a.y + b.y) / 2;
  const horizontalLanes = [...new Set(rects.flatMap(({ y, h }) => [y - 10, y + h + 10]))].sort(
    (y1, y2) => Math.abs(y1 - middleY) - Math.abs(y2 - middleY),
  );
  for (const [leave, arrive] of [
    [14, 14],
    [22, 14],
    [14, 22],
    [22, 22],
    [30, 14],
    [14, 30],
    [30, 30],
    [38, 22],
    [22, 38],
    [10, 14],
    [14, 10],
    [10, 22],
    [22, 10],
  ]) {
    const from = { x: a.x + leave * a.side, y: a.y };
    const to = { x: b.x + arrive * b.side, y: b.y };
    const routed = routeAroundObstacles(
      from,
      to,
      rects,
      occupied.filter((segment) => segment.net !== net),
    );
    const elbows = [[{ x: to.x, y: from.y }], [{ x: from.x, y: to.y }]];
    const detours = horizontalLanes.map((y) => [
      { x: from.x, y },
      { x: to.x, y },
    ]);
    for (const turns of [...(routed ? [routed] : []), ...elbows, ...detours]) {
      const segments = toSegments([a, from, ...turns, to, b], net);
      if (
        segments.every(
          (segment) =>
            rects.every((rect) => !hitsPart(segment, rect)) &&
            occupied.every((wire) => !conflicts(segment, wire)),
        )
      )
        return segments;
    }
  }
}

export function routeSchematic(ports: SchematicPort[], rects: ObstacleRect[]) {
  const netPorts = new Map<string, SchematicPort[]>();
  for (const port of ports) {
    if (!port.net) continue;
    const group = netPorts.get(port.net) ?? [];
    group.push(port);
    netPorts.set(port.net, group);
  }
  const groundMarks = ports
    .filter((port) => port.net?.endsWith(' · GND'))
    .map(({ x, y, side }) => ({
      x: Math.min(x, x + 19 * side),
      y: y - 1,
      w: 19,
      h: 17,
    }));
  const obstacles = [...rects, ...groundMarks];
  const reserved = ports.flatMap((port) =>
    !port.net || port.net.endsWith(' · GND')
      ? []
      : toSegments([port, { x: port.x + 12 * port.side, y: port.y }], port.net),
  );
  function run(order: [string, SchematicPort[]][]) {
    const segments: Segment[] = [];
    const fallback = new Set<string>();
    for (const [net, members] of order) {
      if (net.endsWith(' · GND')) continue;
      if (members.length === 1) {
        fallback.add(net);
        continue;
      }
      const tree: Segment[] = [];
      const connected = [members[0]];
      const pending = members.slice(1);
      while (pending.length) {
        const links = pending.flatMap((end) =>
          connected.map((start) => ({ start, end, distance: length(start, end) })),
        );
        links.sort((a, b) => a.distance - b.distance);
        let found = false;
        for (const { start, end } of links) {
          const branch = route(start, end, obstacles, [...reserved, ...segments, ...tree]);
          if (!branch) continue;
          connected.push(end);
          pending.splice(pending.indexOf(end), 1);
          tree.push(...branch);
          found = true;
          break;
        }
        if (!found) break;
      }
      if (pending.length) fallback.add(net);
      else segments.push(...tree);
    }
    return { segments, fallback };
  }
  let order = [...netPorts];
  let best = run(order);
  // Give blocked nets first choice of lanes on a second pass. Keep the drawing
  // with the most fully routed nets, leaving matching labels for the rest.
  for (let attempt = 0; attempt < 2 && order.length <= 40; attempt++) {
    const blocked = order.filter(([net, members]) => best.fallback.has(net) && members.length > 1);
    if (!blocked.length) break;
    const blockedIds = new Set(blocked.map(([net]) => net));
    order = [...blocked, ...order.filter(([net]) => !blockedIds.has(net))];
    const candidate = run(order);
    if (candidate.fallback.size >= best.fallback.size) break;
    best = candidate;
  }
  const { segments, fallback } = best;
  const crossings = new Map<string, Point>();
  const joins = new Map<string, Point>();
  for (const [i, a] of segments.entries()) {
    for (let j = 0; j < i; j++) {
      const b = segments[j];
      const point = contact(a, b);
      if (!point) continue;
      const key = `${point.x},${point.y}`;
      const count = [a.a, a.b, b.a, b.b].filter((end) => equal(end, point)).length;
      if (a.net !== b.net) crossings.set(key, point);
      else if (count < 2) joins.set(key, point);
    }
  }
  return { segments, crossings: [...crossings.values()], joins: [...joins.values()], fallback };
}
