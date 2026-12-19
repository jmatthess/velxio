/**
 * SimulatorPanel — Manages the VS Code WebView panel that hosts the simulation UI.
 *
 * The WebView runs the real Velxio canvas (frontend/src, bundled by
 * webview/vite.config.ts into dist/webview) with the AVR and RP2040 engines
 * executing in the WebView's JavaScript context.
 *
 * Communication with the extension host uses VS Code's postMessage API.
 */

import * as vscode from 'vscode';
import type { ToWebviewMessage, FromWebviewMessage, BoardKind, SimTarget } from './types';
import { saveSchematic } from './saveSchematic';
import { buildWebviewHtml, webviewOptions } from './webviewHtml';

export class SimulatorPanel implements SimTarget {
  public static readonly viewType = 'velxio.simulator';
  private static instance: SimulatorPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly extensionUri: vscode.Uri;
  private disposables: vscode.Disposable[] = [];
  private _ready = false;
  private initializer: (() => Promise<void>) | null = null;
  private resolveInitialized!: () => void;
  /** Resolves once the webview is ready and the initializer has run. */
  public readonly whenInitialized: Promise<void>;

  private _onSerialOutput = new vscode.EventEmitter<string>();
  private _onSimulationState = new vscode.EventEmitter<boolean>();
  private _onCommand = new vscode.EventEmitter<'run' | 'compile' | 'stop'>();
  private _onLog = new vscode.EventEmitter<{ level: string; message: string }>();
  private _onDidDispose = new vscode.EventEmitter<void>();

  /** Fired when serial data arrives from the simulation */
  public readonly onSerialOutput = this._onSerialOutput.event;
  /** Fired when simulation starts/stops */
  public readonly onSimulationState = this._onSimulationState.event;
  /** Fired when a toolbar button in the webview asks for a command */
  public readonly onCommand = this._onCommand.event;
  /** Fired for log lines the webview forwards */
  public readonly onLog = this._onLog.event;
  /** Fired when the panel is closed */
  public readonly onDidDispose = this._onDidDispose.event;

  public get ready(): boolean { return this._ready; }
  /** Whether the simulation in this panel runs (last state the webview reported). */
  public running = false;

  /** The open panel, if any (never creates one). */
  public static get current(): SimulatorPanel | undefined { return SimulatorPanel.instance; }

  /** Get or create the singleton panel */
  public static createOrShow(extensionUri: vscode.Uri): { panel: SimulatorPanel; created: boolean } {
    const column = vscode.ViewColumn.Beside;

    if (SimulatorPanel.instance) {
      SimulatorPanel.instance.panel.reveal(column, true);
      return { panel: SimulatorPanel.instance, created: false };
    }

    const panel = vscode.window.createWebviewPanel(
      SimulatorPanel.viewType,
      'Velxio Simulator',
      { viewColumn: column, preserveFocus: true },
      { ...webviewOptions(extensionUri), retainContextWhenHidden: true },
    );

    SimulatorPanel.instance = new SimulatorPanel(panel, extensionUri);
    return { panel: SimulatorPanel.instance, created: true };
  }

  private constructor(panel: vscode.WebviewPanel, extensionUri: vscode.Uri) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.whenInitialized = new Promise<void>((resolve) => { this.resolveInitialized = resolve; });

    this.panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'icon.png');
    this.panel.webview.html = buildWebviewHtml(this.panel.webview, extensionUri, 'panel');

    this.panel.webview.onDidReceiveMessage(
      (msg: FromWebviewMessage) => this.handleMessage(msg),
      null,
      this.disposables,
    );

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  /** Work to run once the webview reports ready (backend URL, board, diagram). */
  public setInitializer(init: () => Promise<void>): void {
    this.initializer = init;
  }

  /** Send a message to the WebView */
  public postMessage(message: ToWebviewMessage): void {
    if (this._ready) {
      void this.panel.webview.postMessage(message);
    }
  }

  public loadHex(hex: string, board: BoardKind): void {
    this.postMessage({ type: 'loadHex', hex, board });
  }

  /** Firmware binary (base64): RP2040 .bin, ESP32 flash image; firmwareKind 'rust' for esp-hal */
  public loadBinary(firmwareBase64: string, board: BoardKind, firmwareKind: string | null = null): void {
    this.postMessage({ type: 'loadBinary', firmwareBase64, board, firmwareKind });
  }

  public loadMicroPython(files: Array<{ name: string; content: string }>, board: BoardKind): void {
    this.postMessage({ type: 'loadMicroPython', files, board });
  }

  public start(): void {
    this.postMessage({ type: 'start' });
  }

  public stop(): void {
    this.postMessage({ type: 'stop' });
  }

  public serialInput(text: string): void {
    this.postMessage({ type: 'serialInput', text });
  }

  public setBoard(board: BoardKind): void {
    this.postMessage({ type: 'setBoard', board });
  }

  public setApiBase(apiBase: string): void {
    this.postMessage({ type: 'setApiBase', apiBase });
  }

  public compileStatus(state: 'compiling' | 'success' | 'error', message?: string): void {
    this.postMessage({ type: 'compileStatus', state, message });
  }

  private nextRequest = 1;
  private readonly pending = new Map<number, (r: { ok: boolean; data?: unknown; error?: string }) => void>();

  /** Ask the webview for data computed from its stores (the canvas as .vlx / diagram.json). */
  public request<T>(op: 'vlxPayload' | 'wokwiDiagram' | 'testView'): Promise<T> {
    const id = this.nextRequest++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, (r) => (r.ok ? resolve(r.data as T) : reject(new Error(r.error ?? 'Request failed'))));
      this.postMessage({ type: 'request', id, op });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('The Velxio panel did not answer.'));
      }, 15000);
    });
  }

  private handleMessage(msg: FromWebviewMessage): void {
    switch (msg.type) {
      case 'saveSchematic':
        void saveSchematic(msg.svg);
        break;
      case 'ready':
        this._ready = true;
        void (async () => {
          try {
            await this.initializer?.();
          } finally {
            this.resolveInitialized();
          }
        })();
        break;
      case 'serialOutput':
        this._onSerialOutput.fire(msg.text);
        break;
      case 'simulationState':
        this.running = msg.running;
        this._onSimulationState.fire(msg.running);
        break;
      case 'command':
        this._onCommand.fire(msg.command);
        break;
      case 'error':
        void vscode.window.showErrorMessage(`Velxio: ${msg.message}`);
        this._onLog.fire({ level: 'error', message: msg.message });
        break;
      case 'log':
        this._onLog.fire({ level: msg.level, message: msg.message });
        break;
      case 'response': {
        const done = this.pending.get(msg.id);
        if (done) {
          this.pending.delete(msg.id);
          done(msg);
        }
        break;
      }
    }
  }

  private dispose(): void {
    SimulatorPanel.instance = undefined;
    this._onDidDispose.fire();
    this._onSerialOutput.dispose();
    this._onSimulationState.dispose();
    this._onCommand.dispose();
    this._onLog.dispose();
    this._onDidDispose.dispose();
    this.resolveInitialized();
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
