/**
 * Same-board nets: wires that join two or more pads of ONE board and nothing
 * else (c6-loopback contract, items 1-2).
 *
 * A jumper from D0 to D1 used to be relayed by the tab: worker -> websocket ->
 * Interconnect -> `set_pin` -> worker. In guest time that round trip is far
 * longer than a sketch's settle delay, so `digitalWrite(D0, v);
 * delayMicroseconds(50); digitalRead(D1)` read the previous level about half
 * the time, and a UART1 TX->RX jumper never delivered a byte. For a board whose
 * firmware runs in a QEMU worker the tab now sends these nets to the worker
 * (`board_nets`), which relays them synchronously in guest time, and the
 * Interconnect stops relaying the wires itself, so nothing is driven twice.
 *
 * A net qualifies when every endpoint on it is either a GPIO pad of the board
 * or a passive conductor: a wire junction, or a breadboard strip / any part
 * with registered internal nets (breadboardNets.ts). Another part anywhere on
 * the net (an LED, a button, a module), a power or ground pin, or another
 * board's pin disqualifies it: those nets stay with the circuit and the
 * Interconnect, exactly as before.
 *
 * Pure: the caller passes the wires, a component-id -> metadataId lookup and
 * the board's pin mapping, so it is unit-testable without the store.
 */

import { breadboardGroupKey, hasInternalNets, isWiringOnly } from '../utils/breadboardNets';
import { isJunction } from '../utils/junction';

export interface SameBoardNetEndpoint {
  componentId: string;
  pinName: string;
}

export interface SameBoardNetWire {
  start: SameBoardNetEndpoint;
  end: SameBoardNetEndpoint;
}

export interface SameBoardNetInput {
  boardId: string;
  wires: readonly SameBoardNetWire[];
  /** metadataId of a component on the canvas, undefined for anything else
   *  (another board, an unknown id). */
  partOf: (componentId: string) => string | undefined;
  /** The board's pin name -> GPIO, null or negative for power/unknown. */
  pinToNumber: (pinName: string) => number | null;
}

/**
 * The board's same-board nets, each a sorted list of two or more distinct
 * GPIOs, the list sorted by first GPIO. Empty when there are none.
 */
export function sameBoardNets(input: SameBoardNetInput): number[][] {
  const { boardId, wires, partOf, pinToNumber } = input;
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let y = x;
    while (parent.get(y) !== r) {
      const n = parent.get(y)!;
      parent.set(y, r);
      y = n;
    }
    return r;
  };
  const add = (x: string): void => {
    if (!parent.has(x)) parent.set(x, x);
  };
  const union = (a: string, b: string): void => {
    add(a);
    add(b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  // What each endpoint is: a GPIO of this board, a passive node, or foreign.
  type Kind = { gpio: number } | { passive: true } | { foreign: true };
  const kinds = new Map<string, Kind>();
  const keyOf = (ep: SameBoardNetEndpoint): string => {
    if (ep.componentId === boardId) {
      const key = `b::${ep.pinName}`;
      if (!kinds.has(key)) {
        const n = pinToNumber(ep.pinName);
        kinds.set(key, n !== null && n >= 0 ? { gpio: n } : { foreign: true });
      }
      return key;
    }
    const meta = partOf(ep.componentId);
    if (meta !== undefined && isJunction(meta)) {
      const key = `j::${ep.componentId}`;
      kinds.set(key, { passive: true });
      return key;
    }
    const group = meta !== undefined && hasInternalNets(meta) ? breadboardGroupKey(meta, ep.pinName) : null;
    if (group) {
      const key = `g::${ep.componentId}::${group}`;
      kinds.set(key, { passive: true });
      return key;
    }
    // An ungrouped pin of pure wiring is still a passive junction; an
    // ungrouped pin of a real part (a gauge's SDA) is that part's own pin.
    if (meta !== undefined && isWiringOnly(meta)) {
      const key = `p::${ep.componentId}::${ep.pinName}`;
      kinds.set(key, { passive: true });
      return key;
    }
    const key = `x::${ep.componentId}::${ep.pinName}`;
    kinds.set(key, { foreign: true });
    return key;
  };

  for (const w of wires) union(keyOf(w.start), keyOf(w.end));

  const nets = new Map<string, { gpios: Set<number>; ok: boolean }>();
  for (const key of parent.keys()) {
    const root = find(key);
    let net = nets.get(root);
    if (!net) nets.set(root, (net = { gpios: new Set(), ok: true }));
    const k = kinds.get(key)!;
    if ('gpio' in k) net.gpios.add(k.gpio);
    else if ('foreign' in k) net.ok = false;
  }
  const out: number[][] = [];
  for (const net of nets.values()) {
    if (!net.ok || net.gpios.size < 2) continue;
    out.push(Array.from(net.gpios).sort((a, b) => a - b));
  }
  return out.sort((a, b) => a[0] - b[0]);
}

/** Do `a` and `b` sit in one of `nets`? */
export function inSameNet(nets: readonly number[][], a: number, b: number): boolean {
  return nets.some((n) => n.includes(a) && n.includes(b));
}

/** Stable text form, to tell whether the nets changed. */
export function netsSignature(nets: readonly number[][]): string {
  return nets.map((n) => n.join(',')).join(';');
}
