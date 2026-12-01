/**
 * Velxio VS Code Extension — Entry point
 *
 * Compile with the local Velxio backend (FastAPI, spawned by BackendManager —
 * inside WSL2 on Windows, natively elsewhere) and simulate in a webview that
 * runs the real Velxio canvas: avr8js / rp2040js in the webview, ESP32-family
 * boards in the backend's QEMU over its WebSocket. Arduino sketches build with
 * arduino-cli or ESP-IDF, Cargo projects with the backend's Rust lane. Serial
 * output streams to a VS Code terminal. No account, no Docker.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { SimulatorPanel } from './SimulatorPanel';
import { BackendManager, toWslPath } from './BackendManager';
import { runRustSimulation } from './RustSimulationPanel';
import { exportRustProject, readRustFiles } from './exportRustProject';
import { ProjectConfig } from './ProjectConfig';
import { SerialTerminal } from './SerialTerminal';
import { FileWatcher } from './FileWatcher';
import { WebviewProxy } from './WebviewProxy';
import { IntelliSense } from './IntelliSense';
import { newProject } from './newProject';
import { BOARD_FQBN, BOARD_LABELS, RUST_BOARDS, isEsp32Board, type BoardKind } from './types';

let backend: BackendManager;
let webviewProxy: WebviewProxy;
let intelliSense: IntelliSense;
let serialTerminal: SerialTerminal;
let fileWatcher: FileWatcher;
let outputChannel: vscode.OutputChannel;
let statusBarItem: vscode.StatusBarItem;

/** What activate() returns: a small read-only API for integration tests. */
export interface VelxioApi {
  /** Serial output received from the simulation since the last run started (capped). */
  serialOutput(): string;
  /** API base the webview uses, or '' before the backend started. */
  apiBase(): string;
}

let serialLog = '';

