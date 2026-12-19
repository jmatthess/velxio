/**
 * Custom editors that show the Velxio canvas for a file:
 *
 *  - velxio.vlxEditor (default for *.vlx): the project in the file, editable.
 *    A CustomTextEditorProvider: the .vlx text document is the model, so
 *    VS Code provides dirty state, Ctrl+S, revert, hot exit, undo/redo and
 *    "Reopen Editor With… → Text Editor". Each canvas change arrives from
 *    the webview as the whole new .vlx (the web app's own exporter) and is
 *    applied as one document edit; a document change that did not come from
 *    the canvas (undo, revert, an edit in the text editor, a change on disk)
 *    is pushed back to the canvas.
 *
 *  - velxio.diagramEditor (optional for diagram.json): the folder's project
 *    on the canvas, run against the folder's sources. Canvas changes are not
 *    written back: diagram.json stays a file the user owns, since the
 *    Wokwi → Velxio import is not lossless in reverse.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { buildWebviewHtml, webviewOptions } from './webviewHtml';
import type { BoardKind, FromWebviewMessage, SimTarget, ToWebviewMessage } from './types';
import { saveSchematic } from './saveSchematic';

export type CanvasKind = 'vlx' | 'diagram';

/** What the extension does for a canvas session (run, serial, logging). */
export interface CanvasHost {
  run(session: CanvasSession): Promise<void>;
  serial(text: string): void;
  simulationState(session: CanvasSession, running: boolean): void;
  log(line: string): void;
  /** Called once the webview is ready, before the document is sent. */
  prepare(session: CanvasSession): Promise<void>;
  /** For diagram sessions: the sources and board the canvas should show. */
  diagramBoard(root: string): BoardKind;
  /** A canvas editor opened, closed, or became active/inactive. */
  activeChanged(): void;
}

/** One open custom editor: a webview showing one document. */
export class CanvasSession implements SimTarget {
  private static readonly all = new Set<CanvasSession>();
  private static lastActive: CanvasSession | undefined;
  private static clipboard: unknown;
  private ready = false;
  private nextRequest = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly readyWaiters: Array<() => void> = [];
  /**
   * Content keys (see contentKey) of canvas edits whose document change has
   * not been seen yet, oldest first. A document change matching one of them
   * is the canvas's own echo and is not sent back. Compared as parsed JSON,
   * not text: VS Code converts the edit to the document's line endings (a
   * CRLF .vlx), and several edits can be in flight at once.
   */
  private readonly fromCanvas: string[] = [];
  /** The newest edit's application, awaited before a build reads the document. */
  private applying: Thenable<unknown> = Promise.resolve();
  running = false;
  /** Document → canvas sends and canvas → document edits (log and tests). */
  readonly stats = { documentsSent: 0, editsReceived: 0 };

  /** The custom editor the user is in (or was last in, while it stays visible). */
  static get active(): CanvasSession | undefined {
    const s = CanvasSession.lastActive;
    return s && s.panel.active ? s : undefined;
  }

  static forDocument(uri: vscode.Uri): CanvasSession | undefined {
    for (const s of CanvasSession.all) if (s.document.uri.toString() === uri.toString()) return s;
    return undefined;
  }

  static get sessions(): ReadonlySet<CanvasSession> { return CanvasSession.all; }

  constructor(
    readonly kind: CanvasKind,
    readonly document: vscode.TextDocument,
    readonly panel: vscode.WebviewPanel,
    private readonly host: CanvasHost,
    extensionUri: vscode.Uri,
  ) {
    CanvasSession.all.add(this);
    panel.webview.options = webviewOptions(extensionUri);
    panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'icon.png');
    panel.webview.html = buildWebviewHtml(panel.webview, extensionUri, kind);

