/**
 * The private overlay used to supply `xiao-esp32c6`; OSS now owns it. An
 * overlay def with the same kind must not overwrite the OSS label/FQBN, show
 * up in the pro list (no second picker card or React key) or take over rendering.
 */
import { describe, it, expect } from 'vitest';
import { registerProBoards, listProBoards } from '../lib/proBoardRegistry';
import { BOARD_KIND_LABELS, BOARD_KIND_FQBN, BOARD_SUPPORTS_MICROPYTHON, isOssBoardKind } from '../types/board';
import { buildStarterSections } from '../components/editor/NewProjectDialog';

describe('overlay board with an OSS-owned kind', () => {
  it('cannot overwrite the OSS label, FQBN or language sets', () => {
    registerProBoards([
      {
        kind: 'xiao-esp32c6',
        label: 'Overlay XIAO C6',
        fqbn: 'esp32:esp32:overlay',
        description: 'overlay copy',
        tag: 'velxio-overlay-xiao-c6',
        size: { w: 1, h: 1 },
        supportsMicroPython: true,
        esp32Family: 'esp32-c6',
      },
    ]);
    expect(isOssBoardKind('xiao-esp32c6')).toBe(true);
    expect(BOARD_KIND_LABELS['xiao-esp32c6']).toBe('Seeed XIAO ESP32-C6');
    expect(BOARD_KIND_FQBN['xiao-esp32c6']).toBe('esp32:esp32:XIAO_ESP32C6');
    expect(BOARD_SUPPORTS_MICROPYTHON.has('xiao-esp32c6')).toBe(true); // OSS-owned, not the overlay's flag
  });

  it('the starter dialog lists the board exactly once', () => {
    const kinds = buildStarterSections(listProBoards())
      .flatMap((s) => s.entries)
      .map((e) => e.kind)
      .filter((k) => k === 'xiao-esp32c6');
    expect(kinds).toHaveLength(1);
  });
});

describe('picker lists', () => {
  it('ComponentPickerModal source de-dupes OSS and overlay kinds', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../components/ComponentPickerModal.tsx', import.meta.url), 'utf8');
    expect(src).toMatch(/new Set\(\[\.\.\.ALL_BOARDS, \.\.\.\(listProBoards/);
  });
});
