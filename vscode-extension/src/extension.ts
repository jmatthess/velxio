/**
 * Velxio VS Code Extension — Entry point
 *
 * Compile Arduino sketches with the local Velxio backend (FastAPI +
 * arduino-cli, spawned by BackendManager) and simulate them in a webview that
 * runs the real Velxio canvas with avr8js / rp2040js. Serial output streams to
 * a VS Code terminal. Everything runs on this machine; no account is needed.
 *
 * ESP32 / Rust: use "Open Deployed Simulator" or "Run Rust on XIAO ESP32-C6",
 * which talk to a self-hosted Velxio Docker deployment (QEMU lives there).
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import { SimulatorPanel } from './SimulatorPanel';
import { BackendManager } from './BackendManager';
import { runRustSimulation } from './RustSimulationPanel';
import { exportRustProject } from './exportRustProject';
import { ProjectConfig } from './ProjectConfig';
import { SerialTerminal } from './SerialTerminal';
import { FileWatcher } from './FileWatcher';
import { BOARD_LABELS, type BoardKind } from './types';

let backend: BackendManager;
let serialTerminal: SerialTerminal;
let fileWatcher: FileWatcher;
let outputChannel: vscode.OutputChannel;
let statusBarItem: vscode.StatusBarItem;

export function activate(context: vscode.ExtensionContext) {
  outputChannel = vscode.window.createOutputChannel('Velxio');
  backend = new BackendManager(outputChannel);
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

        // Persist in velxio.toml if the project has one
        const workspaceRoot = getWorkspaceRoot();
        if (workspaceRoot) {
          const config = new ProjectConfig(workspaceRoot);
          if (config.readVelxioToml()) {
            await config.createDefaultConfig(boardKind);
          }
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
  }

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
    { dispose: () => { void backend.stop(); } },
  );

  outputChannel.appendLine('Velxio extension activated');
}

export function deactivate() {
  void backend?.stop();
  fileWatcher?.stop();
}

// ── Helpers ─────────────────────────────────────────────────────────────────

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
  panel.onSerialOutput((text) => serialTerminal.write(text));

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
        await backend.start();
        panel.setApiBase(backend.apiBase);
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

  // Arduino: compile via the local backend
  try {
    const files = await config.getSketchFiles();
    if (!files.some((f) => f.name.endsWith('.ino'))) {
      throw new Error('No .ino sketch found in the workspace.');
    }
    panel.compileStatus('compiling');
    await backend.start();

    outputChannel.appendLine(`[Compile] Compiling ${files.length} file(s) for ${board} (${getBoardFqbn(board)})...`);

    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Velxio: Compiling...' },
      async () => {
        const response = await fetch(`${backend.apiBase}/compile/`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            files: files.map(f => ({ name: f.name, content: f.content })),
            board_fqbn: getBoardFqbn(board),
            board_kind: board,
          }),
        });
        if (!response.ok) {
          const body = await response.text();
          let detail = body;
          try { detail = (JSON.parse(body) as { detail?: string }).detail ?? body; } catch { /* plain text */ }
          throw new Error(`${detail || 'Compilation failed'} (HTTP ${response.status})`);
        }
        return await response.json() as CompileResponse;
      },
    );

    if (result.stdout) outputChannel.appendLine(result.stdout);
    if (result.stderr) outputChannel.appendLine(result.stderr);
    if (!result.success) {
      throw new Error(result.error || firstErrorLine(result.stderr) || 'Compilation failed');
    }
    if (result.hex_content) {
      panel.loadHex(result.hex_content, board);
    } else if (result.binary_content) {
      panel.loadBinary(result.binary_content, board);
    } else {
      throw new Error('The backend returned no firmware.');
    }
    panel.compileStatus('success');
    outputChannel.appendLine('[Compile] Success — firmware loaded into the simulator');
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    panel.compileStatus('error', msg);
    outputChannel.appendLine(`[Compile] Error: ${msg}`);
    const choice = await vscode.window.showErrorMessage(`Velxio: compilation failed. ${msg}`, 'Show Output');
    if (choice === 'Show Output') outputChannel.show(true);
    return false;
  }
}

interface CompileResponse {
  success: boolean;
  hex_content?: string | null;
  binary_content?: string | null;
  stdout?: string;
  stderr?: string;
  error?: string | null;
}

function firstErrorLine(stderr?: string): string | undefined {
  return stderr?.split(/\r?\n/).find((l) => /error/i.test(l))?.trim();
}

function getBoardFqbn(board: BoardKind): string {
  const fqbnMap: Record<string, string> = {
    'arduino-uno': 'arduino:avr:uno',
    'arduino-nano': 'arduino:avr:nano:cpu=atmega328',
    'arduino-mega': 'arduino:avr:mega',
    'raspberry-pi-pico': 'rp2040:rp2040:rpipico',
    'pi-pico-w': 'rp2040:rp2040:rpipicow',
    'esp32': 'esp32:esp32:esp32',
    'esp32-s3': 'esp32:esp32:esp32s3',
    'esp32-c3': 'esp32:esp32:esp32c3',
    'attiny85': 'ATTinyCore:avr:attinyx5:chip=85,clock=internal16mhz',
  };
  return fqbnMap[board] ?? 'arduino:avr:uno';
}
