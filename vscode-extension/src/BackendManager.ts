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
 * - "native": uvicorn on this OS (AVR/RP2040 via arduino-cli), from the
 *   checkout's own venv or the one scripts/setup-windows.ps1 makes in ~/.velxio.
 *
 * The backend source is a checkout when there is one, else the copy bundled
 * with the extension.
 */

import * as vscode from 'vscode';
import { ChildProcess, spawn, spawnSync } from 'child_process';
import * as net from 'net';
import * as path from 'path';
import * as os from 'os';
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
      throw new Error('Velxio backend not found. Reinstall the extension, or set "velxio.backendPath" to the backend/ folder of a Velxio checkout.');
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
      if (!python) {
        this.offerSetup();
        throw new Error('Velxio is not set up yet. Run "Velxio: Set Up" first.');
      }
      const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUNBUFFERED: '1' };
      env.PATH = `${path.join(velxioHome(), 'bin')}${path.delimiter}${env.PATH ?? ''}`;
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
      // No 'exit' event follows a failed spawn.
      if (this.process === proc) this.process = null;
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
      // 3: run-backend-wsl.sh found no setup; 0xffffffff: wsl.exe has no such distro.
      if (this._host === 'wsl' && (code === 3 || code === 0xffffffff)) this.offerSetup();
    });

    // WSL: cold distro start + ESP-IDF export.sh can take a while.
    await this.waitForReady(this._host === 'wsl' ? 120 : 90);
    this._ready = true;
    this.outputChannel.appendLine(`[Backend] Ready at ${this.apiBase}`);
    return this._port;
  }

  private offerSetup(): void {
    void vscode.window.showErrorMessage('Velxio is not set up yet.', 'Set Up Velxio').then((choice) => {
      if (choice) void vscode.commands.executeCommand('velxio.setup');
    });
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
    if (configured && isBackendDir(configured)) {
      return configured;
    }

    // 1. Relative to the extension (monorepo layout, extension development host)
    const monorepoBackend = path.resolve(this.extensionPath, '..', 'backend');
    if (isBackendDir(monorepoBackend)) {
      return monorepoBackend;
    }

    // 2. Workspace folders
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const wsBackend = path.join(folder.uri.fsPath, 'backend');
      if (isBackendDir(wsBackend)) {
        return wsBackend;
      }
    }

    // 3. The copy that ships in the .vsix
    const bundled = path.join(this.extensionPath, 'backend');
    return isBackendDir(bundled) ? bundled : null;
  }

  /** The backend directory the settings resolve to (for the setup command). */
  resolveBackendDir(): string | null {
    return this.findBackendDir();
  }

  /** The checkout's venv, else the one Set Up made. Null: not set up. */
  private findPython(backendDir: string): string | null {
    const venvPaths = [
      path.join(backendDir, 'venv', 'Scripts', 'python.exe'),  // Windows
      path.join(backendDir, 'venv', 'bin', 'python'),          // Unix
      path.join(backendDir, '.venv', 'Scripts', 'python.exe'),
      path.join(backendDir, '.venv', 'bin', 'python'),
      path.join(velxioHome(), 'venv', 'Scripts', 'python.exe'),
      path.join(velxioHome(), 'venv', 'bin', 'python'),
    ];

    for (const p of venvPaths) {
      if (fs.existsSync(p)) return p;
    }

    // Set Up only covers Windows; elsewhere the system Python may have the packages.
    return process.platform === 'win32' ? null : 'python';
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

/** Where Set Up puts the venv and arduino-cli (VELXIO_HOME overrides). */
function velxioHome(): string {
  return process.env.VELXIO_HOME || path.join(os.homedir(), '.velxio');
}

/** A Velxio backend, not just any FastAPI project with an app/main.py. */
function isBackendDir(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'app', 'main.py'))
    && fs.existsSync(path.join(dir, 'app', 'services', 'arduino_cli.py'));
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
