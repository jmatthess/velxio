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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  languageModeForLoad,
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
import { registerProBoards } from '../lib/proBoardRegistry';
import { readFirmwareFile } from '../utils/firmwareLoader';
import { loadExample } from '../utils/loadExample';
import { buildVlxPayload } from '../utils/vlxFile';

const C3_KINDS: BoardKind[] = ['esp32-c3', 'xiao-esp32-c3', 'aitewinrobot-esp32c3-supermini'];
const S3_KINDS: BoardKind[] = ['esp32-s3', 'xiao-esp32-s3', 'arduino-nano-esp32'];

function resetBoards() {
  const sim = useSimulatorStore.getState();
  for (const b of [...sim.boards]) sim.removeBoard(b.id);
}

describe('BOARD_SUPPORTS_RUST', () => {
  it('is exactly the ESP32-C3 and ESP32-S3 families plus the XIAO ESP32-C6', () => {
    expect([...BOARD_SUPPORTS_RUST].sort()).toEqual(
      [...C3_KINDS, ...S3_KINDS, 'xiao-esp32c6'].sort(),
    );
  });

  it('is a subset of the ESP-IDF and MicroPython sets, so the language selector is reachable', () => {
    for (const k of BOARD_SUPPORTS_RUST) {
      expect(BOARD_SUPPORTS_MICROPYTHON.has(k)).toBe(true);
      expect(BOARD_SUPPORTS_ESPIDF.has(k)).toBe(true);
    }
  });

  it('excludes other chips', () => {
    for (const k of ['arduino-uno', 'esp32', 'esp32-cam', 'raspberry-pi-pico', 'attiny85'] as BoardKind[]) {
      expect(BOARD_SUPPORTS_RUST.has(k)).toBe(false);
      expect(boardSupportsLanguageMode(k, 'rust')).toBe(false);
    }
  });

  it('maps rust to the normal FQBN', () => {
    for (const k of [...C3_KINDS, ...S3_KINDS]) {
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

  it('a stdout warning head does not colour the following cargo status lines', () => {
    const logs = run({
      stdout: 'warning: `app` (bin) generated 1 warning\n   Compiling foo v0.1.0\n    Finished release',
      success: true,
    });
    const by = (m: string) => logs.find((l) => l.message.includes(m))!;
    expect(by('generated 1 warning').type).toBe('warning');
    expect(by('Compiling foo').type).toBe('info');
    expect(by('Finished').type).toBe('info');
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

  it('matches paths exactly: a workspace crate file is not the root crate file', () => {
    const d = [{ file: 'crates/x/src/bin/main.rs', line: 1, col: 1, level: 'error', message: 'm' }];
    expect(diagnosticsToMarkers(d, 'src/bin/main.rs')).toEqual([]);
    expect(diagnosticsToMarkers(d, 'crates/x/src/bin/main.rs')).toHaveLength(1);
  });

  it('publishing replaces and clears the list, per file group', () => {
    publishCompileDiagnostics('g1', diags);
    expect(getCompileDiagnostics('g1')).toHaveLength(3);
    // A second board's group never sees the first board's diagnostics.
    expect(getCompileDiagnostics('g2')).toHaveLength(0);
    publishCompileDiagnostics('g2', [diags[0]]);
    publishCompileDiagnostics('g1', undefined);
    expect(getCompileDiagnostics('g1')).toHaveLength(0);
    expect(getCompileDiagnostics('g2')).toHaveLength(1);
    publishCompileDiagnostics('g2', []);
  });

  it('warnings of a successful build are published too (both compile paths)', () => {
    const tb = readFileSync(join(__dirname, '../components/editor/EditorToolbar.tsx'), 'utf8');
    const bc = readFileSync(join(__dirname, '../utils/boardCompile.ts'), 'utf8');
    expect(tb).not.toMatch(/publishCompileDiagnostics\([^)]*result\.success \?/);
    expect(bc).not.toMatch(/publishCompileDiagnostics\([^)]*result\.success \?/);
    // single compile and Compile All here; the Flash-dialog compile below
    expect((tb.match(/publishCompileDiagnostics\(/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(bc).toContain('publishCompileDiagnostics(');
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

describe('overlay boards loaded before registration keep their saved mode', () => {
  beforeEach(resetBoards);

  const load = (...kinds: string[]) =>
    useSimulatorStore.getState().loadProjectState({
      boards: kinds.map((kind) => ({ id: kind, boardKind: kind, x: 0, y: 0, languageMode: 'espidf', activeFileGroupId: `group-${kind}` })) as never,
      fileGroups: Object.fromEntries(kinds.map((k) => [`group-${k}`, [{ name: 'main.c', content: '' }]])),
      components: [],
      wires: [],
      activeBoardId: kinds[0],
    } as never);
  const modeOf = (id: string) => useSimulatorStore.getState().boards.find((b) => b.id === id)?.languageMode;

  it('languageModeForLoad: unknown kind keeps the mode, known unsupported kind falls back', () => {
    expect(languageModeForLoad('not-registered-yet' as BoardKind, 'espidf')).toBe('espidf');
    expect(languageModeForLoad('arduino-uno', 'rust')).toBe('arduino');
    expect(languageModeForLoad('xiao-esp32-c3', 'rust')).toBe('rust');
  });

  it('keeps espidf for a not-yet-registered kind, then re-validates when it registers', () => {
    const KEEP = 'late-overlay-idf' as BoardKind;
    const DROP = 'late-overlay-plain' as BoardKind;
    load(KEEP, DROP);
    expect(modeOf(KEEP)).toBe('espidf');
    expect(modeOf(DROP)).toBe('espidf');

    const def = (kind: string, idf: boolean) => ({
      kind,
      label: kind,
      fqbn: 'esp32:esp32:esp32',
      description: kind,
      tag: `velxio-${kind}`,
      size: { w: 100, h: 100 },
      supportsMicroPython: true,
      supportsEspIdf: idf,
      esp32Family: 'esp32',
    });
    registerProBoards([def(KEEP, true), def(DROP, false)] as never);
    expect(modeOf(KEEP)).toBe('espidf');
    expect(modeOf(DROP)).toBe('arduino');
  });
});

describe('ELF to flash image for the C3 family', () => {
  const elfBytes = () => {
    const b = new Uint8Array(64);
    b.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1], 0);
    b[18] = 0xf3; // EM_RISCV
    return b;
  };
  const fileOf = (bytes: Uint8Array) => ({
    name: 'app.elf',
    size: bytes.length,
    arrayBuffer: async () => bytes.buffer.slice(0),
  }) as unknown as File;

  afterEach(() => vi.unstubAllGlobals());

  it('POSTs a RISC-V ELF to /compile/elf-to-image and loads the returned image', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, binary_content: 'SU1BR0U=' }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await readFirmwareFile(fileOf(elfBytes()), 'xiao-esp32-c3');
    expect(r.program).toBe('SU1BR0U=');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/compile\/elf-to-image$/);
    const body = JSON.parse(init.body as string);
    expect(body.chip).toBe('esp32c3');
    expect(body.board_fqbn).toBe(BOARD_KIND_FQBN['xiao-esp32-c3']);
    expect(typeof body.elf_base64).toBe('string');
  });

  it('reports a clear error when the backend refuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ detail: 'espflash is not installed' }),
    })));
    await expect(readFirmwareFile(fileOf(elfBytes()), 'xiao-esp32-c3')).rejects.toThrow(
      /flash image conversion failed: espflash is not installed/,
    );
  });

  it('sends the board family chip, and an Xtensa ELF on an S3 board', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, binary_content: 'SU1BR0U=' }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    await readFirmwareFile(fileOf(elfBytes()), 'xiao-esp32c6');
    const xtensa = elfBytes();
    xtensa[18] = 0x5e; // EM_XTENSA
    await readFirmwareFile(fileOf(xtensa), 'xiao-esp32-s3');
    const chips = fetchMock.mock.calls.map(
      (c) => JSON.parse((c as unknown as [string, RequestInit])[1].body as string).chip,
    );
    expect(chips).toEqual(['esp32c6', 'esp32s3']);
  });

  it('does not call the backend for other boards or architectures', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    // Xtensa ELF on an S3 board: unchanged path (flattened segments, which
    // throws on this header-only stub just as before), no network.
    await readFirmwareFile(fileOf(elfBytes()), 'raspberry-pi-pico').catch(() => undefined);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('output badge counts and libraries.json in Rust mode', () => {
  const base: CompileResult = { success: false, stdout: '', stderr: '' };
  // The console counts logs that are not marked noCount (CompilationConsole).
  const counted = (logs: ReturnType<typeof parseCompileResult>, type: 'error' | 'warning') =>
    logs.filter((l) => l.type === type && !l.noCount).length;

  it('a single rustc error is one error, not one per rendered line', () => {
    const stderr = [
      'error[E0425]: cannot find value `x` in this scope',
      ' --> src/bin/main.rs:12:5',
      '   |',
      '12 |     x',
      '   |     ^ not found in this scope',
      '   = note: something',
    ].join('\n');
    const logs = parseCompileResult({ ...base, stderr, error: 'cargo build failed (1 error)' }, 'XIAO', undefined, false, 'rust');
    expect(counted(logs, 'error')).toBe(1);
    // every line is still shown in the error colour
    expect(logs.filter((l) => l.type === 'error').length).toBeGreaterThan(3);
  });

  it('counts each diagnostic head, errors and warnings separately', () => {
    const stderr = 'error[E1]: a\n --> f:1:1\n\nerror: b\n --> f:2:1\n\nwarning: c\n --> f:3:1';
    const logs = parseCompileResult({ ...base, stderr }, 'XIAO', undefined, false, 'rust');
    expect(counted(logs, 'error')).toBe(2);
    expect(counted(logs, 'warning')).toBe(1);
  });

  it('other languages keep counting every error line', () => {
    const logs = parseCompileResult({ ...base, stderr: 'a.ino:1:1: error: x\nb.ino:2:2: error: y' }, 'Uno');
    expect(counted(logs, 'error')).toBeGreaterThanOrEqual(2);
    expect(logs.every((l) => !l.noCount)).toBe(true);
  });

  it('the file tree hides libraries.json for Rust boards and the request omits the manifest', () => {
    const fe = readFileSync(join(__dirname, '../components/editor/FileExplorer.tsx'), 'utf8');
    expect(fe).toMatch(/board\.languageMode !== 'rust'/);
    const board = { boardKind: 'xiao-esp32-c3', languageMode: 'rust', libraries: ['Adafruit GFX'] } as never;
    expect(compileOptionsForBoard(board).libraries).toBeUndefined();
    const ard = { boardKind: 'xiao-esp32-c3', languageMode: 'arduino', libraries: ['Adafruit GFX'] } as never;
    expect(compileOptionsForBoard(ard).libraries).toEqual(['Adafruit GFX']);
  });
});
