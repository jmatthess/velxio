/**
 * WebviewProxy — a loopback reverse proxy between the simulator webview and
 * the backend.
 *
 * The webview's origin is `vscode-webview://<random id>`. The backend refuses
 * cross-site origins on its compile routes and on the simulation WebSocket
 * (app/core/request_guard.py) and its CORS list has no webview entry, and the
 * id changes with every panel, so it cannot be allow-listed. The backend
 * source is used as-is (it may be a checkout this extension must not modify),
 * so the extension host relays instead:
 *
 *   webview ──HTTP/WS──▶ 127.0.0.1:<proxy> ──(Origin/Referer removed)──▶ backend
 *
 * Only requests that come from a VS Code webview (or carry no Origin at all,
 * i.e. not a browser page) are relayed, so a web page in the user's browser
 * gains nothing it could not do against the backend directly.
 */

import * as http from 'http';
import * as net from 'net';
import WebSocket, { WebSocketServer } from 'ws';

const WEBVIEW_ORIGIN = /^vscode-webview:\/\/[A-Za-z0-9-]+$/;

export class WebviewProxy {
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private _port = 0;
  private targetPort = 0;

  /**
   * @param extraOrigins further exact origins to relay (tests drive the
   *   bundle from a plain browser page); the extension passes none.
   */
  constructor(
    private readonly log: (line: string) => void,
    private readonly extraOrigins: readonly string[] = [],
  ) {}

  private allowed(origin: string | undefined): boolean {
    return origin === undefined || WEBVIEW_ORIGIN.test(origin) || this.extraOrigins.includes(origin);
  }

  get port(): number { return this._port; }
  /** API base the webview should use. */
  get apiBase(): string { return `http://127.0.0.1:${this._port}/api`; }

  /** Start (or retarget) the proxy at the backend listening on `backendPort`. */
  async start(backendPort: number): Promise<void> {
    this.targetPort = backendPort;
    if (this.server) return;

    const wss = new WebSocketServer({ noServer: true });
    this.wss = wss;
    const server = http.createServer((req, res) => this.relayHttp(req, res));
    server.on('upgrade', (req, socket, head) => {
      if (!this.allowed(req.headers.origin)) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (client) => this.relayWs(req, client));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this._port = (server.address() as net.AddressInfo).port;
    this.log(`[Proxy] webview → backend relay on 127.0.0.1:${this._port}`);
  }

  stop(): void {
    this.wss?.clients.forEach((c) => c.terminate());
    this.wss?.close();
    this.server?.close();
    this.wss = null;
    this.server = null;
  }

  private relayHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origin = req.headers.origin;
    if (!this.allowed(origin)) {
      res.writeHead(403).end('origin not allowed');
      return;
    }
    const cors: Record<string, string> = origin
      ? {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] ?? '*',
          'Vary': 'Origin',
        }
      : {};
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors).end();
      return;
    }
    const headers = { ...req.headers, host: `127.0.0.1:${this.targetPort}` };
    delete headers.origin;
    delete headers.referer;
    const upstream = http.request(
      { host: '127.0.0.1', port: this.targetPort, method: req.method, path: req.url, headers },
      (up) => {
        res.writeHead(up.statusCode ?? 502, { ...up.headers, ...cors });
        up.pipe(res);
      },
    );
    upstream.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, cors);
      res.end(`backend unreachable: ${err.message}`);
    });
    req.pipe(upstream);
  }

  private relayWs(req: http.IncomingMessage, client: WebSocket): void {
    const target = new WebSocket(`ws://127.0.0.1:${this.targetPort}${req.url ?? '/'}`);
    const pending: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
    client.on('message', (data, isBinary) => {
      if (target.readyState === WebSocket.OPEN) target.send(data, { binary: isBinary });
      else pending.push({ data, isBinary });
    });
    target.on('open', () => {
      for (const m of pending.splice(0)) target.send(m.data, { binary: m.isBinary });
    });
    target.on('message', (data, isBinary) => {
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
    });
    const closeBoth = (code?: number, reason?: Buffer) => {
      const c = code && code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000;
      if (client.readyState <= WebSocket.OPEN) client.close(c, reason);
      if (target.readyState <= WebSocket.OPEN) target.close(c, reason);
    };
    client.on('close', (code, reason) => closeBoth(code, reason));
    target.on('close', (code, reason) => closeBoth(code, reason));
    target.on('error', (err) => {
      this.log(`[Proxy] backend WebSocket error: ${err.message}`);
      closeBoth(1011);
    });
    client.on('error', () => closeBoth(1011));
  }
}
