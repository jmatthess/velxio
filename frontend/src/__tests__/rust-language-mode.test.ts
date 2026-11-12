// @vitest-environment jsdom
/**
 * Rust (esp-hal) language mode for the simulated ESP32-C3 family.
 *
 * Covers the support set, the seeded Cargo project (structure only, never file
 * contents), mode switching and the unsupported-mode fallback on load, the
 * `language` field sent to the compile API, the console logger's treatment of
 * cargo stdout vs rendered rustc errors, editor marker mapping from structured
 * diagnostics, the Monaco language mapping, the gallery example and a .vlx
 * round trip. Also guards that the generated template is not stale.
 *
 * Pure Vitest — no backend, no QEMU.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BOARD_KIND_FQBN,
  BOARD_SUPPORTS_ESPIDF,
  BOARD_SUPPORTS_MICROPYTHON,
  BOARD_SUPPORTS_RUST,
  boardSupportsLanguageMode,
  fqbnForLanguage,
} from '../types/board';
import type { BoardKind } from '../types/board';
import { useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { RUST_TEMPLATE_FILES } from '../data/rustTemplate.generated';
import { compileOptionsForBoard } from '../utils/boardCompile';
import { classifyRustLine, parseCompileResult } from '../utils/compilationLogger';
import type { CompileResult } from '../services/compilation';
import {
  diagnosticsToMarkers,
  getCompileDiagnostics,
  MARKER_SEVERITY,
  publishCompileDiagnostics,
} from '../lib/compileDiagnostics';
import { getLanguage } from '../components/editor/editorLanguage';
import { exampleProjects } from '../data/examples';
import { loadExample } from '../utils/loadExample';
import { buildVlxPayload } from '../utils/vlxFile';

const C3_KINDS: BoardKind[] = ['esp32-c3', 'xiao-esp32-c3', 'aitewinrobot-esp32c3-supermini'];

function resetBoards() {
  const sim = useSimulatorStore.getState();
  for (const b of [...sim.boards]) sim.removeBoard(b.id);
}

describe('BOARD_SUPPORTS_RUST', () => {
  it('is exactly the ESP32-C3 family', () => {
    expect([...BOARD_SUPPORTS_RUST].sort()).toEqual([...C3_KINDS].sort());
  });

  it('is a subset of the ESP-IDF and MicroPython sets, so the language selector is reachable', () => {
    for (const k of BOARD_SUPPORTS_RUST) {
      expect(BOARD_SUPPORTS_MICROPYTHON.has(k)).toBe(true);
      expect(BOARD_SUPPORTS_ESPIDF.has(k)).toBe(true);
    }
  });

  it('excludes other chips', () => {
    for (const k of ['arduino-uno', 'esp32', 'esp32-s3', 'raspberry-pi-pico', 'attiny85'] as BoardKind[]) {
      expect(BOARD_SUPPORTS_RUST.has(k)).toBe(false);
      expect(boardSupportsLanguageMode(k, 'rust')).toBe(false);
    }
  });

  it('maps rust to the normal FQBN', () => {
    for (const k of C3_KINDS) {
      expect(fqbnForLanguage(k, 'rust')).toBe(BOARD_KIND_FQBN[k]);
      expect(fqbnForLanguage(k, 'rust')).toBeTruthy();
    }
  });

  it('boardSupportsLanguageMode treats arduino/undefined as always allowed', () => {
    expect(boardSupportsLanguageMode('arduino-uno', undefined)).toBe(true);
    expect(boardSupportsLanguageMode('arduino-uno', 'arduino')).toBe(true);
    expect(boardSupportsLanguageMode('xiao-esp32-c3', 'rust')).toBe(true);
  });
});

describe('rust seed', () => {
  const groupId = 'group-xiao-esp32-c3-rust-seed-test';

  it('seeds the whole Cargo project with src/bin/main.rs first', () => {
    useEditorStore.getState().createFileGroup(groupId, 'rust');
    const files = useEditorStore.getState().getGroupFiles(groupId);
    const names = files.map((f) => f.name);
    expect(names[0]).toBe('src/bin/main.rs');
    for (const required of [
      'Cargo.toml',
      'Cargo.lock',
      'build.rs',
      'rust-toolchain.toml',
      '.cargo/config.toml',
      '.cargo/esp-config.toml',
      'src/lib.rs',
      'src/pins.rs',
    ]) {
      expect(names, required).toContain(required);
    }
    expect(names).not.toContain('PHASE0.md');
    expect(new Set(names).size).toBe(names.length);
    expect(files.every((f) => f.content.length > 0)).toBe(true);
    // The first file is the active tab.
    const st = useEditorStore.getState();
    expect(st.activeGroupFileId[groupId]).toBe(files[0].id);
    st.deleteFileGroup(groupId);
  });

  it('the generated template is in sync with the backend template dir', () => {
    const root = join(__dirname, '../../..');
    const script = join(root, 'scripts/sync-rust-template.mjs');
    if (!existsSync(join(root, 'backend/app/services/rust-template')) || !existsSync(script)) return;
    expect(() => execFileSync(process.execPath, [script, '--check'], { stdio: 'pipe' })).not.toThrow();
  });

  it('every generated path is a safe relative path', () => {
    for (const f of RUST_TEMPLATE_FILES) {
      expect(f.path.startsWith('/')).toBe(false);
      expect(f.path.split('/')).not.toContain('..');
    }
  });
});

describe('mode switching and fallback', () => {
  beforeEach(resetBoards);

  it('switches a XIAO C3 into Rust and back to Arduino, reseeding the files', () => {
    const sim = useSimulatorStore.getState();
    const id = sim.addBoard('xiao-esp32-c3', 50, 50);
    useSimulatorStore.getState().setBoardLanguageMode(id, 'rust');
    let board = useSimulatorStore.getState().boards.find((b) => b.id === id)!;
    expect(board.languageMode).toBe('rust');
    let names = useEditorStore.getState().getGroupFiles(board.activeFileGroupId).map((f) => f.name);
    expect(names[0]).toBe('src/bin/main.rs');
    expect(names).toContain('Cargo.toml');

    useSimulatorStore.getState().setBoardLanguageMode(id, 'arduino');
    board = useSimulatorStore.getState().boards.find((b) => b.id === id)!;
    expect(board.languageMode).toBe('arduino');
    names = useEditorStore.getState().getGroupFiles(board.activeFileGroupId).map((f) => f.name);
    expect(names).not.toContain('Cargo.toml');
  });

  it('refuses Rust on a board that cannot build it', () => {
    const id = useSimulatorStore.getState().addBoard('arduino-uno', 50, 50);
    useSimulatorStore.getState().setBoardLanguageMode(id, 'rust');
    const board = useSimulatorStore.getState().boards.find((b) => b.id === id)!;
    expect(board.languageMode).not.toBe('rust');
  });

  it('loadProjectState falls back to Arduino for a mode the board does not support', () => {
    const mk = (id: string, kind: string) => ({
      id,
      boardKind: kind,
      x: 0,
      y: 0,
      languageMode: 'rust',
      activeFileGroupId: `group-${id}`,
    });
    useSimulatorStore.getState().loadProjectState({
      boards: [mk('xiao-esp32-c3', 'xiao-esp32-c3'), mk('arduino-uno', 'arduino-uno')] as never,
      fileGroups: {
        'group-xiao-esp32-c3': [{ name: 'src/bin/main.rs', content: '// x' }],
        'group-arduino-uno': [{ name: 'sketch.ino', content: '' }],
      },
      components: [],
      wires: [],
      activeBoardId: 'xiao-esp32-c3',
    } as never);
    const boards = useSimulatorStore.getState().boards;
    expect(boards.find((b) => b.id === 'xiao-esp32-c3')!.languageMode).toBe('rust');
    expect(boards.find((b) => b.id === 'arduino-uno')!.languageMode).toBe('arduino');
  });
});

describe('compile request language', () => {
  const board = (languageMode: string) => ({ boardKind: 'xiao-esp32-c3', languageMode }) as never;

  it("sends 'rust' for Rust boards, 'espidf' for ESP-IDF, nothing for Arduino", () => {
    expect(compileOptionsForBoard(board('rust')).language).toBe('rust');
    expect(compileOptionsForBoard(board('espidf')).language).toBe('espidf');
    expect(compileOptionsForBoard(board('arduino')).language).toBeUndefined();
  });

  it('the Compile All path reuses compileOptionsForBoard instead of an inline copy', () => {
    const src = readFileSync(join(__dirname, '../components/editor/EditorToolbar.tsx'), 'utf8');
    expect(src).toContain('compileOptionsForBoard(board)');
    expect(src).not.toMatch(/language: board\.languageMode === 'espidf'/);
  });
});

describe('compilation logger in Rust mode', () => {
  const base: CompileResult = { success: false, stdout: '', stderr: '' };
  const run = (r: Partial<CompileResult>) => parseCompileResult({ ...base, ...r }, 'XIAO', undefined, false, 'rust');

  it('does not paint cargo status lines red', () => {
    const logs = run({
      stdout: '   Compiling esp-hal v1.0.0\n    Finished `release` profile [optimized] target(s) in 3.2s',
      success: true,
    });
    const status = logs.filter((l) => /^ +(Compiling|Finished)/.test(l.message));
    expect(status).toHaveLength(2);
    expect(status.every((l) => l.type === 'info')).toBe(true);
  });

  it('shows rendered stderr diagnostics by level, with the snippet inheriting the head line', () => {
    const logs = run({
      stderr: [
        'error[E0425]: cannot find value `x` in this scope',
        ' --> src/bin/main.rs:12:5',
        '  |',
        '12|     x',
        '',
        'warning: unused variable: `y`',
        ' --> src/bin/main.rs:3:9',
      ].join('\n'),
    });
    const by = (m: string) => logs.find((l) => l.message.includes(m))!;
    expect(by('E0425').type).toBe('error');
    expect(by('main.rs:12:5').type).toBe('error');
    expect(by('unused variable').type).toBe('warning');
    expect(by('main.rs:3:9').type).toBe('warning');
  });

  it('classifyRustLine: notes are informational and stray stderr is an error', () => {
    expect(classifyRustLine('note: required by a bound', null).type).toBe('info');
    expect(classifyRustLine('   Compiling foo v0.1.0', null).type).toBe('info');
    const logs = run({ stderr: 'could not compile `app` (bin "app") due to 1 previous error' });
    expect(logs.find((l) => l.message.startsWith('could not compile'))!.type).toBe('error');
  });

  it('non-Rust stderr keeps the old behaviour (error by default)', () => {
    const logs = parseCompileResult({ ...base, stderr: 'something odd' }, 'Uno');
    expect(logs.find((l) => l.message === 'something odd')!.type).toBe('error');
  });
});

describe('editor markers from diagnostics', () => {
  const diags = [
    { file: 'src/bin/main.rs', line: 12, col: 5, end_line: 12, end_col: 6, level: 'error', code: 'E0425', message: 'cannot find value' },
    { file: './src/bin/main.rs', line: 3, col: 9, level: 'warning', message: 'unused variable' },
    { file: 'src/lib.rs', line: 1, col: 1, level: 'help', message: 'other file' },
  ];

  it('maps only the diagnostics for the given workspace file', () => {
    const m = diagnosticsToMarkers(diags, 'src/bin/main.rs');
    expect(m).toHaveLength(2);
    expect(m[0]).toMatchObject({
      startLineNumber: 12,
      startColumn: 5,
      endLineNumber: 12,
      endColumn: 6,
      severity: MARKER_SEVERITY.Error,
      code: 'E0425',
    });
    expect(m[1].severity).toBe(MARKER_SEVERITY.Warning);
    // A missing end gets a one-column span, never an empty range.
    expect(m[1].endColumn).toBeGreaterThan(m[1].startColumn);
    expect(diagnosticsToMarkers(diags, 'src/lib.rs')[0].severity).toBe(MARKER_SEVERITY.Hint);
    expect(diagnosticsToMarkers(diags, 'Cargo.toml')).toEqual([]);
  });

  it('publishing replaces and clears the list', () => {
    publishCompileDiagnostics(diags);
    expect(getCompileDiagnostics()).toHaveLength(3);
    publishCompileDiagnostics(undefined);
    expect(getCompileDiagnostics()).toHaveLength(0);
  });
});

describe('Monaco language mapping', () => {
  it('maps .rs to rust and .toml to ini', () => {
    expect(getLanguage('src/bin/main.rs')).toBe('rust');
    expect(getLanguage('Cargo.toml')).toBe('ini');
    expect(getLanguage('.cargo/config.toml')).toBe('ini');
    expect(getLanguage('sketch.ino')).toBe('cpp');
  });
});

describe('c3-rust-blink example', () => {
  beforeEach(resetBoards);

  it('is declared for the XIAO C3 in Rust mode and ships the seed files', () => {
    const ex = exampleProjects.find((e) => e.id === 'c3-rust-blink')!;
    expect(ex).toBeDefined();
    expect(ex.boardType).toBe('xiao-esp32-c3');
    expect(ex.languageMode).toBe('rust');
    expect(ex.files!.map((f) => f.name)).toEqual(RUST_TEMPLATE_FILES.map((f) => f.path));
  });

  it('loads: board in Rust mode, main.rs active, LED on D10 and button on D1 wired', async () => {
    const ex = exampleProjects.find((e) => e.id === 'c3-rust-blink')!;
    await loadExample(ex);
    const sim = useSimulatorStore.getState();
    const board = sim.boards.find((b) => b.boardKind === 'xiao-esp32-c3')!;
    expect(board.languageMode).toBe('rust');
    const ed = useEditorStore.getState();
    const names = ed.getGroupFiles(board.activeFileGroupId).map((f) => f.name);
    expect(names[0]).toBe('src/bin/main.rs');
    expect(names).toContain('Cargo.toml');
    expect(ed.files.find((f) => f.id === ed.activeFileId)?.name).toBe('src/bin/main.rs');
    const pinsOnBoard = sim.wires
      .flatMap((w) => [w.start, w.end])
      .filter((e) => e.componentId === board.id)
      .map((e) => e.pinName);
    expect(pinsOnBoard).toEqual(expect.arrayContaining(['D10', 'D1', 'GND']));
  });
});

describe('.vlx round trip', () => {
  beforeEach(resetBoards);

  it('keeps Rust mode and the folder-pathed files', () => {
    const id = useSimulatorStore.getState().addBoard('xiao-esp32-c3', 50, 50);
    useSimulatorStore.getState().setBoardLanguageMode(id, 'rust');
    const payload = buildVlxPayload({ name: 'rust-test' });
    const json = JSON.parse(JSON.stringify(payload));
    expect(json.boards[0].languageMode).toBe('rust');

    resetBoards();
    useSimulatorStore.getState().loadProjectState({
      boards: json.boards,
      fileGroups: json.fileGroups,
      folderGroups: json.folderGroups,
      components: json.components,
      wires: json.wires,
      activeBoardId: json.activeBoardId,
    } as never);
    const board = useSimulatorStore.getState().boards.find((b) => b.id === id)!;
    expect(board.languageMode).toBe('rust');
    const names = useEditorStore.getState().getGroupFiles(board.activeFileGroupId).map((f) => f.name);
    expect(names).toContain('src/bin/main.rs');
    expect(names).toContain('.cargo/config.toml');
  });
});