    const subs: vscode.Disposable[] = [];
    subs.push(panel.webview.onDidReceiveMessage((m: FromWebviewMessage) => void this.onMessage(m)));
    subs.push(panel.onDidChangeViewState(() => {
      if (panel.active) CanvasSession.lastActive = this;
      if (panel.visible) this.sendClipboard();
      host.activeChanged();
    }));
    subs.push(vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document !== document || e.contentChanges.length === 0) return;
      const key = contentKey(document.getText());
      const echo = key === null ? -1 : this.fromCanvas.indexOf(key);
      if (echo >= 0) {
        this.fromCanvas.splice(0, echo + 1);
        return;
      }
      this.sendDocument();
    }));
    if (panel.active) CanvasSession.lastActive = this;
    panel.onDidDispose(() => {
      CanvasSession.all.delete(this);
      if (CanvasSession.lastActive === this) CanvasSession.lastActive = undefined;
      for (const p of this.pending.values()) p.reject(new Error('The editor was closed.'));
      for (const s of subs) s.dispose();
      host.activeChanged();
    });
    host.activeChanged();
  }

  /** Folder of the document (the project root of a diagram.json). */
  get folder(): string { return path.dirname(this.document.uri.fsPath); }

  post(message: ToWebviewMessage): void {
    if (this.ready) void this.panel.webview.postMessage(message);
  }

  private sendClipboard(): void {
    if (CanvasSession.clipboard !== undefined) {
      this.post({ type: 'setCanvasClipboard', clipboard: CanvasSession.clipboard });
    }
  }

  whenReady(): Promise<void> {
    return this.ready ? Promise.resolve() : new Promise((r) => this.readyWaiters.push(r));
  }

  /** Ask the webview for data computed from its stores. */
  async request<T>(op: 'vlxPayload' | 'wokwiDiagram' | 'testView'): Promise<T> {
    await this.whenReady();
    const id = this.nextRequest++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      void this.panel.webview.postMessage({ type: 'request', id, op } satisfies ToWebviewMessage);
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('The Velxio canvas did not answer.'));
      }, 15000);
    });
  }

  /** Wait until every canvas edit received so far is in the document. */
  async flushEdits(): Promise<void> {
    await this.applying;
  }

  // SimTarget
  loadHex(hex: string, board: BoardKind): void { this.post({ type: 'loadHex', hex, board }); }
  loadBinary(firmwareBase64: string, board: BoardKind, firmwareKind: string | null = null): void {
    this.post({ type: 'loadBinary', firmwareBase64, board, firmwareKind });
  }
  loadMicroPython(files: Array<{ name: string; content: string }>, board: BoardKind): void {
    this.post({ type: 'loadMicroPython', files, board });
  }
  compileStatus(state: 'compiling' | 'success' | 'error', message?: string): void {
    this.post({ type: 'compileStatus', state, message });
  }
  setApiBase(apiBase: string): void { this.post({ type: 'setApiBase', apiBase }); }
  start(): void { this.post({ type: 'start' }); }
  stop(): void { this.post({ type: 'stop' }); }
  serialInput(text: string): void { this.post({ type: 'serialInput', text }); }

  private sendDocument(): void {
    const text = this.document.getText();
    this.stats.documentsSent++;
    this.host.log(`[canvas] document → canvas (${this.kind}, #${this.stats.documentsSent})`);
    if (this.kind === 'vlx') {
      this.post({ type: 'setProject', text });
      return;
    }
    let diagram: unknown;
    try {
      diagram = JSON.parse(text);
    } catch (err) {
      this.post({ type: 'compileStatus', state: 'error', message: `diagram.json is not valid JSON: ${err instanceof Error ? err.message : err}` });
      return;
    }
    this.post({ type: 'setBoard', board: this.host.diagramBoard(this.folder) });
    this.post({ type: 'setDiagram', diagram: diagram as never });
  }

  private async onMessage(msg: FromWebviewMessage): Promise<void> {
    switch (msg.type) {
      case 'saveSchematic':
        await saveSchematic(msg.svg);
        break;
      case 'ready':
        this.ready = true;
        this.sendClipboard();
        try {
          await this.host.prepare(this);
        } catch (err) {
          this.host.log(`[canvas] prepare failed: ${err instanceof Error ? err.message : err}`);
        }
        if (this.kind === 'diagram') {
          this.post({
            type: 'setNote',
            note: 'Showing diagram.json. Changes made on this canvas are not saved to the file; edit diagram.json, or use "Velxio: Export Workspace as .vlx" for an editable project.',
          });
        }
        this.sendDocument();
        for (const w of this.readyWaiters.splice(0)) w();
        break;
      case 'copyCanvas':
        CanvasSession.clipboard = msg.clipboard;
        for (const session of CanvasSession.all) {
          if (session !== this && session.panel.visible) session.sendClipboard();
        }
        break;
      case 'projectEdit': {
        this.stats.editsReceived++;
        this.host.log(`[canvas] canvas → document edit #${this.stats.editsReceived}`);
        if (this.kind !== 'vlx') break;
        const key = contentKey(msg.text);
        if (key === null || key === contentKey(this.document.getText())) break;
        this.fromCanvas.push(key);
        if (this.fromCanvas.length > 50) this.fromCanvas.shift();
        const edit = new vscode.WorkspaceEdit();
        const doc = this.document;
        edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), msg.text);
        this.applying = vscode.workspace.applyEdit(edit);
        void this.applying.then(() => this.host.activeChanged());
        break;
      }
      case 'command':
        if (msg.command === 'stop') this.stop();
        else await this.host.run(this);
        break;
      case 'serialOutput':
        this.host.serial(msg.text);
        break;
      case 'simulationState':
        this.running = msg.running;
        this.host.simulationState(this, msg.running);
        break;
      case 'response': {
        const p = this.pending.get(msg.id);
        if (!p) break;
        this.pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(new Error(msg.error ?? 'Request failed'));
        break;
      }
      case 'error':
        this.host.log(`[canvas:error] ${msg.message}`);
        void vscode.window.showErrorMessage(`Velxio: ${msg.message}`);
        break;
      case 'log':
        this.host.log(`[canvas:${msg.level}] ${msg.message}`);
        break;
    }
  }
}

/** A .vlx's content independent of formatting, line endings and exportedAt; null if not JSON. */
function contentKey(text: string): string | null {
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return JSON.stringify({ ...(value as Record<string, unknown>), exportedAt: '' });
    }
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

class CanvasEditorProvider implements vscode.CustomTextEditorProvider {
  constructor(
    private readonly kind: CanvasKind,
    private readonly extensionUri: vscode.Uri,
    private readonly host: CanvasHost,
  ) {}

  resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): void {
    new CanvasSession(this.kind, document, panel, this.host, this.extensionUri);
  }
}

export const VLX_EDITOR = 'velxio.vlxEditor';
export const DIAGRAM_EDITOR = 'velxio.diagramEditor';

export function registerCanvasEditors(extensionUri: vscode.Uri, host: CanvasHost): vscode.Disposable {
  // Keep the webview (and a running simulation) alive in a background tab.
  const options = { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false };
  return vscode.Disposable.from(
    vscode.window.registerCustomEditorProvider(VLX_EDITOR, new CanvasEditorProvider('vlx', extensionUri, host), options),
    vscode.window.registerCustomEditorProvider(DIAGRAM_EDITOR, new CanvasEditorProvider('diagram', extensionUri, host), options),
  );
}
