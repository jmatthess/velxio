// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SimulatorCanvas } from '../components/simulator/SimulatorCanvas';
import { ComponentRegistry } from '../services/ComponentRegistry';
import { useSimulatorStore } from '../store/useSimulatorStore';

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const registry = ComponentRegistry.getInstance();
  vi.spyOn(registry, 'load').mockResolvedValue(undefined);
  registry.mergeComponents([{
    id: 'resistor',
    tagName: 'wokwi-resistor',
    name: 'Resistor',
    category: 'passive',
    description: '',
    thumbnail: '',
    properties: [],
    pinCount: 2,
    tags: [],
    defaultValues: {},
  }]);
  useSimulatorStore.getState().setComponents([
    { id: 'r1', metadataId: 'resistor', x: 100, y: 100, properties: { rotation: 0 } },
  ]);
  useSimulatorStore.getState().setWires([]);
  useSimulatorStore.setState({ canvasClipboard: null });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(SimulatorCanvas)));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mouse(target: Element, type: string, options: MouseEventInit = {}) {
  act(() => {
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, ...options }));
  });
}

function selectWithCtrl(part: Element) {
  for (const type of ['mousedown', 'mouseup', 'click']) mouse(part, type, { ctrlKey: true });
}

it('keeps a part selected after a click and clears selection on a background click', () => {
  const part = host.querySelector('.dynamic-component-wrapper')!;
  mouse(part, 'mousedown');
  mouse(part, 'mouseup');
  mouse(part, 'click');
  expect(part.classList.contains('velxio-ants')).toBe(true);

  const canvas = host.querySelector('.canvas-content')!;
  mouse(canvas, 'mousedown');
  mouse(canvas, 'mouseup');
  mouse(canvas, 'click');
  expect(part.classList.contains('velxio-ants')).toBe(false);
});

it('rotates a selected part another quarter turn on each R press', () => {
  const part = host.querySelector('.dynamic-component-wrapper')!;
  mouse(part, 'mousedown');
  mouse(part, 'mouseup');
  mouse(part, 'click');
  for (const angle of [90, 180, 270, 0]) {
    act(() => {
      part.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    expect(useSimulatorStore.getState().components[0].properties.rotation).toBe(angle);
  }

  act(() => useSimulatorStore.getState().undo());
  expect(useSimulatorStore.getState().components[0].properties.rotation).toBe(270);
});

it('Ctrl-click toggles multiple parts and Shift chooses wired paste', () => {
  const store = useSimulatorStore.getState();
  act(() => {
    store.setComponents([
      ...store.components,
      { id: 'r2', metadataId: 'resistor', x: 200, y: 140, properties: { rotation: 0 } },
    ]);
    store.setWires([{
      id: 'original',
      start: { componentId: 'r1', pinName: '2', x: 130, y: 100 },
      end: { componentId: 'r2', pinName: '1', x: 200, y: 140 },
      waypoints: [],
      color: '#000000',
    }]);
  });
  const [first, second] = host.querySelectorAll('.dynamic-component-wrapper');
  selectWithCtrl(first);
  selectWithCtrl(second);
  expect(host.querySelectorAll('.velxio-ants')).toHaveLength(2);
  selectWithCtrl(first);
  expect(first.classList.contains('velxio-ants')).toBe(false);
  expect(second.classList.contains('velxio-ants')).toBe(true);
  selectWithCtrl(first);

  const canvas = host.querySelector('.canvas-content')!;
  const matches = canvas.matches.bind(canvas);
  vi.spyOn(canvas, 'matches').mockImplementation((selector) => selector === ':hover' || matches(selector));
  const shortcut = (key: string, shiftKey = false) => act(() => {
    canvas.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ctrlKey: true, shiftKey }));
  });
  shortcut('c');
  shortcut('v');
  expect(useSimulatorStore.getState().components).toHaveLength(4);
  expect(useSimulatorStore.getState().wires).toHaveLength(1);
  act(() => store.undo());

  act(() => store.setSelectedWire('original'));
  shortcut('V', true);
  const { components, wires } = useSimulatorStore.getState();
  expect(useSimulatorStore.getState().selectedWireId).toBeNull();
  expect(components).toHaveLength(4);
  expect(wires).toHaveLength(2);
  expect(wires[1].start.componentId).toBe(components[2].id);
  expect(wires[1].end.componentId).toBe(components[3].id);
  expect(components[3].x - components[2].x).toBe(100);
});

