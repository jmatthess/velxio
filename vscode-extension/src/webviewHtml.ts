/**
 * HTML for every webview that hosts the Velxio canvas: the side panel, the
 * .vlx custom editor and the diagram.json custom editor. They load the same
 * bundle (dist/webview/index.js); `mode` tells the entry which glue to run.
 */

import * as vscode from 'vscode';

export type WebviewMode = 'panel' | 'vlx' | 'diagram';

export function webviewOptions(extensionUri: vscode.Uri): vscode.WebviewOptions {
  return {
    enableScripts: true,
    localResourceRoots: [
      vscode.Uri.joinPath(extensionUri, 'dist', 'webview'),
      vscode.Uri.joinPath(extensionUri, 'media'),
    ],
  };
}

export function buildWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, mode: WebviewMode): string {
  const distUri = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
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
    window.__VELXIO_WEBVIEW_MODE__ = ${JSON.stringify(mode)};${process.env.VELXIO_E2E_HOOKS === '1' ? '\n    window.__VELXIO_TEST_HOOKS__ = true;' : ''}
  </script>
</head>
<body>
  <div id="root"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

function getNonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}