export function activate(context: vscode.ExtensionContext): VelxioApi {
  outputChannel = vscode.window.createOutputChannel('Velxio');
  backend = new BackendManager(outputChannel, context.extensionPath);
  webviewProxy = new WebviewProxy((line) => outputChannel.appendLine(line));
  intelliSense = new IntelliSense(context.extensionPath, (line) => outputChannel.appendLine(line), context);
  serialTerminal = new SerialTerminal();
  fileWatcher = new FileWatcher();

  // Status bar item showing current board
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBarItem.command = 'velxio.selectBoard';
  statusBarItem.tooltip = 'Click to change board';
  updateStatusBar('arduino-uno');

  // ── Commands ──────────────────────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand('velxio.openSimulator', () => {
      openPanel(context);
      statusBarItem.show();
    }),

    vscode.commands.registerCommand('velxio.openDeployedSimulator', async () => {
      const setting = vscode.workspace.getConfiguration('velxio').get<string>('deployedSimulatorUrl');
      try {
        const url = new URL(setting ?? '');
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
          throw new Error('Set Velxio: Deployed Simulator Url to an HTTP or HTTPS URL without credentials.');
        }
        const opened = await vscode.env.openExternal(vscode.Uri.parse(url.href));
        if (!opened) throw new Error('VS Code could not open the deployed simulator.');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(`Velxio could not open the deployed simulator. ${message}`);
      }
    }),

    vscode.commands.registerCommand('velxio.setupWslBackend', () => {
      const backendDir = backend.resolveBackendDir();
      if (!backendDir) {
        void vscode.window.showErrorMessage('Set "velxio.backendPath" to the backend/ folder of your Velxio checkout first.');
        return;
      }
      const distro = BackendManager.configuredDistro();
      const script = toWslPath(path.join(context.extensionPath, 'scripts', 'setup-wsl.sh'));
      const terminal = vscode.window.createTerminal({
        name: `Velxio WSL setup (${distro})`,
        shellPath: 'wsl.exe',
        shellArgs: ['-d', distro, '--', 'bash', script, toWslPath(backendDir)],
        iconPath: new vscode.ThemeIcon('tools'),
      });
      terminal.show();
    }),

    vscode.commands.registerCommand('velxio.restartBackend', async () => {
      await backend.stop();
      try {
        SimulatorPanel.current?.setApiBase(await startBackend());
        void vscode.window.showInformationMessage(`Velxio backend running at ${backend.apiBase}`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Velxio backend failed to start: ${err instanceof Error ? err.message : err}`);
      }
    }),

    vscode.commands.registerCommand('velxio.refreshIntelliSense', async () => {
      const root = getWorkspaceRoot();
      if (!root) {
        void vscode.window.showErrorMessage('Velxio: open a project folder first.');
        return;
      }
      await refreshIntelliSense(root, true);
    }),

    vscode.commands.registerCommand('velxio.newProject', () => newProject(context, async (root) => {
      // Arduino-cli boards and Rust need no build for their flags: do it now,
      // before the folder opens. ESP32 sketches get theirs on first open
      // (their flags come from the project's first ESP-IDF build).
      const cfg = new ProjectConfig(root);
      const board = cfg.getBoard();
      const language = cfg.getLanguageMode();
      if (language === 'rust' || !isEsp32Board(board)) {
        await intelliSense.generate({ root, board, language, interactive: false });
      }
    }, backend.resolveBackendDir())),

    vscode.commands.registerCommand('velxio.runRustSimulation', runRustSimulation),

    vscode.commands.registerCommand('velxio.exportRustProject', exportRustProject),

    vscode.commands.registerCommand('velxio.compile', async () => {
      const panel = await openReadyPanel(context);
      await compileAndLoad(panel);
    }),

    vscode.commands.registerCommand('velxio.run', async () => {
      const panel = await openReadyPanel(context);
      const loaded = await compileAndLoad(panel);
      if (!loaded) return;
      const workspaceRoot = getWorkspaceRoot();
      const board = workspaceRoot ? new ProjectConfig(workspaceRoot).getBoard() : 'arduino-uno';
      serialTerminal.open(BOARD_LABELS[board] ?? board);
      serialLog = '';
      panel.start();
    }),

    vscode.commands.registerCommand('velxio.stop', () => {
      SimulatorPanel.current?.stop();
    }),

    vscode.commands.registerCommand('velxio.selectBoard', async () => {
      const boards = Object.entries(BOARD_LABELS) as [BoardKind, string][];
      const items = boards.map(([kind, label]) => ({
        label,
        description: kind,
      }));

      const selected = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select a board',
        title: 'Velxio: Select Board',
      });

      if (selected) {
        const boardKind = selected.description as BoardKind;
        updateStatusBar(boardKind);

        // Persist the choice in velxio.toml (created if missing) so the
        // compile, the panel and IntelliSense all agree on the board.
        const workspaceRoot = getWorkspaceRoot();
        if (workspaceRoot) {
          new ProjectConfig(workspaceRoot).setBoard(boardKind);
          if (IntelliSense.autoEnabled()) void refreshIntelliSense(workspaceRoot, false);
        }

        SimulatorPanel.current?.setBoard(boardKind);
      }
    }),
  );

  // ── Auto-activation ───────────────────────────────────────────────────────

  const workspaceRoot = getWorkspaceRoot();
  if (workspaceRoot) {
    const config = new ProjectConfig(workspaceRoot);
    if (config.readVelxioToml() || config.readDiagramJson()) {
      updateStatusBar(config.getBoard());
      statusBarItem.show();
    }
    if (IntelliSense.autoEnabled() && config.isVelxioProject()) {
      void refreshIntelliSense(workspaceRoot, false);
    }
  }

  // A sketch whose #include set changed may pull in another library
  // (arduino-cli adds library include dirs per sketch): regenerate.
  let includeSignature = '';
  context.subscriptions.push(vscode.workspace.onDidSaveTextDocument((doc) => {
    const root = getWorkspaceRoot();
    if (!root || !IntelliSense.autoEnabled() || !/\.(ino|pde|h|hpp|c|cpp)$/.test(doc.fileName)) return;
    if (!doc.fileName.startsWith(root)) return;
    const sig = doc.getText().split(/\r?\n/).filter((l) => /^\s*#\s*include\b/.test(l)).join('\n');
    const key = `${doc.fileName}\n${sig}`;
    if (includeSignature && key !== includeSignature && includeSignature.startsWith(doc.fileName + '\n')) {
      void refreshIntelliSense(root, false);
    }
    includeSignature = key;
  }));

  // Re-send diagram.json to an open panel when the file changes on disk.
  const diagramWatcher = vscode.workspace.createFileSystemWatcher('**/diagram.json');
  const resendDiagram = () => {
    const panel = SimulatorPanel.current;
    const root = getWorkspaceRoot();
    if (!panel?.ready || !root) return;
    const diagram = new ProjectConfig(root).readDiagramJson();
    if (diagram) panel.postMessage({ type: 'setDiagram', diagram });
  };
  diagramWatcher.onDidChange(resendDiagram);
  diagramWatcher.onDidCreate(resendDiagram);

  // ── Cleanup ───────────────────────────────────────────────────────────────

  context.subscriptions.push(
    outputChannel,
    statusBarItem,
    serialTerminal,
    fileWatcher,
    diagramWatcher,
    { dispose: () => { webviewProxy.stop(); void backend.stop(); } },
  );

  outputChannel.appendLine('Velxio extension activated');
  return {
    serialOutput: () => serialLog,
    apiBase: () => (backend.ready ? webviewProxy.apiBase : ''),
  };
}

export function deactivate() {
  webviewProxy?.stop();
  void backend?.stop();
  fileWatcher?.stop();
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** (Re)generate IntelliSense for the project at `root`. */
async function refreshIntelliSense(root: string, interactive: boolean): Promise<void> {
  const config = new ProjectConfig(root);
  const board = config.getBoard();
  const language = config.getLanguageMode();
  await intelliSense.generate({
    root, board, language, interactive,
    buildOnce: () => buildOnce(root),
  });
}

/** Compile the project on the backend without loading it (ESP-IDF flags need a build dir). */
async function buildOnce(root: string): Promise<boolean> {
  const config = new ProjectConfig(root);
  const board = config.getBoard();
  const files = await config.getSketchFiles();
  if (!files.some((f) => f.name.endsWith('.ino'))) return false;
  await startBackend();
  const cts = new vscode.CancellationTokenSource();
  try {
    const result = await runCompileJob(
      { files, board_fqbn: BOARD_FQBN[board], board_kind: board },
      { report: () => undefined }, cts.token, () => undefined,
    );
    if (!result.success) outputChannel.appendLine(`[IntelliSense] build failed: ${result.error ?? firstErrorLine(result.stderr) ?? ''}`);
    return result.success;
  } finally {
    cts.dispose();
  }
}

/** Start the backend (if needed) and return the API base the webview must use. */
async function startBackend(): Promise<string> {
  await backend.start();
  await webviewProxy.start(backend.port);
  return webviewProxy.apiBase;
}

function getWorkspaceRoot(): string | null {
  const folders = vscode.workspace.workspaceFolders;
  return folders?.[0]?.uri.fsPath ?? null;
}

function updateStatusBar(board: BoardKind): void {
  const label = BOARD_LABELS[board] ?? board;
  statusBarItem.text = `$(circuit-board) ${label}`;
}

/** Open (or reveal) the simulator panel and make sure its listeners are wired. */
function openPanel(context: vscode.ExtensionContext): SimulatorPanel {
  const { panel, created } = SimulatorPanel.createOrShow(context.extensionUri);
  if (created) setupPanelListeners(panel);
  return panel;
}

/** Open the panel and wait until the webview reported ready + got its project. */
async function openReadyPanel(context: vscode.ExtensionContext): Promise<SimulatorPanel> {
  const panel = openPanel(context);
  await panel.whenInitialized;
  return panel;
}

function setupPanelListeners(panel: SimulatorPanel): void {
  // Serial output → VS Code terminal
  panel.onSerialOutput((text) => {
    serialTerminal.write(text);
    serialLog = (serialLog + text).slice(-64 * 1024);
  });

  // Terminal input → simulated UART
  const inputSub = serialTerminal.onInput((text) => SimulatorPanel.current?.serialInput(text));
  panel.onDidDispose(() => inputSub.dispose());

  // Buttons inside the webview
  panel.onCommand((command) => {
    if (command === 'run') void vscode.commands.executeCommand('velxio.run');
    if (command === 'compile') void vscode.commands.executeCommand('velxio.compile');
    if (command === 'stop') void vscode.commands.executeCommand('velxio.stop');
  });

  panel.onLog(({ level, message }) => outputChannel.appendLine(`[webview:${level}] ${message}`));

  // When the webview is ready: start the backend (its URL is injected so
  // in-panel requests such as library lookups reach it), then send the board
  // and the workspace diagram.
  panel.setInitializer(async () => {
    if (vscode.workspace.getConfiguration('velxio').get<boolean>('autoStartBackend', true)) {
      try {
        panel.setApiBase(await startBackend());
      } catch (err) {
        outputChannel.appendLine(`[Backend] Failed to start: ${err instanceof Error ? err.message : err}`);
      }
    }

    const workspaceRoot = getWorkspaceRoot();
    if (!workspaceRoot) return;
    const config = new ProjectConfig(workspaceRoot);
    const board = config.getBoard();
    updateStatusBar(board);
    panel.setBoard(board);

    const diagram = config.readDiagramJson();
    if (diagram) panel.postMessage({ type: 'setDiagram', diagram });
  });
}

/**
 * Compile the workspace sketch (or load the prebuilt firmware named in
 * velxio.toml) and hand the program to the webview. Returns true when a
 * program was loaded.
 */
async function compileAndLoad(panel: SimulatorPanel): Promise<boolean> {
  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('Velxio: open a folder containing your sketch first.');
    return false;
  }

  const config = new ProjectConfig(workspaceRoot);
  const board = config.getBoard();
  const language = config.getLanguageMode();

  // Pre-compiled firmware
  const firmwarePath = config.getFirmwarePath();
  if (firmwarePath) {
    outputChannel.appendLine(`[Compile] Loading pre-compiled firmware: ${firmwarePath}`);
    const data = fs.readFileSync(firmwarePath);
    if (firmwarePath.endsWith('.hex')) {
      panel.loadHex(data.toString('utf-8'), board);
    } else {
      panel.loadBinary(data.toString('base64'), board);
    }
    return true;
  }

  // MicroPython: the webview loads the interpreter and the .py files itself
  if (language === 'micropython') {
    const files = await config.getSketchFiles();
    panel.loadMicroPython(files, board);
    return true;
  }

  try {
    let files: Array<{ name: string; content: string }>;
    let request: Record<string, unknown>;
    const fqbn = BOARD_FQBN[board] ?? 'arduino:avr:uno';
    if (language === 'rust') {
      // Cargo project → the backend's Rust (esp-hal) lane.
      if (!RUST_BOARDS.has(board)) {
        throw new Error(`Rust builds target the ESP32-C3/C6; "${board}" is not one of them.`);
      }
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (!folder) throw new Error('No workspace folder open.');
      files = await readRustFiles(folder);
      request = { files, board_fqbn: fqbn, board_kind: board, language: 'rust' };
    } else {
      files = await config.getSketchFiles();
      if (!files.some((f) => f.name.endsWith('.ino'))) {
        throw new Error('No .ino sketch found in the workspace.');
      }
      request = { files, board_fqbn: fqbn, board_kind: board };
    }

    panel.compileStatus('compiling');
    panel.setApiBase(await startBackend());
    outputChannel.appendLine(
      `[Compile] ${language} build of ${files.length} file(s) for ${board} (${fqbn}) on the ${backend.host} backend...`,
    );

    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Velxio: building ${language === 'rust' ? 'Rust' : 'sketch'} for ${BOARD_LABELS[board] ?? board}`,
        cancellable: true,
      },
      (progress, token) => runCompileJob(request, progress, token, (s) => panel.compileStatus('compiling', s)),
    );

    if (result.stdout) outputChannel.appendLine(result.stdout);
    if (result.stderr) outputChannel.appendLine(result.stderr);
    if (!result.success) {
      throw new Error(result.error || firstErrorLine(result.stderr) || 'Compilation failed');
    }
    if (result.hex_content) {
      panel.loadHex(result.hex_content, board);
    } else if (result.binary_content) {
      panel.loadBinary(result.binary_content, board, result.firmware_kind ?? null);
    } else {
      throw new Error('The backend returned no firmware.');
    }
    if (isEsp32Board(board)) {
      outputChannel.appendLine('[Compile] ESP32 firmware: the board runs in QEMU on the backend (WebSocket).');
    }
    panel.compileStatus('success');
    outputChannel.appendLine('[Compile] Success — firmware loaded into the simulator');
    // A green build may have resolved new libraries (or made the first
    // ESP-IDF build dir): keep IntelliSense on the same flags.
    if (IntelliSense.autoEnabled() && language !== 'rust') void refreshIntelliSense(workspaceRoot, false);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    panel.compileStatus('error', msg);
    outputChannel.appendLine(`[Compile] Error: ${msg}`);
    void vscode.window.showErrorMessage(`Velxio: compilation failed. ${msg}`, 'Show Output').then((choice) => {
      if (choice === 'Show Output') outputChannel.show(true);
    });
    return false;
  }
}