function setupGroup() {
  const store = useSimulatorStore.getState();
  act(() => {
    store.setComponents([
      ...store.components,
      { id: 'r2', metadataId: 'resistor', x: 200, y: 140, properties: {} },
      { id: 'r3', metadataId: 'resistor', x: 300, y: 180, properties: {} },
      { id: 'r4', metadataId: 'resistor', x: 360, y: 180, properties: {} },
    ]);
    store.setWires([
      {
        id: 'inside',
        start: { componentId: 'r1', pinName: '2', x: 130, y: 100 },
        end: { componentId: 'r2', pinName: '1', x: 200, y: 140 },
        waypoints: [{ x: 170, y: 100 }, { x: 170, y: 140 }],
        color: '#000000',
      },
      {
        id: 'outside',
        start: { componentId: 'r2', pinName: '2', x: 230, y: 140 },
        end: { componentId: 'r3', pinName: '1', x: 300, y: 180 },
        waypoints: [{ x: 260, y: 140 }],
        color: '#000000',
      },
      {
        id: 'unrelated',
        start: { componentId: 'r3', pinName: '2', x: 330, y: 180 },
        end: { componentId: 'r4', pinName: '1', x: 360, y: 180 },
        waypoints: [],
        color: '#000000',
      },
    ]);
  });
  const [first, second] = host.querySelectorAll('.dynamic-component-wrapper');
  selectWithCtrl(first);
  selectWithCtrl(second);
  expect(host.querySelectorAll('.velxio-ants')).toHaveLength(2);
  return { first, canvas: host.querySelector('.canvas-content')! };
}

it('drags the selected group and internal wire bends together in one undoable move', () => {
  const { first, canvas } = setupGroup();
  const positions = () => useSimulatorStore.getState().components.map(({ x, y }) => ({ x, y }));
  const waypoints = () => useSimulatorStore.getState().wires.map((wire) => wire.waypoints);
  const initial = positions();
  const initialWaypoints = waypoints();
  mouse(first, 'mousedown', { clientX: 120, clientY: 100 });
  mouse(canvas, 'mousemove', { clientX: 140, clientY: 130 });
  expect(useSimulatorStore.getState().groupMoveInProgress).toBe(true);
  mouse(canvas, 'mousemove', { clientX: 160, clientY: 145 });
  mouse(canvas, 'mouseup', { clientX: 160, clientY: 145 });
  const moved = positions();
  const dx = moved[0].x - initial[0].x;
  const dy = moved[0].y - initial[0].y;
  expect(dx).toBeGreaterThan(0);
  expect(dy).toBeGreaterThan(0);
  expect(moved[1].x - initial[1].x).toBeCloseTo(dx);
  expect(moved[1].y - initial[1].y).toBeCloseTo(dy);
  expect(moved.slice(2)).toEqual(initial.slice(2));
  expect(waypoints()[0][0].x).toBeCloseTo(initialWaypoints[0][0].x + dx);
  expect(waypoints()[0][0].y).toBeCloseTo(initialWaypoints[0][0].y + dy);
  expect(waypoints().slice(1)).toEqual(initialWaypoints.slice(1));
  expect(host.querySelectorAll('.velxio-ants')).toHaveLength(2);
  const store = useSimulatorStore.getState();
  expect(store.groupMoveInProgress).toBe(false);
  expect(store.history).toHaveLength(1);
  act(() => store.undo());
  expect(positions()).toEqual(initial);
  expect(waypoints()[0][0].x).toBeCloseTo(initialWaypoints[0][0].x);
  expect(waypoints()[0][0].y).toBeCloseTo(initialWaypoints[0][0].y);
  act(() => store.redo());
  expect(positions()).toEqual(moved);
});

it('deletes the selected group and attached wires in one undoable action', () => {
  const { canvas } = setupGroup();
  act(() => canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })));
  const store = useSimulatorStore.getState();
  expect(store.components.map((part) => part.id)).toEqual(['r3', 'r4']);
  expect(store.wires.map((wire) => wire.id)).toEqual(['unrelated']);
  expect(store.history).toHaveLength(1);
  act(() => store.undo());
  expect(useSimulatorStore.getState().components.map((part) => part.id)).toEqual(['r1', 'r2', 'r3', 'r4']);
  expect(useSimulatorStore.getState().wires.map((wire) => wire.id)).toEqual(['inside', 'outside', 'unrelated']);
  act(() => store.redo());
  expect(useSimulatorStore.getState().components.map((part) => part.id)).toEqual(['r3', 'r4']);
  expect(useSimulatorStore.getState().wires.map((wire) => wire.id)).toEqual(['unrelated']);
});
