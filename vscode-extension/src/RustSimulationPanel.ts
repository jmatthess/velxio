import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import WebSocket from 'ws';
import { readRustFiles } from './exportRustProject';

export async function runRustSimulation(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  const folders = vscode.workspace.workspaceFolders;
  const folder = (editor && vscode.workspace.getWorkspaceFolder(editor.document.uri))
    ?? (folders?.length === 1 ? folders[0] : undefined);
  if (!folder) {
    void vscode.window.showErrorMessage('Open the Cargo project folder or select a file in it.');
    return;
  }

  const configured = vscode.workspace.getConfiguration('velxio').get<string>('deployedSimulatorUrl');
  let base: URL;
  try {
    base = new URL(configured ?? '');
    if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)
        || base.username || base.password) throw new Error();
  } catch {
    void vscode.window.showErrorMessage('Set velxio.deployedSimulatorUrl to your local HTTP Docker deployment.');
    return;
  }

  const panel = vscode.window.createWebviewPanel('velxio.rustSimulation', 'Velxio XIAO ESP32-C6',
    vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
  const abort = new AbortController();
  let socket: WebSocket | undefined;
  const nonce = randomUUID();
  const send = (type: string, data: unknown) => void panel.webview.postMessage({ type, data });

  panel.onDidDispose(() => {
    abort.abort();
    socket?.close();
  });
  panel.webview.onDidReceiveMessage(async message => {
    if (message.type === 'stop') {
      abort.abort();
      socket?.close();
      send('status', 'Stopped');
      return;
    }
    if (message.type === 'adc' && socket?.readyState === WebSocket.OPEN) {
      const millivolts = Number(message.value);
      if (Number.isInteger(millivolts) && millivolts >= 0 && millivolts <= 3300) {
        socket.send(JSON.stringify({ type: 'esp32_adc_set', data: { channel: 0, millivolts } }));
      }
      return;
    }
    if (message.type !== 'ready' || abort.signal.aborted || started) return;
    started = true;
    try {
      const files = await readRustFiles(folder.uri);
      const response = await fetch(new URL('/api/compile/start', base), {
        method: 'POST', redirect: 'error', signal: abort.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: 'rust', board_fqbn: 'esp32:esp32:XIAO_ESP32C6', files }),
      });
      if (!response.ok) throw new Error('Compile request failed with HTTP ' + response.status);
      const { job_id } = await response.json() as { job_id?: string };
      if (typeof job_id !== 'string') throw new Error('Compile response is missing a job ID.');
      const deadline = Date.now() + 300_000;
      while (!abort.signal.aborted && Date.now() < deadline) {
        const response = await fetch(new URL('/api/compile/status/' + encodeURIComponent(job_id), base),
          { signal: abort.signal, redirect: 'error' });
        if (!response.ok) throw new Error('Compile status failed with HTTP ' + response.status);
        const status = await response.json() as { state: string; error?: string; result?: {
          success: boolean; firmware_kind: string; binary_content: string; stderr?: string; error?: string;
        } };
        if (status.state === 'done' || status.state === 'error') {
          const result = status.result;
          if (!result?.success || result.firmware_kind !== 'rust' || !result.binary_content) {
            throw new Error(result?.stderr || result?.error || status.error || 'Rust compile failed.');
          }
          const address = new URL('/api/simulation/ws/' + randomUUID(), base);
          address.protocol = 'ws:';
          const connection = new WebSocket(address, { origin: base.origin, handshakeTimeout: 10000 });
          socket = connection;
          connection.on('open', () => {
            connection.send(JSON.stringify({ type: 'start_esp32', data: {
              board: 'esp32-c6', firmware_b64: result.binary_content, firmware_kind: 'rust',
            } }));
            send('status', 'Running');
          });
          connection.on('message', raw => {
            let event;
            try { event = JSON.parse(raw.toString()); } catch { return; }
            if (!event?.data) return;
            if (event.type === 'serial_output') send('serial', event.data.data);
            if (event.type === 'gpio_routing' && event.data.gpio === 21) {
              channel = event.data.signal_id >= 71 && event.data.signal_id <= 86
                ? event.data.signal_id - 71 : undefined;
            }
            if (event.type === 'gpio_routing_clear' && event.data.gpio === 21) {
              channel = undefined;
              send('servo', 'Waiting for PWM');
            }
            if (event.type === 'ledc_duty' && event.data.channel === channel) {
              send('servo', Number(event.data.duty_pct).toFixed(1) + '% duty');
            }
            if (event.type === 'error') send('status', JSON.stringify(event.data));
          });
          connection.on('error', error => send('status', error.message));
          connection.on('close', () => { if (!abort.signal.aborted) send('status', 'Disconnected'); });
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      if (!abort.signal.aborted) throw new Error('Rust compile timed out.');
    } catch (error) {
      if (!abort.signal.aborted) send('status', error instanceof Error ? error.message : String(error));
    }
  });

  let started = false;
  let channel: number | undefined;
  panel.webview.html = `<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}';">
</head><body>
<h1>XIAO ESP32-C6</h1>
<p id="status" role="status">Compiling Rust…</p>
<label>GPIO0 ADC input (mV) <input id="adc" type="number" min="0" max="3300" value="1800"></label>
<button id="apply" disabled>Apply voltage</button>
<button id="stop">Stop</button>
<p>GPIO21 servo PWM <output id="servo">Waiting for PWM</output></p>
<h2>Serial output</h2><pre id="serial"></pre>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const byId = id => document.getElementById(id);
byId('apply').onclick = () => {
  if (byId('adc').checkValidity()) vscode.postMessage({type:'adc', value:byId('adc').value});
};
byId('stop').onclick = () => vscode.postMessage({type:'stop'});
window.addEventListener('message', ({data: message}) => {
  if (message.type === 'status') {
    byId('status').textContent = message.data;
    byId('apply').disabled = message.data !== 'Running';
  }
  if (message.type === 'serial') byId('serial').textContent = (byId('serial').textContent + message.data).slice(-16000);
  if (message.type === 'servo') byId('servo').textContent = message.data;
});
vscode.postMessage({type:'ready'});
</script></body></html>`;
}
