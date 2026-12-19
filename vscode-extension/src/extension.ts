/**
 * Velxio VS Code Extension — Entry point
 *
 * Compile with the local Velxio backend (FastAPI, spawned by BackendManager —
 * inside WSL2 on Windows, natively elsewhere) and simulate in a webview that
 * runs the real Velxio canvas: avr8js / rp2040js in the webview, ESP32-family
 * boards in the backend's QEMU over its WebSocket. Arduino sketches build with
 * arduino-cli or ESP-IDF, Cargo projects with the backend's Rust lane. Serial
 * output streams to a VS Code terminal. No account, no Docker.
 *
 * The canvas appears in three places, all running the same bundle:
 *  - the side panel (velxio.openSimulator / Run) for a folder project,
 *  - the .vlx custom editor (default for *.vlx), editable and saved as .vlx,
 *  - the diagram.json custom editor ("Open in Velxio"), a view of the folder.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { SimulatorPanel } from './SimulatorPanel';
import { BackendManager, toWslPath, type BackendState } from './BackendManager';
import { runRustSimulation } from './RustSimulationPanel';
import { exportRustProject, readRustFiles } from './exportRustProject';
import { ProjectConfig } from './ProjectConfig';
import { SerialTerminal } from './SerialTerminal';
import { FileWatcher } from './FileWatcher';
import { WebviewProxy } from './WebviewProxy';
import { IntelliSense } from './IntelliSense';
import { newProject } from './newProject';
import { CanvasSession, registerCanvasEditors, VLX_EDITOR, DIAGRAM_EDITOR, type CanvasHost } from './CanvasEditors';
import { VelxioView } from './VelxioView';
import {
  offerOpenFolder, pickExtractFolder, workspacePayload, writeExtractedProject,
  type VlxPayload, type WokwiExport,
} from './vlxTools';
import {
  BOARD_FQBN, BOARD_LABELS, RUST_BOARDS, isEsp32Board,
  type BoardKind, type LanguageMode, type SimTarget,
} from './types';

let backend: BackendManager;
let webviewProxy: WebviewProxy;
let intelliSense: IntelliSense;
let serialTerminal: SerialTerminal;
let fileWatcher: FileWatcher;
let outputChannel: vscode.OutputChannel;
let boardStatus: vscode.StatusBarItem;
let backendStatus: vscode.StatusBarItem;
let view: VelxioView;
/** Project folder the side panel shows. */
let panelRoot: string | null = null;
/** Where typed serial input goes: whatever started the last run. */
let serialSink: { serialInput(text: string): void } | null = null;

/** What activate() returns: a small read-only API for integration tests. */
export interface VelxioApi {
  /** Serial output received from the simulation since the last run started (capped). */
  serialOutput(): string;
  /** API base the webview uses, or '' before the backend started. */
  apiBase(): string;
  /** Open canvas editors (for tests): kind, document and whether it runs. */
  canvasSessions(): Array<{ kind: string; uri: string; running: boolean }>;
  /** The canvas of an open custom editor as .vlx payload / Wokwi export (for tests). */
  canvasRequest(uri: vscode.Uri, op: 'vlxPayload' | 'wokwiDiagram' | 'testView'): Promise<unknown>;
  /** With VELXIO_E2E_HOOKS=1: move the canvas's first part like a drag (for tests). */
  canvasTestMove(uri: vscode.Uri, dx: number, dy: number): void;
  /** With VELXIO_E2E_HOOKS=1: a middle-button pan gesture on the canvas (for tests). */
  canvasTestPan(uri: vscode.Uri, dx: number, dy: number, on?: 'canvas' | 'board' | 'part'): void;
}

let serialLog = '';

