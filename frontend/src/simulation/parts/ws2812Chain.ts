/**
 * ws2812Chain.ts — where a chained WS2812 part gets its pixels from.
 *
 * A WS2812B keeps the first 24 bits of the stream it receives on DIN and
 * re-sends everything after them on DOUT. A part with N pixels therefore
 * consumes the first N pixels of its stream, and the part wired to its DOUT
 * sees the stream starting at pixel N. So a part whose DIN is wired to the
 * DOUT of another addressable part shows pixels [offset, offset + N) of the
 * stream on the board pin at the head of the chain, where offset is the total
 * pixel count of every part upstream of it.
 *
 * `resolveWs2812Feed` walks DIN -> upstream DOUT until a DIN reaches a board
 * pin (through the same PinTrace walk every part uses), adding up the pixel
 * counts on the way. A chain that never reaches a board pin (DIN wired to
 * nothing, to a part that is not addressable, or in a loop) resolves to null.
 *
 * Dependency-light (no store value import): the caller passes the state.
 */
import { traceDetailed, nodePins, type TraceState } from '../PinTrace';
import { stripPixelCount } from '../neopixelStrip';

/** The data-out pin of every addressable part, by metadataId. */
export const WS2812_DATA_OUT: Readonly<Record<string, string>> = {
  neopixel: 'DOUT',
  'led-ring': 'DOUT',
  'neopixel-matrix': 'DOUT',
  'neopixel-strip': 'DOUT',
};

function positiveInt(raw: unknown, fallback: number): number {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isFinite(n) || String(raw ?? '').trim() === '' || n < 1) return fallback;
  return Math.round(n);
}

/**
 * How many pixels of the stream an addressable part consumes, from its stored
 * properties (the element defaults when a property is absent). Null for a part
 * that is not addressable.
 */
export function ws2812PixelCount(
  metadataId: string | undefined,
  properties: Record<string, unknown> | undefined,
): number | null {
  const p = properties ?? {};
  switch (metadataId) {
    case 'neopixel':
      return 1;
    case 'led-ring':
      return positiveInt(p.pixels, 16);
    case 'neopixel-matrix':
      return positiveInt(p.rows, 8) * positiveInt(p.cols, 8);
    case 'neopixel-strip':
      return stripPixelCount(p.pixels);
    default:
      return null;
  }
}

export interface Ws2812Feed {
  /** The pin at the head of the chain, as traceDetailed answers it. */
  pin: number;
  /** Stream index of this part's first pixel. */
  offset: number;
}

/** Hard stop for a pathological chain; a real one is far shorter. */
const MAX_CHAIN = 256;

/**
 * The pin feeding `componentId`'s DIN and the stream offset of its first
 * pixel, or null when no board pin heads the chain.
 */
export function resolveWs2812Feed(state: TraceState, componentId: string): Ws2812Feed | null {
  if (!Array.isArray(state?.wires) || !Array.isArray(state?.components)) return null;
  const byId = new Map(state.components.map((c) => [c.id, c]));
  const visited = new Set<string>();
  let cur = componentId;
  let offset = 0;
  while (visited.size < MAX_CHAIN) {
    if (visited.has(cur)) return null; // a loop has no head
    visited.add(cur);
    const pin = traceDetailed(state, cur, 'DIN', 0).arduinoPin;
    if (pin !== null) return { pin, offset };
    const up = nodePins(state, cur, 'DIN').find(
      (p) =>
        p.componentId !== cur &&
        p.metadataId !== undefined &&
        WS2812_DATA_OUT[p.metadataId] === p.pinName,
    );
    if (!up) return null;
    const comp = byId.get(up.componentId);
    const n = ws2812PixelCount(comp?.metadataId, comp?.properties as Record<string, unknown>);
    if (n === null) return null;
    offset += n;
    cur = up.componentId;
  }
  return null;
}

/**
 * A string that changes whenever anything resolveWs2812Feed reads could give
 * a different answer, short of the wires: the addressable parts and their
 * pixel counts. Lets a chained part skip re-resolving on the many store
 * updates that touch neither (a pin state, a moved LED).
 */
export function ws2812ChainFingerprint(state: TraceState): string {
  if (!Array.isArray(state?.components)) return '';
  let out = '';
  for (const c of state.components) {
    const n = ws2812PixelCount(c.metadataId, c.properties as Record<string, unknown>);
    if (n !== null) out += `${c.id}:${n};`;
  }
  return out;
}
