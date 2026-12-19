/**
 * ProjectConfig — Reads velxio.toml and diagram.json from the workspace.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import TOML from '@iarna/toml';
import { BOARD_LABELS, type VelxioConfig, type DiagramJson, type BoardKind, type LanguageMode } from './types';

export class ProjectConfig {
  private workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  /** Read and parse velxio.toml from the workspace root */
  readVelxioToml(): VelxioConfig | null {
    const tomlPath = path.join(this.workspaceRoot, 'velxio.toml');
    if (!fs.existsSync(tomlPath)) return null;

    try {
      const content = fs.readFileSync(tomlPath, 'utf-8');
      const parsed = TOML.parse(content) as unknown as VelxioConfig;
      return parsed;
    } catch (err) {
      vscode.window.showWarningMessage(`Failed to parse velxio.toml: ${err}`);
      return null;
    }
  }

  /** Read and parse diagram.json from the workspace root */
  readDiagramJson(): DiagramJson | null {
    const jsonPath = path.join(this.workspaceRoot, 'diagram.json');
    if (!fs.existsSync(jsonPath)) return null;

    try {
      const content = fs.readFileSync(jsonPath, 'utf-8');
      return JSON.parse(content) as DiagramJson;
    } catch (err) {
      vscode.window.showWarningMessage(`Failed to parse diagram.json: ${err}`);
      return null;
    }
  }

  /** Resolve the board kind from config or settings */
  getBoard(): BoardKind {
    const config = this.readVelxioToml();
    if (config?.velxio?.board) {
      return config.velxio.board as BoardKind;
    }
    const fromDiagram = this.boardFromDiagram();
    if (fromDiagram) return fromDiagram;
    // A Cargo project is an esp-hal project; the user's board is the C6.
    if (this.getLanguageMode() === 'rust') return 'xiao-esp32c6';
    return vscode.workspace.getConfiguration('velxio').get<BoardKind>('defaultBoard') ?? 'arduino-uno';
  }

  /**
   * The board a Wokwi-format diagram.json declares. Mirrors the part types
   * frontend/src/utils/wokwiZip.ts reads and writes.
   */
  boardFromDiagram(): BoardKind | null {
    const diagram = this.readDiagramJson();
    if (!diagram?.parts) return null;
    const known: Record<string, BoardKind> = {
      'wokwi-arduino-uno': 'arduino-uno',
      'wokwi-arduino-nano': 'arduino-nano',
      'wokwi-arduino-mega': 'arduino-mega',
      'wokwi-raspberry-pi-pico': 'raspberry-pi-pico',
      'wokwi-pi-pico': 'raspberry-pi-pico',
      'wokwi-pi-pico-w': 'pi-pico-w',
      'wokwi-esp32-devkit-v1': 'esp32',
      'board-esp32-devkit-c-v4': 'esp32',
      'board-esp32-s3-devkitc-1': 'esp32-s3',
      'board-esp32-c3-devkitm-1': 'esp32-c3',
      'board-xiao-esp32-c3': 'xiao-esp32-c3',
      'board-xiao-esp32-c6': 'xiao-esp32c6',
      'board-xiao-esp32-s3': 'xiao-esp32-s3',
      'wokwi-attiny85': 'attiny85',
    };
    for (const part of diagram.parts) {
      if (known[part.type]) return known[part.type];
      if (part.type.startsWith('board-velxio-')) {
        const kind = part.type.slice('board-velxio-'.length);
        if (kind in BOARD_LABELS) return kind as BoardKind;
      }
    }
    return null;
  }

  /** Language: velxio.toml, else "rust" when the folder is a Cargo project. */
  getLanguageMode(): LanguageMode {
    const config = this.readVelxioToml();
    if (config?.velxio?.language) return config.velxio.language;
    if (fs.existsSync(path.join(this.workspaceRoot, 'Cargo.toml'))) return 'rust';
    return 'arduino';
  }

  /** Get the pre-compiled firmware path (if specified) */
  getFirmwarePath(): string | null {
    const config = this.readVelxioToml();
    if (!config?.velxio?.firmware) return null;
    return path.resolve(this.workspaceRoot, config.velxio.firmware);
  }

  /** Collect all sketch files (.ino, .h, .cpp, .py) from the workspace */
  async getSketchFiles(): Promise<Array<{ name: string; content: string }>> {
    const language = this.getLanguageMode();
    const pattern = language === 'micropython' ? '**/*.py' : '**/*.{ino,h,cpp,c}';
    const uris = await vscode.workspace.findFiles(
      new vscode.RelativePattern(this.workspaceRoot, pattern),
      '{**/node_modules/**,**/.git/**,**/build/**,**/.pio/**,**/.vscode/**}',
    );
    const files: Array<{ name: string; content: string }> = [];

    for (const uri of uris) {
      // The backend expects POSIX-style names (src/foo.h), also on Windows.
      const relativePath = path.relative(this.workspaceRoot, uri.fsPath).split(path.sep).join('/');
      const content = fs.readFileSync(uri.fsPath, 'utf-8');
      files.push({ name: relativePath, content });
    }

    return files;
  }

  /** A folder Velxio should act on: velxio.toml, diagram.json, a sketch or a Cargo project. */
  isVelxioProject(): boolean {
    if (this.readVelxioToml() || fs.existsSync(path.join(this.workspaceRoot, 'diagram.json'))) return true;
    if (fs.existsSync(path.join(this.workspaceRoot, 'Cargo.toml'))) return true;
    try {
      return fs.readdirSync(this.workspaceRoot).some((f) => f.endsWith('.ino'));
    } catch {
      return false;
    }
  }

  /** Set `board` in velxio.toml, keeping its other keys (created if missing). */
  setBoard(board: BoardKind): void {
    const tomlPath = path.join(this.workspaceRoot, 'velxio.toml');
    const text = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, 'utf-8') : '[velxio]\nversion = 1\n';
    const line = `board = "${board}"`;
    const next = /^\s*board\s*=.*$/m.test(text)
      ? text.replace(/^\s*board\s*=.*$/m, line)
      : text.replace(/^\[velxio\]\s*$/m, `[velxio]\n${line}`);
    fs.writeFileSync(tomlPath, next.includes(line) ? next : `${next.trimEnd()}\n${line}\n`, 'utf-8');
  }

  /** Create a default velxio.toml in the workspace */
  async createDefaultConfig(board: BoardKind): Promise<void> {
    const tomlPath = path.join(this.workspaceRoot, 'velxio.toml');
    const content = `[velxio]\nversion = 1\nboard = "${board}"\n`;
    fs.writeFileSync(tomlPath, content, 'utf-8');
  }
}
