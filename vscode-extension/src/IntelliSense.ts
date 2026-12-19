/**
 * IntelliSense for Velxio projects whose toolchains live in WSL (~/.velxio).
 *
 * C/C++ (Arduino sketches on AVR / RP2040 via arduino-cli, ESP32 family via
 * the backend's ESP-IDF build): scripts/intellisense.py runs inside WSL and
 * returns the sketch's REAL compile command (arduino-cli
 * --only-compilation-database, or the compile_commands.json of the ESP-IDF
 * build the backend made for this board) plus the cross compiler's built-in
 * include dirs and predefined macros. Paths under /mnt/<drive> map back to
 * the Windows drive; everything else (toolchains, cores, ESP-IDF) is read
 * from a Windows-side header mirror (%LOCALAPPDATA%\velxio\intellisense-headers)
 * that the probe keeps current, because the C/C++ extension does not open
 * include dirs given as \\wsl.localhost paths (verified: every include failed).
 * The result is written as
 *   - a "Velxio" configuration in .vscode/c_cpp_properties.json (Microsoft
 *     C/C++; other configurations are left alone), with compilerPath "" so
 *     the extension does not try to run a Linux cross compiler, and
 *   - .vscode/compile_commands.json for clangd.
 *
 * Rust (esp-hal Cargo projects): rust-analyzer workspace settings for the
 * chip's bare-metal target and feature set. rust-analyzer itself runs on
 * Windows and needs a Windows rustup with that target installed.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { spawn, spawnSync } from 'child_process';
import { BackendManager, toWslPath } from './BackendManager';
import { BOARD_FQBN, isEsp32Board, type BoardKind, type LanguageMode } from './types';

export const VELXIO_CONFIG_NAME = 'Velxio';

/** ESP-IDF target for each ESP32-family board kind. */
const IDF_TARGET: Partial<Record<BoardKind, string>> = {
  'esp32': 'esp32',
  'esp32-s3': 'esp32s3',
  'esp32-c3': 'esp32c3',
  'xiao-esp32-c3': 'esp32c3',
  'xiao-esp32c6': 'esp32c6',
  'xiao-esp32-s3': 'esp32s3',
};

/** Rust target triple per board (as backend rust_compiler.py). The Xtensa
 * chips build with Espressif's `esp` toolchain (installed by espup), the
 * RISC-V ones with the project's pinned stable. */
const RUST_TRIPLE: Partial<Record<BoardKind, { triple: string; chip: string; toolchain?: string }>> = {
  'xiao-esp32c6': { triple: 'riscv32imac-unknown-none-elf', chip: 'esp32c6' },
  'esp32-c3': { triple: 'riscv32imc-unknown-none-elf', chip: 'esp32c3' },
  'xiao-esp32-c3': { triple: 'riscv32imc-unknown-none-elf', chip: 'esp32c3' },
  'xiao-esp32-s3': { triple: 'xtensa-esp32s3-none-elf', chip: 'esp32s3', toolchain: 'esp' },
  'esp32-s3': { triple: 'xtensa-esp32s3-none-elf', chip: 'esp32s3', toolchain: 'esp' },
};

/** rust-analyzer env for a toolchain override; drops only a key we set. */
function rustToolchainEnv(file: string, toolchain: string | undefined): Record<string, string> | undefined {
  const current = (readJsonc(file) ?? {})['rust-analyzer.server.extraEnv'];
  const env: Record<string, string> = current && typeof current === 'object' ? { ...(current as Record<string, string>) } : {};
  if (toolchain) env.RUSTUP_TOOLCHAIN = toolchain;
  else if (env.RUSTUP_TOOLCHAIN === 'esp') delete env.RUSTUP_TOOLCHAIN;
  else return current === undefined ? undefined : env;
  return Object.keys(env).length ? env : undefined;
}

interface ProbeResult {
  error?: string;
  compiler: string;
  includes: string[];
  implicitIncludes: string[];
  defines: string[];
  builtinDefines: string[];
  forcedIncludes: string[];
  std: string | null;
  target: string;
  source: string;
  sketchCopy?: string;
  mirror?: string;
  mirrorTar?: string;
}

