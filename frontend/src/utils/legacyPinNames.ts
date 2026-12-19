/**
 * Pin renames for parts whose pins were renamed after projects were saved
 * with the old names. The .vlx loader (vlxFile.ts) runs every loaded project
 * through `migrateLegacyPinNames`, so a wire saved against an old name lands
 * on the pin that replaced it instead of dangling.
 *
 *  - `max17048` (Adafruit #5580): the pins took the board's silk names. The
 *    header's BAT+ is gone; the battery is the BAT pad of the JP2 pair (the
 *    same VBAT net), ALRT is INT and QSTRT is QStart.
 */

export const LEGACY_PIN_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  max17048: { 'BAT+': 'BAT', ALRT: 'INT', QSTRT: 'QStart' },
};

interface EndpointLike {
  componentId?: unknown;
  pinName?: unknown;
}

interface WireLike {
  start?: EndpointLike;
  end?: EndpointLike;
}

/** The current name for a pin of a part, or the name itself when it was never renamed. */
export function currentPinName(metadataId: string, pinName: string): string {
  return LEGACY_PIN_NAMES[metadataId]?.[pinName] ?? pinName;
}

/**
 * Rename, in place, every wire endpoint that names an old pin of a part
 * listed in LEGACY_PIN_NAMES. Returns the number of endpoints renamed.
 * Wire coordinates are left alone: the canvas recomputes them from the
 * part's pinInfo once it renders.
 */
export function migrateLegacyPinNames(
  components: ReadonlyArray<{ id?: unknown; metadataId?: unknown }>,
  wires: ReadonlyArray<WireLike>,
): number {
  const metaOf = new Map<string, string>();
  for (const c of components) {
    if (typeof c?.id === 'string' && typeof c.metadataId === 'string' && LEGACY_PIN_NAMES[c.metadataId]) {
      metaOf.set(c.id, c.metadataId);
    }
  }
  if (metaOf.size === 0) return 0;
  let renamed = 0;
  for (const w of wires) {
    for (const ep of [w?.start, w?.end]) {
      if (!ep || typeof ep.componentId !== 'string' || typeof ep.pinName !== 'string') continue;
      const meta = metaOf.get(ep.componentId);
      if (!meta) continue;
      const next = currentPinName(meta, ep.pinName);
      if (next !== ep.pinName) {
        ep.pinName = next;
        renamed++;
      }
    }
  }
  return renamed;
}
