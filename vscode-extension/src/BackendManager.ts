/**
 * BackendManager — Spawns and manages the Velxio FastAPI backend process.
 *
 * The backend provides:
 * - /api/compile — Arduino (arduino-cli / ESP-IDF) and Rust (cargo) builds
 * - /api/simulation/ws — WebSocket bridge to the QEMU workers (ESP32 family)
 *
 * Two hosts:
 * - "wsl" (default on Windows): uvicorn runs inside a WSL2 distro, provisioned
 *   by scripts/setup-wsl.sh under ~/.velxio. WSL2 forwards 127.0.0.1:<port>
 *   to Windows, so the extension host and the webview reach it as usual.
 *   This is the only way to get ESP32 emulation and the Rust lane without
 *   Docker: the QEMU libraries and the toolchains are Linux-only.
 * - "native": uvicorn from the backend's own venv on this OS (AVR/RP2040 via
 *   arduino-cli).
 */

import * as vscode from 'vscode';
import { ChildProcess, spawn, spawnSync } from 'child_process';
import * as net from 'net';
import * as path from 'path';
import * as fs from 'fs';

export type BackendHost = 'wsl' | 'native';
export type BackendState = 'stopped' | 'starting' | 'ready' | 'error';

export class BackendManager {
  private process: ChildProcess | null = null;
  private _port = 0;
  private _ready = false;
  private _host: BackendHost = 'native';
  private wslDistro = '';
  private outputChannel: vscode.OutputChannel;
  private readonly extensionPath: string;
  private starting: Promise<number> | null = null;
  private _state: BackendState = 'stopped';
  private readonly _onDidChangeState = new vscode.EventEmitter<BackendState>();
  /** Fired when the backend moves between stopped / starting / ready / error. */
  readonly onDidChangeState = this._onDidChangeState.event;

  constructor(outputChannel: vscode.OutputChannel, extensionPath: string) {
    this.outputChannel = outputChannel;
    this.extensionPath = extensionPath;
  }

  get port(): number { return this._port; }
  get ready(): boolean { return this._ready; }
  get host(): BackendHost { return this._host; }
  get state(): BackendState { return this._state; }

  private setState(state: BackendState): void {
    if (state === this._state) return;
    this._state = state;
    this._onDidChangeState.fire(state);
  }
  // 127.0.0.1, not localhost: uvicorn binds IPv4 only, and Node's fetch may
  // resolve localhost to ::1 first.
  get apiBase(): string { return `http://127.0.0.1:${this._port}/api`; }

  /** Which host the current settings select. */
  static configuredHost(): BackendHost {
    const setting = vscode.workspace.getConfiguration('velxio').get<string>('backendHost', 'auto');
    if (setting === 'wsl' || setting === 'native') return setting;
    return process.platform === 'win32' ? 'wsl' : 'native';
  }

  static configuredDistro(): string {
    return vscode.workspace.getConfiguration('velxio').get<string>('wslDistro') || 'Ubuntu-22.04';
  }