export interface GenerateOptions {
  root: string;
  board: BoardKind;
  language: LanguageMode;
  /** Build the project once on the backend (ESP-IDF needs a build dir first). */
  buildOnce?: () => Promise<boolean>;
  /** Report through notifications (manual refresh) instead of only the log. */
  interactive?: boolean;
}

export class IntelliSense {
  private running: Promise<void> | null = null;

  constructor(
    private readonly extensionPath: string,
    private readonly log: (line: string) => void,
    private readonly context: vscode.ExtensionContext,
  ) {}

  static autoEnabled(): boolean {
    return vscode.workspace.getConfiguration('velxio').get<boolean>('intellisense.autoGenerate', true);
  }

  /** Generate (serialised: one run at a time). */
  async generate(opts: GenerateOptions): Promise<void> {
    while (this.running) await this.running.catch(() => undefined);
    this.running = this.doGenerate(opts).finally(() => { this.running = null; });
    return this.running;
  }

  private async doGenerate(opts: GenerateOptions): Promise<void> {
    try {
      if (opts.language === 'rust') {
        this.writeRustSettings(opts.root, opts.board);
        await this.checkWindowsRust(opts.root, opts.board, !!opts.interactive);
        this.recommend('rust-lang.rust-analyzer', 'rust-analyzer');
        return;
      }
      if (opts.language === 'micropython') return;
      await this.generateCpp(opts);
      this.recommend('ms-vscode.cpptools', 'C/C++');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`[IntelliSense] ${msg}`);
      if (opts.interactive) void vscode.window.showErrorMessage(`Velxio IntelliSense: ${msg}`);
    }
  }

  // ── C / C++ ────────────────────────────────────────────────────────────────

  private async generateCpp(opts: GenerateOptions): Promise<void> {
    const { root, board } = opts;
    if (BackendManager.configuredHost() !== 'wsl') {
      throw new Error('IntelliSense generation needs the WSL backend (velxio.backendHost = wsl).');
    }
    const distro = BackendManager.configuredDistro();
    const idfTarget = isEsp32Board(board) ? IDF_TARGET[board] : undefined;
    if (isEsp32Board(board) && !idfTarget) throw new Error(`No ESP-IDF target known for ${board}.`);
    const mirrorRoot = headerMirrorRoot();
    fs.mkdirSync(mirrorRoot, { recursive: true });
    const args = [
      ...(idfTarget
        ? ['idf', '--target', idfTarget]
        : ['arduino-cli', '--fqbn', BOARD_FQBN[board], '--sketch-dir', toWslPath(root)]),
      '--mirror', toWslPath(mirrorRoot),
    ];

    this.log(`[IntelliSense] probing ${board} (${args.join(' ')})`);
    let probe = await this.runProbe(distro, args);
    if (probe.code === 4 && opts.buildOnce) {
      // No ESP-IDF build of this board yet: the flags come from one, so build once.
      this.log('[IntelliSense] no ESP-IDF build for this board yet; building once for its compile flags');
      const built = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'Velxio: building once for IntelliSense' },
        () => opts.buildOnce!(),
      );
      if (!built) throw new Error('the ESP-IDF build failed, so there are no compile flags yet.');
      probe = await this.runProbe(distro, args);
    }
    const result = probe.result;
    if (!result || result.error) throw new Error(result?.error ?? `probe failed (exit ${probe.code})`);
    if (result.mirrorTar) unpackMirror(toWindowsPath(result.mirrorTar, distro), mirrorRoot, this.log);

    // Headers are read from the Windows-side mirror the probe refreshed: the
    // C/C++ extension does not open include dirs given as \\wsl.localhost paths.
    const win = (p: string) => toWindowsPath(p, distro, result.sketchCopy, root, result.mirror ? mirrorRoot : undefined);
    const includes = dedupe([...result.includes, ...result.implicitIncludes].map(win));
    const defines = mergeDefines(result.builtinDefines, result.defines);
    const forced = result.forcedIncludes.map(win);
    const cppStd = cppStandard(result.std);
    const config = {
      name: VELXIO_CONFIG_NAME,
      includePath: ['${workspaceFolder}/**', ...includes],
      defines,
      forcedInclude: forced,
      // Empty: do not query a compiler. The real one is a Linux binary inside
      // WSL; its search dirs and macros are already listed above.
      compilerPath: '',
      cStandard: result.target === 'avr' ? 'gnu11' : 'gnu17',
      cppStandard: cppStd,
      intelliSenseMode: intelliSenseMode(result.target),
      browse: { path: ['${workspaceFolder}', ...includes], limitSymbolsToIncludedHeaders: true },
    };
    const vscodeDir = path.join(root, '.vscode');
    fs.mkdirSync(vscodeDir, { recursive: true });
    writeCppProperties(path.join(vscodeDir, 'c_cpp_properties.json'), config);
    writeCompileCommands(path.join(vscodeDir, 'compile_commands.json'), root, toWindowsPath(result.compiler, distro), result, win, cppStd);
    mergeJsonFile(path.join(vscodeDir, 'settings.json'), {
      'files.associations': { '*.ino': 'cpp', '*.pde': 'cpp' },
      'clangd.arguments': ['--compile-commands-dir=${workspaceFolder}/.vscode'],
    }, ['files.associations']);
    this.log(`[IntelliSense] wrote ${includes.length} include dirs, ${defines.length} defines for ${board} (${result.source})`);
    if (opts.interactive) {
      void vscode.window.showInformationMessage(`Velxio: IntelliSense updated for ${board}.`);
    }
  }

  private runProbe(distro: string, args: string[]): Promise<{ code: number | null; result?: ProbeResult }> {
    const script = toWslPath(path.join(this.extensionPath, 'scripts', 'intellisense-wsl.sh'));
    return new Promise((resolve, reject) => {
      const proc = spawn('wsl.exe', ['-d', distro, '--', 'bash', script, ...args], { windowsHide: true });
      let out = '';
      let errText = '';
      proc.stdout.on('data', (d) => { out += d.toString(); });
      proc.stderr.on('data', (d) => { errText += d.toString(); });
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (errText.trim()) this.log(`[IntelliSense] ${errText.trim().slice(-2000)}`);
        const line = out.trim().split(/\r?\n/).pop() ?? '';
        try {
          resolve({ code, result: JSON.parse(line) as ProbeResult });
        } catch {
          resolve({ code, result: { error: `unreadable probe output: ${out.slice(-500)}` } as ProbeResult });
        }
      });
    });
  }

  // ── Rust ───────────────────────────────────────────────────────────────────

  private writeRustSettings(root: string, board: BoardKind): void {
    const t = RUST_TRIPLE[board] ?? RUST_TRIPLE['xiao-esp32c6']!;
    const settings: Record<string, unknown> = {
      'rust-analyzer.cargo.target': t.triple,
      // Bare-metal: no test/bench harness exists for these targets.
      'rust-analyzer.cargo.allTargets': false,
      'rust-analyzer.check.allTargets': false,
    };
    // The Velxio template builds one source for several chips through cargo
    // features (default esp32c3); pick the board's, as the backend does.
    const cargoToml = readText(path.join(root, 'Cargo.toml'));
    if (cargoToml && new RegExp(`^\\s*${t.chip}\\s*=`, 'm').test(cargoToml)) {
      settings['rust-analyzer.cargo.noDefaultFeatures'] = true;
      settings['rust-analyzer.cargo.features'] = [t.chip];
    }
    fs.mkdirSync(path.join(root, '.vscode'), { recursive: true });
    const settingsFile = path.join(root, '.vscode', 'settings.json');
    // RUSTUP_TOOLCHAIN outranks rust-toolchain.toml, as in the backend's build.
    const env = rustToolchainEnv(settingsFile, t.toolchain);
    settings['rust-analyzer.server.extraEnv'] = env;
    settings['rust-analyzer.cargo.extraEnv'] = env;
    mergeJsonFile(settingsFile, settings);
    this.log(`[IntelliSense] rust-analyzer → ${t.triple}${t.toolchain ? ` (toolchain ${t.toolchain})` : ''}${settings['rust-analyzer.cargo.features'] ? ` features ${t.chip}` : ''}`);
  }

  /** rust-analyzer runs on Windows: it needs a Windows rustup with the target. */
  private async checkWindowsRust(root: string, board: BoardKind, interactive: boolean): Promise<void> {
    const t = RUST_TRIPLE[board] ?? RUST_TRIPLE['xiao-esp32c6']!;
    if (t.toolchain === 'esp') {
      await this.checkWindowsEspToolchain(root);
      return;
    }
    const pinned = /channel\s*=\s*"([^"]+)"/.exec(readText(path.join(root, 'rust-toolchain.toml')) ?? '')?.[1] ?? 'stable';
    const rustup = findWindowsRustup();
    if (!rustup) {
      const cmd = `winget install --id Rustlang.Rustup -e; rustup toolchain install ${pinned} --profile minimal --component rust-src --target ${t.triple}`;
      this.log(`[IntelliSense] Windows rustup not found. rust-analyzer needs it:\n  ${cmd}`);
      if (interactive || !this.context.globalState.get('velxio.rustupHintShown')) {
        await this.context.globalState.update('velxio.rustupHintShown', true);
        // Not awaited: a notification must never hold up the generation queue.
        void vscode.window.showWarningMessage(
          'rust-analyzer needs Rust on Windows (the Velxio build runs in WSL, the editor does not). '
          + `Install rustup, then the pinned toolchain ${pinned} with ${t.triple}.`,
          'Copy Commands', 'Open Terminal',
        ).then((pick) => {
          if (pick === 'Copy Commands') void vscode.env.clipboard.writeText(cmd);
          if (pick === 'Open Terminal') {
            const term = vscode.window.createTerminal({ name: 'Install Rust for rust-analyzer', cwd: root });
            term.show();
            term.sendText(cmd, false); // typed, not run: the user presses Enter
          }
        });
      }
      return;
    }
    const targets = spawnSync(rustup, ['target', 'list', '--installed', '--toolchain', pinned], { encoding: 'utf-8' });
    if (targets.status !== 0 || !targets.stdout.includes(t.triple)) {
      const cmd = `rustup toolchain install ${pinned} --profile minimal --component rust-src --target ${t.triple}`;
      this.log(`[IntelliSense] Windows toolchain ${pinned} lacks ${t.triple}: ${cmd}`);
      void vscode.window.showWarningMessage(
        `rust-analyzer needs toolchain ${pinned} with target ${t.triple} on Windows.`, 'Install Now', 'Copy Command',
      ).then((pick) => {
        if (pick === 'Copy Command') void vscode.env.clipboard.writeText(cmd);
        if (pick === 'Install Now') {
          const term = vscode.window.createTerminal({ name: 'rustup', cwd: root });
          term.show();
          term.sendText(cmd, true);
        }
      });
    }
  }

  /** The Xtensa target ships inside Espressif's `esp` toolchain (espup), not rustup. */
  private async checkWindowsEspToolchain(root: string): Promise<void> {
    const rustup = findWindowsRustup();
    const list = rustup ? spawnSync(rustup, ['toolchain', 'list'], { encoding: 'utf-8' }) : null;
    if (list && list.status === 0 && /^esp\b/m.test(list.stdout)) return;
    const cmd = (rustup ? '' : 'winget install --id Rustlang.Rustup -e; ')
      + 'cargo install espup --locked; espup install --targets esp32s3';
    this.log(`[IntelliSense] Windows has no "esp" Rust toolchain (ESP32-S3 / Xtensa). rust-analyzer needs it:\n  ${cmd}`);
    if (this.context.globalState.get('velxio.espupHintShown')) return;
    await this.context.globalState.update('velxio.espupHintShown', true);
    void vscode.window.showWarningMessage(
      'rust-analyzer needs Espressif\'s "esp" Rust toolchain on Windows for the ESP32-S3 (Xtensa). '
      + 'The Velxio build runs in WSL and has its own.',
      'Copy Commands', 'Open Terminal',
    ).then((pick) => {
      if (pick === 'Copy Commands') void vscode.env.clipboard.writeText(cmd);
      if (pick === 'Open Terminal') {
        const term = vscode.window.createTerminal({ name: 'Install esp Rust for rust-analyzer', cwd: root });
        term.show();
        term.sendText(cmd, false);
      }
    });
  }

  // ── Extension recommendations (one notification per extension, ever) ─────

  private recommend(id: string, label: string): void {
    const alt = id === 'ms-vscode.cpptools' ? 'llvm-vs-code-extensions.vscode-clangd' : undefined;
    if (vscode.extensions.getExtension(id) || (alt && vscode.extensions.getExtension(alt))) return;
    const key = `velxio.recommended.${id}`;
    if (this.context.globalState.get(key)) return;
    void this.context.globalState.update(key, true);
    void vscode.window.showInformationMessage(
      `Velxio wrote IntelliSense settings for the ${label} extension, which is not installed.`,
      `Install ${label}`,
    ).then((pick) => {
      if (pick) void vscode.commands.executeCommand('workbench.extensions.installExtension', id);
    });
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

/** WSL path → path Windows can open. Sketch-copy paths map back to the project. */
export function toWindowsPath(p: string, distro: string, sketchCopy?: string, root?: string, mirrorRoot?: string): string {
  if (sketchCopy && root && (p === sketchCopy || p.startsWith(sketchCopy + '/'))) {
    return path.join(root, p.slice(sketchCopy.length));
  }
  const mnt = /^\/mnt\/([a-z])(\/.*)?$/.exec(p);
  if (mnt) return `${mnt[1].toUpperCase()}:${(mnt[2] ?? '/').replace(/\//g, '\\')}`;
  if (!p.startsWith('/')) return p;
  if (mirrorRoot) return path.join(mirrorRoot, ...p.split('/').filter(Boolean));
  return `\\\\wsl.localhost\\${distro}${p.replace(/\//g, '\\')}`;
}

function dedupe(list: string[]): string[] {
  return [...new Set(list)];
}

/** Built-in macros first, the command's -D overriding by name. */
function mergeDefines(builtin: string[], explicit: string[]): string[] {
  const byName = new Map<string, string>();
  for (const d of [...builtin, ...explicit]) byName.set(d.split('=')[0], d);
  return [...byName.values()];
}

function cppStandard(std: string | null): string {
  const m = /^(gnu|c)\+\+(\w+)$/.exec(std ?? '');
  if (!m) return 'gnu++17';
  const map: Record<string, string> = { '0x': '11', '1y': '14', '1z': '17', '2a': '20', '2b': '23', '2c': '23', '26': '23' };
  return `${m[1]}++${map[m[2]] ?? m[2]}`;
}

function intelliSenseMode(target: string): string {
  if (target === 'rp2040' || target.startsWith('stm32')) return 'linux-gcc-arm';
  // AVR, Xtensa and RISC-V are all 32-bit-or-smaller GCC targets; x86 (ILP32)
  // gives the closest type sizes. Their predefined macros are passed explicitly.
  return 'linux-gcc-x86';
}

function readText(file: string): string | null {
  try { return fs.readFileSync(file, 'utf-8'); } catch { return null; }
}

/** Parse JSON with comments / trailing commas (VS Code's JSONC). */
export function parseJsonc(text: string): unknown {
  let out = '';
  let i = 0;
  let inStr = false;
  while (i < text.length) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === '\\') { out += text[i + 1] ?? ''; i += 2; continue; }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2); i = i < 0 ? text.length : i + 2; continue; }
    out += c;
    i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

