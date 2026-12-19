/**
 * WebView <-> Extension bridge
 *
 * Receives messages from the VS Code extension host and translates them
 * into simulation actions. Sends simulation events back to the extension.
 *
 * Outside VS Code (the browser test harness, `harness.html`) there is no
 * acquireVsCodeApi; messages then go to `window.__velxioHostMessages` so a
 * test can inspect them, and the harness drives the app by dispatching
 * `message` events on window exactly like VS Code does.
 */

import type { CanvasClipboard } from '@velxio/store/useSimulatorStore';

interface VsCodeApi {
  postMessage(message: unknown): void;
}

declare const acquireVsCodeApi: (() => VsCodeApi) | undefined;

declare global {
  interface Window {
    __velxioHostMessages?: unknown[];
  }
}

const vscode: VsCodeApi =
  typeof acquireVsCodeApi === 'function'
    ? acquireVsCodeApi()
    : {
        postMessage: (message: unknown) => {
          (window.__velxioHostMessages ??= []).push(message);
        },
      };

export interface WorkspaceFileMessage {
  name: string;
  content: string;
}

export type ToWebviewMessage =
  | { type: 'loadHex'; hex: string; board: string }
  | { type: 'loadBinary'; firmwareBase64: string; board: string; firmwareKind?: string | null }
  | { type: 'loadMicroPython'; files: WorkspaceFileMessage[]; board: string }
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'reset' }
  | { type: 'serialInput'; text: string }
  | { type: 'setBoard'; board: string }
  | { type: 'setDiagram'; diagram: unknown; files?: WorkspaceFileMessage[] }
  | { type: 'setFiles'; files: WorkspaceFileMessage[] }
  | { type: 'setApiBase'; apiBase: string }
  | { type: 'compileStatus'; state: 'compiling' | 'success' | 'error'; message?: string }
  | { type: 'setProject'; text: string }
  | { type: 'setCanvasClipboard'; clipboard: CanvasClipboard }
  | { type: 'setNote'; note: string | null }
  | { type: 'request'; id: number; op: 'vlxPayload' | 'wokwiDiagram' | 'testView' }
  | { type: 'testMove'; dx: number; dy: number }
  | { type: 'testPan'; dx: number; dy: number; on?: 'canvas' | 'board' | 'part' };

/** Which host view this bundle runs in (set by the extension's HTML). */
export type WebviewMode = 'panel' | 'vlx' | 'diagram';
export const webviewMode: WebviewMode =
  ((window as unknown as { __VELXIO_WEBVIEW_MODE__?: WebviewMode }).__VELXIO_WEBVIEW_MODE__) ?? 'panel';

type MessageHandler = (msg: ToWebviewMessage) => void;
const handlers: MessageHandler[] = [];

/** Register a handler for messages from the extension */
export function onMessage(handler: MessageHandler): () => void {
  handlers.push(handler);
  return () => {
    const i = handlers.indexOf(handler);
    if (i >= 0) handlers.splice(i, 1);
  };
}

/** Send a message to the extension host */
export function postToExtension(message: unknown): void {
  vscode.postMessage(message);
}

/** Notify the extension that the WebView is ready */
export function notifyReady(): void {
  postToExtension({ type: 'ready' });
}

/** Send serial output to the extension */
export function sendSerialOutput(text: string): void {
  postToExtension({ type: 'serialOutput', text });
}

/** Send simulation state change to the extension */
export function sendSimulationState(running: boolean): void {
  postToExtension({ type: 'simulationState', running });
}

/** Send an error to the extension */
export function sendError(message: string): void {
  postToExtension({ type: 'error', message });
}

/** Forward a log line to the extension's output channel */
export function sendLog(level: 'info' | 'warn' | 'error', message: string): void {
  postToExtension({ type: 'log', level, message });
}

/** Ask the extension to run a command (compile + run, stop) */
export function requestCommand(command: 'run' | 'compile' | 'stop'): void {
  postToExtension({ type: 'command', command });
}

/** .vlx editor: report the edited project (full .vlx JSON). */
export function sendProjectEdit(text: string): void {
  postToExtension({ type: 'projectEdit', text });
}

/** Answer a `request` from the extension. */
export function sendResponse(id: number, ok: boolean, data?: unknown, error?: string): void {
  postToExtension({ type: 'response', id, ok, data, error });
}

// Listen for messages from the extension host
window.addEventListener('message', (event) => {
  const msg = event.data as ToWebviewMessage;
  if (!msg || typeof msg !== 'object' || typeof (msg as { type?: unknown }).type !== 'string') return;
  for (const handler of handlers) {
    handler(msg);
  }
});
