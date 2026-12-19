// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { useSimulatorStore, type Component } from '../store/useSimulatorStore';
import type { BoardInstance } from '../types/board';
import type { Wire } from '../types/wire';

const original = useSimulatorStore.getState();
const part = (id: string, metadataId: string, x = 0): Component =>
  ({ id, metadataId, x, y: 0, properties: {} });
const board = (id: string, boardKind: BoardInstance['boardKind']): BoardInstance =>
  ({ ...original.boards[0], id, boardKind, x: 100, y: 100 });
const wire = (id: string, from: string, fromPin: string, to: string, toPin: string): Wire =>
  ({
    id,
    start: { componentId: from, pinName: fromPin, x: 0, y: 0 },
    end: { componentId: to, pinName: toPin, x: 0, y: 0 },
    waypoints: [{ x: 50, y: 40 }],
    color: '#cc0000',
  });
const openProject = (boards: BoardInstance[], components: Component[], wires: Wire[]) =>
  useSimulatorStore.setState({ boards, components, wires, history: [], historyIndex: -1 });

afterEach(() => useSimulatorStore.setState(original));

it('replaces a strip and reconnects matching peers across DataLens projects in one undo step', () => {
  const strip = part('led-strip', 'neopixel-strip', 500);
  const boost = part('boost', 'boost-converter', 600);
  const resistor = part('r-din', 'resistor', 400);
  const capacitor = part('c-strip', 'capacitor-electrolytic', 350);
  const missing = part('other-strip', 'neopixel-strip', 700);
  const s3 = board('xiao-esp32-s3', 'xiao-esp32-s3');
  const c6 = board('xiao-esp32c6', 'xiao-esp32c6');
  openProject([s3], [strip, boost, resistor, capacitor, missing], [
    wire('boost-5v', boost.id, 'VOUT+', strip.id, '5V'),
    wire('boost-gnd', boost.id, 'VOUT-', strip.id, 'GND'),
    wire('board-ground', strip.id, 'GND', s3.id, 'GND'),
    wire('data', strip.id, 'DIN', resistor.id, '2'),
    wire('cap', capacitor.id, '+', strip.id, '5V'),
    wire('chain', strip.id, 'DOUT', missing.id, 'DIN'),
  ]);
  const store = useSimulatorStore.getState();
  store.copyComponents([strip.id]);
  // The VS Code host passes clipboard contents through a serializable message.
  const clipboard = JSON.parse(JSON.stringify(useSimulatorStore.getState().canvasClipboard));
  const existing = wire('d1', c6.id, 'D1', resistor.id, '1');
  openProject([c6], [boost, resistor, capacitor, { ...missing, metadataId: 'resistor' }], [existing]);
  useSimulatorStore.setState({ canvasClipboard: clipboard });
  expect(store.pasteClipboard(undefined, true)).toEqual({ kind: 'components', ids: [strip.id] });
  const restored = useSimulatorStore.getState().wires.slice(1);
  expect(restored.map((w) => {
    const [local, peer] = w.start.componentId === strip.id ? [w.start, w.end] : [w.end, w.start];
    return [local.pinName, peer.componentId, peer.pinName];
  })).toEqual([
    ['5V', boost.id, 'VOUT+'],
    ['GND', boost.id, 'VOUT-'],
    ['GND', c6.id, 'GND'],
    ['DIN', resistor.id, '2'],
    ['5V', capacitor.id, '+'],
  ]);
  expect(restored.every((w) => w.autoRouted && w.waypoints.length === 0)).toBe(true);
  store.undo();
  expect(useSimulatorStore.getState().components.some((c) => c.id === strip.id)).toBe(false);
  expect(useSimulatorStore.getState().wires).toEqual([existing]);
  store.redo();
  expect(useSimulatorStore.getState().wires).toEqual([existing, ...restored]);
});

it('reconnects separately pasted parts and leaves duplicate parts unwired', () => {
  const strip = part('led-strip', 'neopixel-strip');
  const boost = part('boost', 'boost-converter', 100);
  const connection = wire('supply', boost.id, 'VOUT+', strip.id, '5V');
  const store = useSimulatorStore.getState();
  openProject([], [strip, boost], [connection]);
  store.copyComponents([boost.id]);
  const boostClipboard = useSimulatorStore.getState().canvasClipboard;
  store.copyComponents([strip.id]);
  const stripClipboard = useSimulatorStore.getState().canvasClipboard;

  openProject([], [], []);
  useSimulatorStore.setState({ canvasClipboard: boostClipboard });
  store.pasteClipboard(undefined, true);
  expect(useSimulatorStore.getState().wires).toEqual([]);
  useSimulatorStore.setState({ canvasClipboard: stripClipboard });
  store.pasteClipboard(undefined, true);
  expect(useSimulatorStore.getState().wires[0].start.componentId).toBe(boost.id);
  expect(store.pasteClipboard()).toMatchObject({ kind: 'components', ids: [expect.not.stringMatching(/^led-strip$/)] });
  expect(useSimulatorStore.getState().wires).toHaveLength(1);
});

it('preserves layout and remaps both ends of a copied group when pasting across projects', () => {
  const strip = part('led-strip', 'neopixel-strip');
  const boost = part('boost', 'boost-converter', 100);
  const existing = part('boost', 'resistor', 60);
  const connection = wire('power', boost.id, 'VOUT+', strip.id, '5V');
  const store = useSimulatorStore.getState();
  openProject([], [strip, boost], [connection]);
  store.copyComponents([boost.id, strip.id]);
  openProject([], [existing], []);
  const pasted = store.pasteClipboard(undefined, true);
  if (pasted?.kind !== 'components') throw new Error('Expected a component group');
  const { components, wires } = useSimulatorStore.getState();
  const [newStrip, newBoost] = components.slice(1);
  expect(pasted.ids).toEqual([newStrip.id, newBoost.id]);
  expect(newStrip.id).toBe(strip.id);
  expect(newBoost.id).not.toBe(existing.id);
  expect(newBoost.x - newStrip.x).toBe(boost.x - strip.x);
  expect(wires).toHaveLength(1);
  expect(wires[0].start.componentId).toBe(newBoost.id);
  expect(wires[0].end.componentId).toBe(newStrip.id);
  store.undo();
  expect(useSimulatorStore.getState().components).toEqual([existing]);
  expect(useSimulatorStore.getState().wires).toEqual([]);
});