function readJsonc(file: string): Record<string, unknown> | null {
  const text = readText(file);
  if (text === null || !text.trim()) return {};
  try {
    const v = parseJsonc(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null; // unreadable: never overwrite the user's file
  }
}

/**
 * Set keys in a JSON settings file, keeping every other key. `undefined`
 * deletes a key; keys listed in `mergeObjects` are merged one level deep.
 */
export function mergeJsonFile(file: string, values: Record<string, unknown>, mergeObjects: string[] = []): void {
  const current = readJsonc(file);
  if (current === null) throw new Error(`${file} is not valid JSON; not touching it.`);
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete current[k];
    else if (mergeObjects.includes(k) && typeof current[k] === 'object' && current[k] && typeof v === 'object') {
      current[k] = { ...(current[k] as object), ...(v as object) };
    } else current[k] = v;
  }
  fs.writeFileSync(file, JSON.stringify(current, null, 2) + '\n');
}

/** Replace (or add) only the "Velxio" configuration. */
function writeCppProperties(file: string, config: Record<string, unknown>): void {
  const current = readJsonc(file);
  if (current === null) throw new Error(`${file} is not valid JSON; not touching it.`);
  const configs = Array.isArray(current.configurations) ? current.configurations as Array<Record<string, unknown>> : [];
  const idx = configs.findIndex((c) => c?.name === VELXIO_CONFIG_NAME);
  if (idx >= 0) configs[idx] = config; else configs.unshift(config);
  const out = { ...current, configurations: configs, version: current.version ?? 4 };
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
}

