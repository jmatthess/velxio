import { boardPinGroupFor } from '../../simulation/spice/boardPinGroups';
import { GROUND_PIN_RE } from '../../simulation/spice/NetlistBuilder';
import { UnionFind } from '../../simulation/spice/unionFind';
import type { BoardInstance } from '../../types/board';
import type { Wire } from '../../types/wire';
import { breadboardGroupKey, isBreadboard } from '../../utils/breadboardNets';
import { isJunction } from '../../utils/junction';

type Board = Pick<BoardInstance, 'id' | 'boardKind'>;
type Part = { id: string; metadataId: string };

/** Group real connections only. Simulation supply hints can merge unrelated nets. */
export function schematicNets(boards: Board[], parts: Part[], wires: Wire[]) {
  const nodes = new Map<string, { board?: Board; part?: Part }>();
  for (const board of boards) nodes.set(board.id, { board });
  for (const part of parts) {
    nodes.set(part.id, { part });
  }
  const uf = new UnionFind();
  const pins = new Map<string, Set<string>>();
  const key = (id: string, pin: string) => JSON.stringify([id, pin]);
  for (const wire of wires) {
    if (!nodes.has(wire.start.componentId) || !nodes.has(wire.end.componentId)) continue;
    for (const { componentId, pinName } of [wire.start, wire.end]) {
      let names = pins.get(componentId);
      if (!names) pins.set(componentId, (names = new Set()));
      names.add(pinName);
    }
    uf.union(
      key(wire.start.componentId, wire.start.pinName),
      key(wire.end.componentId, wire.end.pinName),
    );
  }

  const grounds = new Set<string>();
  for (const [id, names] of pins) {
    const { board, part } = nodes.get(id)!;
    const groundPins = board ? boardPinGroupFor(board.boardKind).gnd : [];
    const groupAnchors = new Map<string, string>();
    for (const name of names) {
      const pinKey = key(id, name);
      const ground = board && (groundPins.includes(name) || GROUND_PIN_RE.test(name));
      if (ground) grounds.add(pinKey);
      const group = ground ? 'ground' : part ? breadboardGroupKey(part.metadataId, name) : null;
      if (group === null) continue;
      const anchor = groupAnchors.get(group);
      if (anchor) uf.union(anchor, pinKey);
      else groupAnchors.set(group, pinKey);
    }
  }

  const groups = new Map<string, string[]>();
  const visible = new Map<string, Map<string, string>>();
  for (const id of [...pins.keys()].sort()) {
    const part = nodes.get(id)?.part;
    if (part && (isBreadboard(part.metadataId) || isJunction(part.metadataId))) continue;
    for (const name of [...pins.get(id)!].sort()) {
      const pinKey = key(id, name);
      const root = uf.root(pinKey);
      let members = groups.get(root);
      if (!members) groups.set(root, (members = []));
      members.push(pinKey);
    }
  }
  let number = 0;
  for (const members of groups.values()) {
    const net = `N${String(++number).padStart(2, '0')}`;
    const endpoints = members.map((member) => JSON.parse(member) as [string, string]);
    const hints = new Set(
      endpoints
        .map(([, pin]) => pin.toUpperCase())
        .filter((pin) => /^(SDA|SCL|DIN|DOUT|MISO|MOSI|SCK|5V|3V3|BAT\+)$/.test(pin)),
    );
    const hint = members.some((member) => grounds.has(member))
      ? 'GND'
      : hints.size === 1
        ? [...hints][0]
        : '';
    const label = hint ? `${net} · ${hint}` : net;
    for (const [id, pin] of endpoints) {
      let labels = visible.get(id);
      if (!labels) visible.set(id, (labels = new Map()));
      labels.set(pin, label);
    }
  }
  return visible;
}