export function activate(context: vscode.ExtensionContext): VelxioApi {
  outputChannel = vscode.window.createOutputChannel('Velxio');
  backend = new BackendManager(outputChannel, context.extensionPath);
  webviewProxy = new WebviewProxy((line) => outputChannel.appendLine(line));
  intelliSense = new IntelliSense(context.extensionPath, (line) => outputChannel.appendLine(line), context);
  serialTerminal = new SerialTerminal();
  fileWatcher = new FileWatcher();

  // ── Status bar: board (→ Select Board) and backend (→ restart / log) ───────
  boardStatus = vscode.window.createStatusBarItem('velxio.board', vscode.StatusBarAlignment.Left, 50);
  boardStatus.name = 'Velxio Board';
  boardStatus.command = 'velxio.selectBoard';
  boardStatus.tooltip = 'Velxio board — click to change';
  backendStatus = vscode.window.createStatusBarItem('velxio.backend', vscode.StatusBarAlignment.Left, 49);
  backendStatus.name = 'Velxio Backend';
  backendStatus.command = 'velxio.backendMenu';
  updateBackendStatus(backend.state);

  view = new VelxioView(context.extensionPath, () => projectRootFor(), () => backend.state);
  const treeView = vscode.window.createTreeView('velxio.project', { treeDataProvider: view, showCollapseAll: true });

  context.subscriptions.push(
    backend.onDidChangeState((s) => { updateBackendStatus(s); view.refresh(); }),
    treeView,
    registerCanvasEditors(context.extensionUri, canvasHost),
  );

  // Serial terminal input → whatever is running.
  context.subscriptions.push(serialTerminal.onInput((text) => serialSink?.serialInput(text)));

  // ── Commands ──────────────────────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand('velxio.openSimulator', async (uri?: vscode.Uri) => {
      const root = projectRootFor(uri);
      openPanel(context, root);
      updateStatusBar();
    }),

    vscode.commands.registerCommand('velxio.openInVelxio', async (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (!target) return;
      const name = path.basename(target.fsPath);
      if (target.fsPath.endsWith('.vlx')) {
        await vscode.commands.executeCommand('vscode.openWith', target, VLX_EDITOR);
      } else if (name === 'diagram.json') {
        await vscode.commands.executeCommand('vscode.openWith', target, DIAGRAM_EDITOR);
      } else {
        await vscode.commands.executeCommand('velxio.openSimulator', target);
      }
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
        const apiBase = await startBackend();
        SimulatorPanel.current?.setApiBase(apiBase);
        for (const s of CanvasSession.sessions) s.setApiBase(apiBase);
        void vscode.window.showInformationMessage(`Velxio backend running at ${backend.apiBase}`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Velxio backend failed to start: ${err instanceof Error ? err.message : err}`);
      }
    }),

    vscode.commands.registerCommand('velxio.showLog', () => outputChannel.show(true)),

    vscode.commands.registerCommand('velxio.backendMenu', async () => {
      const items: Array<vscode.QuickPickItem & { cmd: string }> = [
        { label: '$(debug-restart) Restart Backend', cmd: 'velxio.restartBackend' },
        { label: '$(output) Show Log', cmd: 'velxio.showLog' },
        { label: '$(tools) Set Up WSL Backend', cmd: 'velxio.setupWslBackend' },
      ];
      if (backend.state === 'stopped' || backend.state === 'error') {
        items.unshift({ label: '$(play) Start Backend', cmd: 'velxio.startBackend' });
      }
      const pick = await vscode.window.showQuickPick(items, {
        title: `Velxio backend: ${backend.state} (${BackendManager.configuredHost()})`,
      });
      if (pick) await vscode.commands.executeCommand(pick.cmd);
    }),

    vscode.commands.registerCommand('velxio.startBackend', async () => {
      try {
        await startBackend();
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
      await generateIntelliSenseWithoutBuild(root);
    }, backend.resolveBackendDir())),

    vscode.commands.registerCommand('velxio.runRustSimulation', runRustSimulation),

    vscode.commands.registerCommand('velxio.exportRustProject', exportRustProject),

    vscode.commands.registerCommand('velxio.compile', async (uri?: vscode.Uri) => {
      const root = projectRootFor(uri);
      const panel = await openReadyPanel(context, root);
      if (root) await compileAndLoad(panel, workspaceSource(root));
    }),

    vscode.commands.registerCommand('velxio.run', async (uri?: vscode.Uri) => {
      // A .vlx (from the explorer, or the active custom editor) runs in its
      // own editor; anything else runs the folder project in the side panel.
      const target = uri instanceof vscode.Uri ? uri : undefined;
      if (target?.fsPath.endsWith('.vlx')) {
        const session = await openCanvas(target, VLX_EDITOR);
        if (session) await runCanvas(session);
        return;
      }
      if (!target && CanvasSession.active) {
        await runCanvas(CanvasSession.active);
        return;
      }
      const root = projectRootFor(target);
      if (!root) {
        void vscode.window.showErrorMessage('Velxio: open a folder containing your sketch first.');
        return;
      }
      const panel = await openReadyPanel(context, root);
      const loaded = await compileAndLoad(panel, workspaceSource(root));
      if (!loaded) return;
      startRun(panel, new ProjectConfig(root).getBoard());
    }),

    vscode.commands.registerCommand('velxio.stop', () => {
      SimulatorPanel.current?.stop();
      for (const s of CanvasSession.sessions) if (s.running) s.stop();
    }),

    vscode.commands.registerCommand('velxio.selectBoard', async () => {
      const boards = Object.entries(BOARD_LABELS) as [BoardKind, string][];
      const items = boards.map(([kind, label]) => ({ label, description: kind }));

      const selected = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select a board',
        title: 'Velxio: Select Board',
      });
      if (!selected) return;
      const boardKind = selected.description as BoardKind;

      // Persist the choice in velxio.toml (created if missing) so the
      // compile, the panel and IntelliSense all agree on the board.
      const root = projectRootFor();
      if (root) {
        new ProjectConfig(root).setBoard(boardKind);
        if (IntelliSense.autoEnabled() && root === getWorkspaceRoot()) void refreshIntelliSense(root, false);
      }
      updateStatusBar();
      view.refresh();
      if (root && root === panelRoot) SimulatorPanel.current?.setBoard(boardKind);
    }),

    vscode.commands.registerCommand('velxio.extractVlx', async (uri?: vscode.Uri) => {
      const vlx = uri instanceof vscode.Uri ? uri : CanvasSession.active?.document.uri;
      if (!vlx || !vlx.fsPath.endsWith('.vlx')) {
        void vscode.window.showErrorMessage('Velxio: select a .vlx file to extract.');
        return;
      }
      try {
        const session = await openCanvas(vlx, VLX_EDITOR);
        if (!session) return;
        const data = await session.request<WokwiExport>('wokwiDiagram');
        const dir = await pickExtractFolder(vlx);
        if (!dir) return;
        const written = writeExtractedProject(dir, data);
        outputChannel.appendLine(`[Extract] ${vlx.fsPath} → ${dir}: ${written.join(', ')}`);
        await generateIntelliSenseWithoutBuild(dir);
        void offerOpenFolder(dir, `Extracted ${written.length} files to ${dir}.`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Velxio could not extract the project. ${err instanceof Error ? err.message : err}`);
      }
    }),

    vscode.commands.registerCommand('velxio.exportWorkspaceVlx', async (uri?: vscode.Uri) => {
      const root = projectRootFor(uri instanceof vscode.Uri ? uri : undefined);
      if (!root) {
        void vscode.window.showErrorMessage('Velxio: open a project folder first.');
        return;
      }
      try {
        const cfg = new ProjectConfig(root);
        const language = cfg.getLanguageMode();
        const files = language === 'rust' ? await readRustFiles(vscode.Uri.file(root)) : await cfg.getSketchFiles();
        const panel = await openReadyPanel(context, root);
        const canvas = await panel.request<VlxPayload>('vlxPayload');
        const payload = workspacePayload(canvas, root, cfg.getBoard(), language, files);
        const target = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.file(path.join(root, `${path.basename(root)}.vlx`)),
          filters: { 'Velxio project': ['vlx'] },
          title: 'Export Workspace as .vlx',
        });
        if (!target) return;
        await vscode.workspace.fs.writeFile(target, Buffer.from(JSON.stringify(payload, null, 2), 'utf-8'));
        const choice = await vscode.window.showInformationMessage(
          `Exported ${files.length} files and the circuit to ${path.basename(target.fsPath)}.`, 'Open',
        );
        if (choice === 'Open') await vscode.commands.executeCommand('vscode.openWith', target, VLX_EDITOR);
      } catch (err) {
        void vscode.window.showErrorMessage(`Velxio could not export the workspace. ${err instanceof Error ? err.message : err}`);
      }
    }),

    vscode.commands.registerCommand('velxio.openExample', async (id?: string, title?: string) => {
      if (typeof id !== 'string') return;
      // An untitled .vlx naming the example; the canvas loads it and turns
      // the document into the full project (unsaved until the user saves).
      const slug = (title ?? id).replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'example';
      const base = getWorkspaceRoot() ?? (process.env.USERPROFILE || process.env.HOME || '.');
      const uri = vscode.Uri.file(path.join(base, `${slug}.vlx`)).with({ scheme: 'untitled' });
      const doc = await vscode.workspace.openTextDocument(uri);
      if (doc.getText().trim() === '') {
        const edit = new vscode.WorkspaceEdit();
        edit.insert(uri, new vscode.Position(0, 0), JSON.stringify({ format: 'velxio-project', version: 1, velxioExample: id }));
        await vscode.workspace.applyEdit(edit);
      }
      await vscode.commands.executeCommand('vscode.openWith', uri, VLX_EDITOR);
    }),

    vscode.commands.registerCommand('velxio.refreshView', () => { void updateProjectContext(); view.refresh(); }),
  );

  // ── Auto-activation ───────────────────────────────────────────────────────

  updateStatusBar();
  void updateProjectContext();
  const workspaceRoot = getWorkspaceRoot();
  if (workspaceRoot && IntelliSense.autoEnabled() && new ProjectConfig(workspaceRoot).isVelxioProject()) {
    void refreshIntelliSense(workspaceRoot, false);
  }

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => updateStatusBar()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { void updateProjectContext(); updateStatusBar(); view.refresh(); }),
  );

  // A sketch whose #include set changed may pull in another library
  // (arduino-cli adds library include dirs per sketch): regenerate.
  let includeSignature = '';
  context.subscriptions.push(vscode.workspace.onDidSaveTextDocument((doc) => {
    if (/(^|[\\/])(velxio\.toml|diagram\.json|Cargo\.toml)$/.test(doc.fileName)) {
      updateStatusBar();
      view.refresh();
    }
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

  // Re-send diagram.json to an open panel when the file changes on disk; keep
  // the explorer menus' project-folder list current.
  const diagramWatcher = vscode.workspace.createFileSystemWatcher('**/diagram.json');
  const resendDiagram = (uri: vscode.Uri) => {
    const panel = SimulatorPanel.current;
    if (!panel?.ready || !panelRoot || path.dirname(uri.fsPath) !== panelRoot) return;
    const diagram = new ProjectConfig(panelRoot).readDiagramJson();
    if (diagram) panel.postMessage({ type: 'setDiagram', diagram });
  };
  diagramWatcher.onDidChange(resendDiagram);
  diagramWatcher.onDidCreate(resendDiagram);
  const markerWatcher = vscode.workspace.createFileSystemWatcher('**/{velxio.toml,diagram.json,Cargo.toml,*.ino,*.vlx}', false, true, false);
  markerWatcher.onDidCreate(() => { void updateProjectContext(); view.refresh(); });
  markerWatcher.onDidDelete(() => { void updateProjectContext(); view.refresh(); });

  // ── Cleanup ───────────────────────────────────────────────────────────────

  context.subscriptions.push(
    outputChannel,
    boardStatus,
    backendStatus,
    serialTerminal,
    fileWatcher,
    diagramWatcher,
    markerWatcher,
    { dispose: () => { webviewProxy.stop(); void backend.stop(); } },
  );

  outputChannel.appendLine('Velxio extension activated');
  return {
    serialOutput: () => serialLog,
    apiBase: () => (backend.ready ? webviewProxy.apiBase : ''),
    canvasSessions: () => [...CanvasSession.sessions].map((s) => ({
      kind: s.kind, uri: s.document.uri.toString(), running: s.running, ...s.stats,
    })),
    canvasRequest: async (uri, op) => {
      const s = CanvasSession.forDocument(uri);
      if (!s) throw new Error(`No canvas editor for ${uri.toString()}`);
      return s.request(op);
    },
    canvasTestMove: (uri, dx, dy) => CanvasSession.forDocument(uri)?.post({ type: 'testMove', dx, dy }),
    canvasTestPan: (uri, dx, dy, on) => CanvasSession.forDocument(uri)?.post({ type: 'testPan', dx, dy, on }),
  };
}

export function deactivate() {
  webviewProxy?.stop();
  void backend?.stop();
  fileWatcher?.stop();
}

// ── Canvas editors (.vlx, diagram.json) ─────────────────────────────────────

const canvasHost: CanvasHost = {
  run: (session) => runCanvas(session),
  serial: (text) => {
    serialTerminal.write(text);
    serialLog = (serialLog + text).slice(-64 * 1024);
  },
  simulationState: (_session, running) => setRunningContext(running),
  log: (line) => outputChannel.appendLine(line),
  // The backend is started on Run, not on open: opening a .vlx should not
  // boot WSL. A backend that is already up is handed over straight away.
  prepare: async (session) => {
    if (backend.ready) session.setApiBase(webviewProxy.apiBase);
  },
  diagramBoard: (root) => new ProjectConfig(root).getBoard(),
  activeChanged: () => {
    void vscode.commands.executeCommand('setContext', 'velxio.canvasActive', !!CanvasSession.active);
    if (boardStatus) updateStatusBar();
  },
};

/** Open `uri` in a canvas editor (or find the open one) and wait for its webview. */
async function openCanvas(uri: vscode.Uri, viewType: string): Promise<CanvasSession | undefined> {
  let session = CanvasSession.forDocument(uri);
  if (!session) {
    await vscode.commands.executeCommand('vscode.openWith', uri, viewType);
    for (let i = 0; i < 100 && !session; i++) {
      await new Promise((r) => setTimeout(r, 100));
      session = CanvasSession.forDocument(uri);
    }
  }
  if (!session) {
    void vscode.window.showErrorMessage(`Velxio could not open ${path.basename(uri.fsPath)}.`);
    return undefined;
  }
  await session.whenReady();
  return session;
}

/** Build what a canvas editor shows and run it there. */
async function runCanvas(session: CanvasSession): Promise<void> {
  let source: BuildSource;
  if (session.kind === 'diagram') {
    source = workspaceSource(session.folder);
  } else {
    await session.flushEdits();
    try {
      source = vlxSource(session.document.getText(), path.basename(session.document.uri.fsPath));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      session.compileStatus('error', msg);
      void vscode.window.showErrorMessage(`Velxio: ${msg}`);
      return;
    }
  }
  const loaded = await compileAndLoad(session, source);
  if (loaded) startRun(session, source.board);
}

function startRun(target: SimTarget & { serialInput(text: string): void }, board: BoardKind): void {
  serialTerminal.open(BOARD_LABELS[board] ?? board);
  serialLog = '';
  serialSink = target;
  target.start();
}

// ── Build sources ───────────────────────────────────────────────────────────

/** What to build: a folder project or the sources inside a .vlx. */
interface BuildSource {
  label: string;
  board: BoardKind;
  language: LanguageMode;
  /** Folder project root (IntelliSense refresh); null for a .vlx. */
  root: string | null;
  firmwarePath: string | null;
  files(): Promise<Array<{ name: string; content: string }>>;
}

function workspaceSource(root: string): BuildSource {
  const config = new ProjectConfig(root);
  const language = config.getLanguageMode();
  return {
    label: path.basename(root),
    board: config.getBoard(),
    language,
    root,
    firmwarePath: config.getFirmwarePath(),
    files: () => (language === 'rust' ? readRustFiles(vscode.Uri.file(root)) : config.getSketchFiles()),
  };
}

function vlxSource(text: string, label: string): BuildSource {
  let payload: VlxPayload;
  try {
    payload = JSON.parse(text) as VlxPayload;
  } catch (err) {
    throw new Error(`${label} is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  const board = payload.boards?.find((b) => b.id === payload.activeBoardId) ?? payload.boards?.[0];
  if (!board) throw new Error(`${label} has no board.`);
  if (!(board.boardKind in BOARD_FQBN)) {
    throw new Error(`${label} uses the board "${board.boardKind}", which this extension cannot build.`);
  }
  const mode = board.languageMode === 'micropython' || board.languageMode === 'rust' ? board.languageMode : 'arduino';
  const files = payload.fileGroups?.[board.activeFileGroupId] ?? [];
  return {
    label,
    board: board.boardKind as BoardKind,
    language: mode,
    root: null,
    firmwarePath: null,
    files: async () => files.map((f) => ({ name: f.name, content: f.content })),
  };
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

/** IntelliSense for a project that was just written (no build: ESP32 sketches wait for their first open). */
async function generateIntelliSenseWithoutBuild(root: string): Promise<void> {
  const cfg = new ProjectConfig(root);
  const board = cfg.getBoard();
  const language = cfg.getLanguageMode();
  if (language === 'rust' || !isEsp32Board(board)) {
    await intelliSense.generate({ root, board, language, interactive: false });
  }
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

/**
 * The Velxio project a file belongs to: the nearest folder (up to its
 * workspace folder) with velxio.toml, diagram.json, Cargo.toml or a sketch.
 * Without a file: the active editor's, else the first workspace folder.
 */
function projectRootFor(uri?: vscode.Uri): string | null {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  const wsRoot = getWorkspaceRoot();
  if (target?.scheme === 'file') {
    const folder = vscode.workspace.getWorkspaceFolder(target)?.uri.fsPath;
    let dir = isDirectory(target.fsPath) ? target.fsPath : path.dirname(target.fsPath);
    for (;;) {
      if (new ProjectConfig(dir).isVelxioProject()) return dir;
      const parent = path.dirname(dir);
      if (!folder || dir === folder || parent === dir || !parent.startsWith(folder)) break;
      dir = parent;
    }
    if (folder) return folder;
  }
  return wsRoot;
}

function isDirectory(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function updateStatusBar(): void {
  const canvas = CanvasSession.active;
  if (canvas?.kind === 'vlx') {
    // A .vlx carries its own board; it changes on the canvas, not in velxio.toml.
    let kind = '';
    try {
      const p = JSON.parse(canvas.document.getText()) as VlxPayload;
      kind = (p.boards?.find((b) => b.id === p.activeBoardId) ?? p.boards?.[0])?.boardKind ?? '';
    } catch { /* half-typed JSON: keep the item without a board */ }
    boardStatus.text = `$(circuit-board) ${BOARD_LABELS[kind as BoardKind] ?? (kind || '.vlx')}`;
    boardStatus.tooltip = 'Board of this .vlx — change it on the canvas';
    boardStatus.command = undefined;
    boardStatus.show();
    updateBackendStatus(backend.state, true);
    return;
  }
  boardStatus.tooltip = 'Velxio board — click to change';
  boardStatus.command = 'velxio.selectBoard';
  const root = canvas?.kind === 'diagram' ? canvas.folder : projectRootFor();
  const isProject = !!root && new ProjectConfig(root).isVelxioProject();
  if (isProject) {
    const board = new ProjectConfig(root).getBoard();
    boardStatus.text = `$(circuit-board) ${BOARD_LABELS[board] ?? board}`;
    boardStatus.show();
  } else {
    boardStatus.hide();
  }
  updateBackendStatus(backend.state, isProject);
}

function updateBackendStatus(state: BackendState, isProject?: boolean): void {
  const icons: Record<BackendState, string> = {
    stopped: '$(circle-outline)', starting: '$(sync~spin)', ready: '$(pass-filled)', error: '$(error)',
  };
  backendStatus.text = `${icons[state]} Velxio`;
  backendStatus.tooltip = `Velxio backend: ${state} (${BackendManager.configuredHost()}${backend.ready ? `, ${backend.apiBase}` : ''}) — click to restart or show the log`;
  backendStatus.backgroundColor = state === 'error' ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
  const project = isProject ?? (() => {
    const root = projectRootFor();
    return !!root && new ProjectConfig(root).isVelxioProject();
  })();
  if (project || state !== 'stopped' || CanvasSession.sessions.size > 0) backendStatus.show();
  else backendStatus.hide();
}

function setRunningContext(running: boolean): void {
  const any = running || !!SimulatorPanel.current?.running || [...CanvasSession.sessions].some((s) => s.running);
  void vscode.commands.executeCommand('setContext', 'velxio.running', any);
}

/** Context keys the menus use: velxio.isProject and velxio.projectFolders. */
async function updateProjectContext(): Promise<void> {
  const root = getWorkspaceRoot();
  const isProject = !!root && new ProjectConfig(root).isVelxioProject();
  const markers = await vscode.workspace.findFiles(
    '**/{velxio.toml,diagram.json,Cargo.toml,*.ino}', '{**/node_modules/**,**/target/**,**/.git/**}', 500,
  );
  const dirs = new Set<string>();
  for (const m of markers) {
    const dir = vscode.Uri.file(path.dirname(m.fsPath));
    dirs.add(dir.fsPath);
    dirs.add(dir.path);
  }
  await vscode.commands.executeCommand('setContext', 'velxio.isProject', isProject || markers.length > 0);
  await vscode.commands.executeCommand('setContext', 'velxio.projectFolders', [...dirs]);
}

/** Open (or reveal) the simulator panel for `root` and make sure its listeners are wired. */
function openPanel(context: vscode.ExtensionContext, root: string | null): SimulatorPanel {
  const { panel, created } = SimulatorPanel.createOrShow(context.extensionUri);
  const changed = root !== panelRoot;
  panelRoot = root;
  if (created) setupPanelListeners(panel);
  else if (changed && panel.ready) void sendProjectToPanel(panel);
  return panel;
}

/** Open the panel and wait until the webview reported ready + got its project. */
async function openReadyPanel(context: vscode.ExtensionContext, root: string | null): Promise<SimulatorPanel> {
  const panel = openPanel(context, root);
  await panel.whenInitialized;
  return panel;
}

async function sendProjectToPanel(panel: SimulatorPanel): Promise<void> {
  if (!panelRoot) return;
  const config = new ProjectConfig(panelRoot);
  panel.setBoard(config.getBoard());
  const diagram = config.readDiagramJson();
  if (diagram) panel.postMessage({ type: 'setDiagram', diagram });
}

function setupPanelListeners(panel: SimulatorPanel): void {
  // Serial output → VS Code terminal
  panel.onSerialOutput((text) => {
    serialTerminal.write(text);
    serialLog = (serialLog + text).slice(-64 * 1024);
  });

  panel.onSimulationState((running) => setRunningContext(running));

  // Buttons inside the webview
  panel.onCommand((command) => {
    if (command === 'run') void vscode.commands.executeCommand('velxio.run', panelRoot ? vscode.Uri.file(panelRoot) : undefined);
    if (command === 'compile') void vscode.commands.executeCommand('velxio.compile', panelRoot ? vscode.Uri.file(panelRoot) : undefined);
    if (command === 'stop') panel.stop();
  });

  panel.onLog(({ level, message }) => outputChannel.appendLine(`[webview:${level}] ${message}`));
  panel.onDidDispose(() => {
    if (serialSink === panel) serialSink = null;
    setRunningContext(false);
  });

  // When the webview is ready: start the backend (its URL is injected so
  // in-panel requests such as library lookups reach it), then send the board
  // and the project's diagram.
  panel.setInitializer(async () => {
    if (vscode.workspace.getConfiguration('velxio').get<boolean>('autoStartBackend', true)) {
      try {
        panel.setApiBase(await startBackend());
      } catch (err) {
        outputChannel.appendLine(`[Backend] Failed to start: ${err instanceof Error ? err.message : err}`);
      }
    }
    await sendProjectToPanel(panel);
    updateStatusBar();
  });
}

/**
 * Compile `source` (or load its prebuilt firmware) and hand the program to
 * `target`. Returns true when a program was loaded.
 */
async function compileAndLoad(target: SimTarget, source: BuildSource): Promise<boolean> {
  const { board, language } = source;

  // Pre-compiled firmware
  if (source.firmwarePath) {
    outputChannel.appendLine(`[Compile] Loading pre-compiled firmware: ${source.firmwarePath}`);
    const data = fs.readFileSync(source.firmwarePath);
    if (source.firmwarePath.endsWith('.hex')) {
      target.loadHex(data.toString('utf-8'), board);
    } else {
      target.loadBinary(data.toString('base64'), board);
    }
    return true;
  }

  // MicroPython: the webview loads the interpreter and the .py files itself
  if (language === 'micropython') {
    target.loadMicroPython(await source.files(), board);
    return true;
  }

  try {
    const fqbn = BOARD_FQBN[board] ?? 'arduino:avr:uno';
    const files = await source.files();
    let request: Record<string, unknown>;
    if (language === 'rust') {
      // Cargo project → the backend's Rust (esp-hal) lane.
      if (!RUST_BOARDS.has(board)) {
        throw new Error(`Rust builds target the ESP32-C3/C6/S3; "${board}" is not one of them.`);
      }
      if (!files.some((f) => f.name === 'Cargo.toml')) throw new Error(`${source.label} has no Cargo.toml.`);
      request = { files, board_fqbn: fqbn, board_kind: board, language: 'rust' };
    } else {
      if (!files.some((f) => f.name.endsWith('.ino'))) {
        throw new Error(`No .ino sketch found in ${source.label}.`);
      }
      request = { files, board_fqbn: fqbn, board_kind: board };
    }

    target.compileStatus('compiling');
    target.setApiBase(await startBackend());
    outputChannel.appendLine(
      `[Compile] ${language} build of ${files.length} file(s) from ${source.label} for ${board} (${fqbn}) on the ${backend.host} backend...`,
    );

    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Velxio: building ${language === 'rust' ? 'Rust' : 'sketch'} for ${BOARD_LABELS[board] ?? board}`,
        cancellable: true,
      },
      (progress, token) => runCompileJob(request, progress, token, (s) => target.compileStatus('compiling', s)),
    );

    if (result.stdout) outputChannel.appendLine(result.stdout);
    if (result.stderr) outputChannel.appendLine(result.stderr);
    if (!result.success) {
      throw new Error(result.error || firstErrorLine(result.stderr) || 'Compilation failed');
    }
    if (result.hex_content) {
      target.loadHex(result.hex_content, board);
    } else if (result.binary_content) {
      target.loadBinary(result.binary_content, board, result.firmware_kind ?? null);
    } else {
      throw new Error('The backend returned no firmware.');
    }
    if (isEsp32Board(board)) {
      outputChannel.appendLine('[Compile] ESP32 firmware: the board runs in QEMU on the backend (WebSocket).');
    }
    target.compileStatus('success');
    outputChannel.appendLine('[Compile] Success — firmware loaded into the simulator');
    // A green build may have resolved new libraries (or made the first
    // ESP-IDF build dir): keep IntelliSense on the same flags.
    if (IntelliSense.autoEnabled() && language !== 'rust' && source.root && source.root === getWorkspaceRoot()) {
      void refreshIntelliSense(source.root, false);
    }
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    target.compileStatus('error', msg);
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