/** compile_commands.json for clangd: one entry per project source file. */
function writeCompileCommands(
  file: string, root: string, compiler: string, r: ProbeResult,
  win: (p: string) => string, cppStd: string,
): void {
  const sources = listSources(root);
  const flags = [
    ...r.defines.map((d) => `-D${d}`),
    ...r.includes.map((d) => `-I${win(d)}`),
    ...r.implicitIncludes.map((d) => `-isystem${win(d)}`),
    ...r.forcedIncludes.map((f) => `-include${win(f)}`),
  ];
  const entries = sources.map((src) => {
    const isC = src.endsWith('.c');
    return {
      directory: root,
      file: src,
      arguments: [
        compiler,
        ...(src.endsWith('.ino') || src.endsWith('.pde') ? ['-x', 'c++'] : []),
        isC ? '-std=gnu17' : `-std=${cppStd}`,
        ...flags,
        '-c', src,
      ],
    };
  });
  fs.writeFileSync(file, JSON.stringify(entries, null, 2) + '\n');
}

function listSources(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === 'build' || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (/\.(ino|pde|c|cpp|cc|cxx)$/.test(e.name)) out.push(p);
    }
  };
  walk(root, 0);
  return out;
}

/** Unpack the probe's tarball of new/changed headers into the mirror (Windows tar). */
function unpackMirror(tarFile: string, mirrorRoot: string, log: (l: string) => void): void {
  const sysTar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  const res = spawnSync(fs.existsSync(sysTar) ? sysTar : 'tar', ['-xf', tarFile, '-C', mirrorRoot], { encoding: 'utf-8', windowsHide: true });
  try { fs.unlinkSync(tarFile); } catch { /* already gone */ }
  if (res.status !== 0) throw new Error(`unpacking headers failed: ${res.stderr || res.error?.message || res.status}`);
  log(`[IntelliSense] header mirror updated (${mirrorRoot})`);
}

/** Windows-side copy of the WSL headers IntelliSense needs. */
function headerMirrorRoot(): string {
  const base = process.env.LOCALAPPDATA ?? path.join(process.env.USERPROFILE ?? '.', 'AppData', 'Local');
  return path.join(base, 'velxio', 'intellisense-headers');
}

function findWindowsRustup(): string | null {
  if (process.platform !== 'win32') return 'rustup';
  const home = process.env.CARGO_HOME ?? path.join(process.env.USERPROFILE ?? '', '.cargo');
  const candidate = path.join(home, 'bin', 'rustup.exe');
  if (fs.existsSync(candidate)) return candidate;
  const which = spawnSync('where.exe', ['rustup'], { encoding: 'utf-8' });
  return which.status === 0 ? which.stdout.split(/\r?\n/)[0].trim() || null : null;
}