  /** Start the backend on a free port (idempotent, safe to call concurrently). */
  async start(): Promise<number> {
    if (this.process && this._ready) return this._port;
    if (!this.starting) {
      this.setState('starting');
      this.starting = this.doStart().then(
        (port) => { this.setState('ready'); return port; },
        (err: unknown) => { this.setState('error'); throw err; },
      ).finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  private async doStart(): Promise<number> {
    this._port = await this.findFreePort();
    const configPort = vscode.workspace.getConfiguration('velxio').get<number>('backendPort');
    if (configPort && configPort > 0) {
      this._port = configPort;
    }

    const backendDir = this.findBackendDir();
    if (!backendDir) {
      throw new Error('Velxio backend not found. Set "velxio.backendPath" to the backend/ folder of your Velxio checkout.');
    }

    this._host = BackendManager.configuredHost();
    this.outputChannel.appendLine(`[Backend] Starting (${this._host}) on port ${this._port}...`);
    this.outputChannel.appendLine(`[Backend] Directory: ${backendDir}`);

    if (this._host === 'wsl') {
      this.wslDistro = BackendManager.configuredDistro();
      const script = toWslPath(path.join(this.extensionPath, 'scripts', 'run-backend-wsl.sh'));
      const args = ['-d', this.wslDistro, '--', 'bash', script, toWslPath(backendDir), String(this._port), '127.0.0.1'];
      this.outputChannel.appendLine(`[Backend] wsl.exe ${args.join(' ')}`);
      this.process = spawn('wsl.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } else {
      const python = this.findPython(backendDir);
      const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUNBUFFERED: '1' };
      const cliPath = vscode.workspace.getConfiguration('velxio').get<string>('arduinoCliPath');
      if (cliPath) {
        // Put the configured arduino-cli first on PATH for the backend.
        const dir = fs.existsSync(cliPath) && fs.statSync(cliPath).isFile() ? path.dirname(cliPath) : cliPath;
        env.PATH = `${dir}${path.delimiter}${env.PATH ?? ''}`;
      }
      this.process = spawn(python, [
        '-m', 'uvicorn',
        'app.main:app',
        '--port', String(this._port),
        '--host', '127.0.0.1',
      ], {
        cwd: backendDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    }

    const proc = this.process;
    proc.on('error', (err) => {
      this.outputChannel.appendLine(`[Backend] Failed to spawn: ${err.message}`);
    });
    proc.stdout?.on('data', (data) => {
      this.outputChannel.appendLine(`[Backend] ${data.toString().trim()}`);
    });
    proc.stderr?.on('data', (data) => {
      this.outputChannel.appendLine(`[Backend] ${data.toString().trim()}`);
    });
    proc.on('exit', (code) => {
      this.outputChannel.appendLine(`[Backend] Process exited (code=${code})`);
      if (this.process === proc) {
        this._ready = false;
        this.process = null;
        this.setState(code === 0 ? 'stopped' : 'error');
      }
      if (code === 3) {
        void vscode.window.showErrorMessage(
          'The Velxio WSL backend is not set up yet.', 'Set Up WSL Backend',
        ).then((choice) => {
          if (choice) void vscode.commands.executeCommand('velxio.setupWslBackend');
        });
      }
    });

    // WSL: cold distro start + ESP-IDF export.sh can take a while.
    await this.waitForReady(this._host === 'wsl' ? 120 : 30);
    this._ready = true;
    this.outputChannel.appendLine(`[Backend] Ready at ${this.apiBase}`);
    return this._port;
  }

  /** Stop the backend process (and, in WSL, everything it spawned). */
  async stop(): Promise<void> {
    const proc = this.process;
    this.process = null;
    this._ready = false;
    this.setState('stopped');
    if (this._host === 'wsl' && this.wslDistro) {
      this.stopWslSync();
    }
    if (!proc) return;

    this.outputChannel.appendLine('[Backend] Stopping...');
    proc.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        proc.kill('SIGKILL');
        resolve();
      }, 3000);
      proc.on('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  /**
   * Killing wsl.exe does not stop the Linux processes behind it, so ask the
   * distro to kill the recorded uvicorn tree. Synchronous: it also runs from
   * deactivate(), where nothing async is awaited.
   */
  private stopWslSync(): void {
    const script = toWslPath(path.join(this.extensionPath, 'scripts', 'stop-backend-wsl.sh'));
    const res = spawnSync('wsl.exe', ['-d', this.wslDistro, '--', 'bash', script], {
      timeout: 15000, windowsHide: true, encoding: 'utf-8',
    });
    if (res.error) {
      this.outputChannel.appendLine(`[Backend] WSL stop failed: ${res.error.message}`);
    }
  }

  /** Find the backend directory */
  private findBackendDir(): string | null {
    // 0. Explicit setting
    const configured = vscode.workspace.getConfiguration('velxio').get<string>('backendPath');
    if (configured && fs.existsSync(path.join(configured, 'app', 'main.py'))) {
      return configured;
    }

    // 1. Relative to the extension (monorepo layout, extension development host)
    const monorepoBackend = path.resolve(this.extensionPath, '..', 'backend');
    if (fs.existsSync(path.join(monorepoBackend, 'app', 'main.py'))) {
      return monorepoBackend;
    }

    // 2. Workspace folders
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const wsBackend = path.join(folder.uri.fsPath, 'backend');
      if (fs.existsSync(path.join(wsBackend, 'app', 'main.py'))) {
        return wsBackend;
      }
    }

    return null;
  }

  /** The backend directory the settings resolve to (for the setup command). */
  resolveBackendDir(): string | null {
    return this.findBackendDir();
  }

  /** Find the correct Python executable (venv or system) */
  private findPython(backendDir: string): string {
    const venvPaths = [
      path.join(backendDir, 'venv', 'Scripts', 'python.exe'),  // Windows
      path.join(backendDir, 'venv', 'bin', 'python'),          // Unix
      path.join(backendDir, '.venv', 'Scripts', 'python.exe'),
      path.join(backendDir, '.venv', 'bin', 'python'),
    ];

    for (const p of venvPaths) {
      if (fs.existsSync(p)) return p;
    }

    return 'python';
  }

  /** Find a free TCP port */
  private findFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address() as net.AddressInfo;
        srv.close(() => resolve(addr.port));
      });
      srv.on('error', reject);
    });
  }

  /** Wait for the backend to answer */
  private async waitForReady(maxSeconds: number): Promise<void> {
    for (let i = 0; i < maxSeconds; i++) {
      if (!this.process) throw new Error('Backend process exited during startup (see the Velxio output channel).');
      try {
        // FastAPI docs live under /api (backend/app/main.py: docs_url="/api/docs").
        const response = await fetch(`http://127.0.0.1:${this._port}/api/docs`);
        if (response.ok) return;
      } catch {
        // Not ready yet
      }
      await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error(`Backend failed to start after ${maxSeconds} seconds`);
  }
}

/** E:\a\b → /mnt/e/a/b ; \\wsl$\Distro\home\x or \\wsl.localhost\Distro\... → /home/x */
export function toWslPath(winPath: string): string {
  const p = path.resolve(winPath);
  const unc = /^\\\\wsl(?:\$|\.localhost)\\[^\\]+(\\.*)?$/i.exec(p);
  if (unc) return (unc[1] ?? '/').replace(/\\/g, '/');
  const drive = /^([A-Za-z]):\\?(.*)$/.exec(p);
  if (drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, '/')}`;
  return p.replace(/\\/g, '/');
}