interface CompileResponse {
  success: boolean;
  hex_content?: string | null;
  binary_content?: string | null;
  firmware_kind?: string | null;
  stdout?: string;
  stderr?: string;
  error?: string | null;
}

interface CompileStatus {
  state: 'queued' | 'running' | 'done' | 'error' | string;
  stage?: string;
  error?: string;
  stdout?: string;
  result?: CompileResponse;
}

/**
 * Async compile (/compile/start + /compile/status): a cold ESP-IDF or cargo
 * build takes minutes, which the synchronous endpoint would hold open.
 * Live build output is streamed into the output channel.
 */
async function runCompileJob(
  request: Record<string, unknown>,
  progress: vscode.Progress<{ message?: string }>,
  token: vscode.CancellationToken,
  onStage: (stage: string) => void,
): Promise<CompileResponse> {
  const start = await fetch(`${backend.apiBase}/compile/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
  if (!start.ok) {
    const body = await start.text();
    let detail = body;
    try { detail = JSON.stringify((JSON.parse(body) as { detail?: unknown }).detail ?? body); } catch { /* plain text */ }
    throw new Error(`${detail || 'Compile request failed'} (HTTP ${start.status})`);
  }
  const { job_id } = await start.json() as { job_id?: string };
  if (typeof job_id !== 'string') throw new Error('Compile response is missing a job ID.');

  const started = Date.now();
  let shown = 0;
  let lastStage = '';
  // ESP-IDF cold builds of a new board/variant can exceed 10 minutes.
  while (Date.now() - started < 30 * 60_000) {
    if (token.isCancellationRequested) throw new Error('Cancelled.');
    const res = await fetch(`${backend.apiBase}/compile/status/${encodeURIComponent(job_id)}`);
    if (!res.ok) throw new Error(`Compile status failed (HTTP ${res.status})`);
    const status = await res.json() as CompileStatus & { stdout_buffer?: string };
    const live = status.stdout ?? status.stdout_buffer ?? '';
    if (live.length > shown) {
      outputChannel.append(live.slice(shown));
      shown = live.length;
    }
    const stage = status.stage ?? status.state;
    if (stage && stage !== lastStage) {
      lastStage = stage;
      const secs = Math.round((Date.now() - started) / 1000);
      progress.report({ message: `${stage} (${secs}s)` });
      onStage(`Building: ${stage}`);
    }
    if (status.state === 'done') {
      if (!status.result) throw new Error('Compile finished without a result.');
      return status.result;
    }
    if (status.state === 'error') throw new Error(status.error || 'Compile failed.');
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('Compile timed out after 30 minutes.');
}

function firstErrorLine(stderr?: string): string | undefined {
  return stderr?.split(/\r?\n/).find((l) => /error/i.test(l))?.trim();
}

