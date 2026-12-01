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
import type { ToWebviewMessage, FromWebviewMessage, BoardKind } from './types';

export class SimulatorPanel {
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
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(extensionUri, 'dist', 'webview'),
          vscode.Uri.joinPath(extensionUri, 'media'),
        ],
      },
    );

    SimulatorPanel.instance = new SimulatorPanel(panel, extensionUri);
    return { panel: SimulatorPanel.instance, created: true };
  }

  private constructor(panel: vscode.WebviewPanel, extensionUri: vscode.Uri) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.whenInitialized = new Promise<void>((resolve) => { this.resolveInitialized = resolve; });

    this.panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'icon.png');
    this.panel.webview.html = this.getHtmlContent();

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

  private handleMessage(msg: FromWebviewMessage): void {
    switch (msg.type) {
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
    }
  }

  private getHtmlContent(): string {
    const webview = this.panel.webview;
    const distUri = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(distUri, 'index.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(distUri, 'index.css'));
    // Root of the copied frontend/public assets (boards/, component-svgs/,
    // components-metadata.json, fonts/, firmware/). The webview bundle
    // prefixes every root-absolute asset URL with this.
    const assetBase = webview.asWebviewUri(distUri).toString().replace(/\/$/, '');

    const nonce = getNonce();
    const csp = [
      `default-src 'none'`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      // The bundle and its lazy chunks are ES modules served from dist/webview.
      // 'wasm-unsafe-eval' lets littlefs / MicroPython instantiate WebAssembly.
      `script-src 'nonce-${nonce}' ${webview.cspSource} 'wasm-unsafe-eval'`,
      `img-src ${webview.cspSource} data: blob:`,
      `font-src ${webview.cspSource} data:`,
      `media-src ${webview.cspSource} blob:`,
      `worker-src ${webview.cspSource} blob:`,
      // Local backend (compile, libraries, simulation websocket) and the
      // asset fetches (components-metadata.json, board SVGs, firmware).
      `connect-src ${webview.cspSource} http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:* https://micropython.org`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <link rel="stylesheet" href="${styleUri}">
  <title>Velxio Simulator</title>
  <script nonce="${nonce}">
    window.__VELXIO_ASSET_BASE__ = ${JSON.stringify(assetBase)};
  </script>
</head>
<body>
  <div id="root"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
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

function getNonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}
