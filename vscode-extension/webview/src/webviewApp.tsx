/**
 * Velxio simulator webview.
 *
 * Renders the REAL Velxio canvas (SimulatorCanvas), serial monitor and the
 * browser-side engines (avr8js for AVR boards, rp2040js for the Pico) from
 * ../../frontend/src via the `@velxio` alias — nothing is re-implemented here.
 * What this file adds is the glue the web app gets from its editor/toolbar:
 *
 *   extension → webview                webview → extension
 *   setBoard / setDiagram / setFiles   ready
 *   loadHex / loadBinary               serialOutput (raw bytes, via serialTap)
 *   start / stop / reset               simulationState
 *   serialInput / setApiBase           command (run/compile/stop), log, error
 *
 * The same bundle runs in three hosts (window.__VELXIO_WEBVIEW_MODE__):
 * 'panel' (side panel for a folder project), 'vlx' (the .vlx custom editor:
 * setProject / projectEdit keep the canvas and the document in step, see
 * projectSync.ts) and 'diagram' (diagram.json custom editor, view only).
 *
 * Not included: Monaco, routing, accounts, the header/menu bar. Source files
 * live in the VS Code workspace (or the .vlx) and are compiled by the
 * extension against the local backend; the webview only simulates.
 */

import '@velxio/index.css';
// i18next must be initialised before any component calls useTranslation().
import '@velxio/i18n';
// Register every custom element (wokwi-* and velxio-*) so pinInfo exists for
// wire endpoints (CLAUDE.md §6a).
import '@velxio/elements-register';
import './webview.css';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import JSZip from 'jszip';

import { SimulatorCanvas } from '@velxio/components/simulator/SimulatorCanvas';
import { SerialMonitor } from '@velxio/components/simulator/SerialMonitor';
import { useSimulatorStore, keepWireShapes } from '@velxio/store/useSimulatorStore';
import { useEditorStore } from '@velxio/store/useEditorStore';
import { installSerialTap } from '@velxio/store/serialTap';
import { importFromWokwiZip, retargetBoardWires } from '@velxio/utils/wokwiZip';
import { isKnownBoardKind, type BoardKind } from '@velxio/types/board';
import { markProBoardsSettled } from '@velxio/lib/proBoardRegistry';

import {
  notifyReady,
  onMessage,
  postToExtension,
  requestCommand,
  sendError,
  sendLog,
  sendSerialOutput,
  sendSimulationState,
  sendProjectEdit,
  sendResponse,
  webviewMode,
  type ToWebviewMessage,
  type WorkspaceFileMessage,
} from './bridge';
import {
  checkForEdit,
  currentPayload,
  fitViewOnce,
  currentWokwiExport,
  loadExampleById,
  loadProjectText,
  startProjectTracking,
  syncStats,
} from './projectSync';

// No overlay is coming in this build: the board registry is final now.
markProBoardsSettled();

// Follow VS Code's theme (body carries vscode-light / vscode-dark / -high-contrast).
function syncTheme(): void {
  const light = document.body.classList.contains('vscode-light');
  document.documentElement.setAttribute('data-theme', light ? 'light' : 'dark');
}
syncTheme();
new MutationObserver(syncTheme).observe(document.body, { attributes: true, attributeFilter: ['class'] });

// The middle button always pans. On the web app's canvas a middle press that
// starts on a part or a board reaches that item's mousedown handler (which
// does not look at the button) and drags the item instead of panning; here
// that drag is also a document edit. Re-target such presses to the canvas
// element itself, so only its pan handler sees them. Capture phase on window
// runs before React's root listener.
window.addEventListener('mousedown', (e) => {
  if (e.button !== 1) return;
  const canvas = document.querySelector('.canvas-world')?.parentElement;
  if (!canvas || e.target === canvas || !(e.target instanceof Node) || !canvas.contains(e.target)) return;
  e.stopPropagation();
  e.preventDefault();
  canvas.dispatchEvent(new MouseEvent('mousedown', {
    bubbles: true, cancelable: true, view: window,
    button: 1, buttons: e.buttons, clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY,
    ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey,
  }));
}, { capture: true });

// ── Store helpers ───────────────────────────────────────────────────────────

const sim = () => useSimulatorStore.getState();

function activeBoardId(): string | null {
  const s = sim();
  return s.activeBoardId ?? s.boards[0]?.id ?? null;
}

/** Make the active board the given kind, creating one if the canvas is empty. */
function ensureBoard(kind: string): string | null {
  if (!isKnownBoardKind(kind)) {
    sendError(`Board "${kind}" is not available in the in-panel simulator.`);
    return activeBoardId();
  }
  const s = sim();
  const current = s.boards.find((b) => b.id === s.activeBoardId) ?? s.boards[0] ?? null;
  if (!current) {
    const id = s.addBoard(kind as BoardKind, 100, 100);
    sim().setActiveBoardId(id);
    return id;
  }
  if (current.boardKind !== kind) {
    s.setActiveBoardId(current.id);
    sim().setBoardType(kind as BoardKind);
  }
  return current.id;
}

/**
 * Apply a Wokwi-format diagram.json (plus the workspace sources) to the
 * stores. Goes through the same importer the web app's "Import .zip" uses, so
 * part-type mapping, pin aliases, breadboard seating and the board-id retarget
 * behave identically.
 */
async function applyDiagram(diagram: unknown, files: WorkspaceFileMessage[] = []): Promise<void> {
  const zip = new JSZip();
  zip.file('diagram.json', JSON.stringify(normalizeDiagramOrigin(diagram)));
  for (const f of files) zip.file(f.name, f.content);
  const blob = await zip.generateAsync({ type: 'blob' });
  const result = await importFromWokwiZip(new File([blob], 'workspace.zip'));

  const s = sim();
  s.stopSimulation();

  let boardId: string | null = null;
  if (result.boardType && isKnownBoardKind(result.boardType)) {
    const current = s.boards.find((b) => b.id === s.activeBoardId) ?? s.boards[0] ?? null;
    if (current) {
      s.setActiveBoardId(current.id);
      if (current.boardKind !== result.boardType) sim().setBoardType(result.boardType);
      boardId = current.id;
    } else {
      boardId = s.addBoard(result.boardType, result.boardPosition.x, result.boardPosition.y);
      sim().setActiveBoardId(boardId);
    }
  } else if (result.boardType) {
    sendLog('warn', `diagram.json uses board "${result.boardType}", which this build does not have.`);
  }
  for (const w of result.warnings) sendLog('warn', `[diagram.json] ${w}`);

  const st = sim();
  st.setBoardPosition(result.boardPosition);
  st.setComponents(result.components as Parameters<typeof st.setComponents>[0]);
  st.setWires(
    boardId && result.boardType
      ? retargetBoardWires(result.wires, result.boardType, boardId)
      : result.wires,
  );
  keepWireShapes(sim().wires);
  if (result.files.length > 0) useEditorStore.getState().loadFiles(result.files);

  // The canvas re-centres itself 200 ms after the part count changes, using
  // whatever layout it can measure then; a freshly opened panel often has
  // none yet. Diagram coordinates are normalised to start near (60, 60), so
  // the default view (pan 0, zoom 1) shows the whole circuit from its corner.
  fitViewOnce();
}

/**
 * Wokwi diagrams routinely place parts at negative coordinates (relative to
 * the board at 0,0). Shift every part so the top-left-most one sits at
 * (60, 60); relative positions, and therefore wires, are unchanged.
 */
/**
 * Wokwi part types for boards Velxio draws with its own velxio-* element.
 * The importer only recognises those as `board-velxio-<kind>`; written the
 * Wokwi way the board would be dropped and its wires would dangle.
 */
const WOKWI_BOARD_ALIASES: Record<string, string> = {
  'board-xiao-esp32-c6': 'board-velxio-xiao-esp32c6',
  'board-xiao-esp32-c3': 'board-velxio-xiao-esp32-c3',
  'board-esp32-c3-devkitm-1': 'board-velxio-esp32-c3',
  'board-esp32-s3-devkitc-1': 'board-velxio-esp32-s3',
  'wokwi-esp32-devkit-v1': 'board-velxio-esp32',
  'board-esp32-devkit-c-v4': 'board-velxio-esp32-devkit-c-v4',
  'wokwi-pi-pico': 'wokwi-raspberry-pi-pico',
};

function normalizeDiagramOrigin(diagram: unknown): unknown {
  const d = diagram as { parts?: Array<{ left?: number; top?: number; type?: string }> };
  if (!d || !Array.isArray(d.parts) || d.parts.length === 0) return diagram;
  d.parts = d.parts.map((p) =>
    p.type && WOKWI_BOARD_ALIASES[p.type] ? { ...p, type: WOKWI_BOARD_ALIASES[p.type] } : p,
  );
  const lefts = d.parts.map((p) => Number(p.left) || 0);
  const tops = d.parts.map((p) => Number(p.top) || 0);
  const dx = 60 - Math.min(...lefts);
  const dy = 60 - Math.min(...tops);
  return {
    ...d,
    parts: d.parts.map((p) => ({ ...p, left: (Number(p.left) || 0) + dx, top: (Number(p.top) || 0) + dy })),
  };
}

// ── App ─────────────────────────────────────────────────────────────────────

type Status = { kind: 'idle' | 'busy' | 'ok' | 'error'; text: string };

function App() {
  const running = useSimulatorStore((s) => s.running);
  const boards = useSimulatorStore((s) => s.boards);
  const activeId = useSimulatorStore((s) => s.activeBoardId);
  const [status, setStatus] = useState<Status>({ kind: 'idle', text: 'Waiting for VS Code…' });
  const [serialOpen, setSerialOpen] = useState(true);
  const [title, setTitle] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const loaded = useRef(false);

  const activeBoard = boards.find((b) => b.id === activeId) ?? boards[0];

  // Raw serial bytes → VS Code terminal.
  useEffect(() => {
    installSerialTap((_boardId, chunk) => sendSerialOutput(chunk));
    return () => installSerialTap(null);
  }, []);

  useEffect(() => {
    sendSimulationState(running);
  }, [running]);

  const handle = useCallback(async (msg: ToWebviewMessage) => {
    try {
      switch (msg.type) {
        case 'setApiBase':
          window.__VELXIO_API_BASE__ = msg.apiBase;
          break;
        case 'setBoard':
          ensureBoard(msg.board);
          break;
        case 'setDiagram':
          await applyDiagram(msg.diagram, msg.files);
          setStatus({ kind: 'idle', text: 'Diagram loaded' });
          break;
        case 'setFiles':
          if (msg.files.length > 0) useEditorStore.getState().loadFiles(msg.files);
          break;
        case 'setNote':
          setNote(msg.note);
          break;
        case 'setProject': {
          let parsed: { velxioExample?: unknown } | null = null;
          try { parsed = JSON.parse(msg.text) as { velxioExample?: unknown }; } catch { /* reported below */ }
          if (parsed && typeof parsed.velxioExample === 'string') {
            setStatus({ kind: 'busy', text: 'Loading example…' });
            setTitle(await loadExampleById(parsed.velxioExample));
            setStatus({ kind: 'idle', text: 'Example loaded' });
            break;
          }
          try {
            const payload = await loadProjectText(msg.text);
            if (payload) {
              setTitle(payload.name ?? null);
              setStatus({ kind: 'idle', text: 'Project loaded' });
            }
          } catch (err) {
            // A half-typed edit in the text editor: keep the last good canvas.
            const text = err instanceof Error ? err.message : String(err);
            setStatus({ kind: 'error', text: `Cannot show this file: ${text}` });
            sendLog('warn', `[vlx] ${text}`);
          }
          break;
        }
        case 'testMove': {
          // Integration tests only: what a drag of the first part ends with
          // (a pointer event, then the recorded move).
          if (!(window as unknown as { __VELXIO_TEST_HOOKS__?: boolean }).__VELXIO_TEST_HOOKS__) break;
          const c = sim().components[0];
          if (!c) break;
          window.dispatchEvent(new Event('pointerdown'));
          const to = { x: c.x + msg.dx, y: c.y + msg.dy };
          // A drag moves the part live, then records the move for undo.
          sim().updateComponent(c.id, to);
          sim().updateWirePositions(c.id);
          sim().recordMove(c.id, { x: c.x, y: c.y }, to);
          break;
        }
        case 'testPan': {
          // Integration tests only: a real middle-button pan gesture on the
          // canvas element (pointer + mouse events, as Chromium sends them).
          if (!(window as unknown as { __VELXIO_TEST_HOOKS__?: boolean }).__VELXIO_TEST_HOOKS__) break;
          // Start on empty canvas, or on the board / first part like a user would.
          const el = (msg.on === 'board' ? document.querySelector('[data-board-id]')
            : msg.on === 'part' ? document.querySelector('[data-component-id]')
            : document.querySelector('.canvas-world')?.parentElement) as HTMLElement | null;
          if (!el) break;
          const r = el.getBoundingClientRect();
          const x0 = r.left + r.width / 2;
          const y0 = r.top + r.height / 2;
          const fire = (type: string, x: number, y: number, buttons: number) => {
            const init = { bubbles: true, cancelable: true, button: 1, buttons, clientX: x, clientY: y, view: window };
            el.dispatchEvent(type.startsWith('pointer')
              ? new PointerEvent(type, { ...init, pointerType: 'mouse', pointerId: 1, isPrimary: true })
              : new MouseEvent(type, init));
          };
          fire('pointerdown', x0, y0, 4);
          fire('mousedown', x0, y0, 4);
          for (let i = 1; i <= 10; i++) {
            const x = x0 + (msg.dx * i) / 10;
            const y = y0 + (msg.dy * i) / 10;
            fire('pointermove', x, y, 4);
            fire('mousemove', x, y, 4);
            await new Promise((res) => setTimeout(res, 16));
          }
          fire('pointerup', x0 + msg.dx, y0 + msg.dy, 0);
          fire('mouseup', x0 + msg.dx, y0 + msg.dy, 0);
          fire('auxclick', x0 + msg.dx, y0 + msg.dy, 0);
          break;
        }
        case 'request': {
          try {
            const data = msg.op === 'vlxPayload' ? currentPayload()
              : msg.op === 'wokwiDiagram' ? currentWokwiExport()
              : {
                transform: (document.querySelector('.canvas-world') as HTMLElement | null)?.style.transform ?? '',
                ...syncStats,
              };
            sendResponse(msg.id, true, data);
          } catch (err) {
            sendResponse(msg.id, false, undefined, err instanceof Error ? err.message : String(err));
          }
          break;
        }
        case 'compileStatus':
          setStatus({
            kind: msg.state === 'compiling' ? 'busy' : msg.state === 'success' ? 'ok' : 'error',
            text:
              msg.message ??
              (msg.state === 'compiling' ? 'Compiling…' : msg.state === 'success' ? 'Compiled' : 'Compile failed'),
          });
          break;
        case 'loadHex':
        case 'loadBinary': {
          const id = ensureBoard(msg.board);
          if (!id) throw new Error('No board on the canvas to load firmware into.');
          const program = msg.type === 'loadHex' ? msg.hex : msg.firmwareBase64;
          if (sim().running) sim().stopBoard(id);
          // firmwareKind ('rust' for esp-hal images) tells the ESP32 bridge how
          // the QEMU worker must boot the image. The 3-argument form is what
          // the C6 branch's store takes; older stores ignore the extra field.
          const extras = { firmwareKind: msg.type === 'loadBinary' ? msg.firmwareKind ?? null : null };
          (sim().compileBoardProgram as (id: string, p: string, e?: object) => void)(id, program, extras);
          loaded.current = true;
          setStatus({ kind: 'ok', text: 'Firmware loaded' });
          break;
        }
        case 'loadMicroPython': {
          const id = ensureBoard(msg.board);
          if (!id) break;
          const main = msg.files.find((f) => f.name.endsWith('main.py')) ?? msg.files[0];
          sim().setBoardLanguageMode(id, 'micropython');
          await sim().loadMicroPythonProgram(id, msg.files.map((f) => ({ name: f.name, content: f.content })));
          loaded.current = true;
          setStatus({ kind: 'ok', text: `MicroPython loaded (${main?.name ?? 'no main.py'})` });
          break;
        }
        case 'start': {
          const id = activeBoardId();
          if (!id) break;
          sim().startBoard(id);
          setStatus({ kind: 'ok', text: 'Running' });
          break;
        }
        case 'stop': {
          const id = activeBoardId();
          if (id) sim().stopBoard(id);
          setStatus({ kind: 'idle', text: 'Stopped' });
          break;
        }
        case 'reset': {
          const id = activeBoardId();
          if (id) sim().resetBoard(id);
          break;
        }
        case 'serialInput': {
          const id = activeBoardId();
          if (id) sim().serialWriteToBoard(id, msg.text);
          break;
        }
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      setStatus({ kind: 'error', text });
      sendError(text);
    }
  }, []);

  useEffect(() => {
    // Handle messages strictly in order: setDiagram is async (it builds a zip
    // for the importer) and may re-kind the board, so a loadHex that arrived
    // behind it must not run until the canvas has settled.
    let chain: Promise<void> = Promise.resolve();
    let receivingClipboard = false;
    const off = onMessage((m) => {
      if (m.type === 'setCanvasClipboard') {
        receivingClipboard = true;
        try {
          useSimulatorStore.setState({ canvasClipboard: m.clipboard });
        } finally {
          receivingClipboard = false;
        }
        return;
      }
      chain = chain.then(() => handle(m));
    });
    const offClipboard = webviewMode === 'panel'
      ? undefined
      : useSimulatorStore.subscribe((state, previous) => {
          if (!receivingClipboard && state.canvasClipboard && state.canvasClipboard !== previous.canvasClipboard) {
            postToExtension({ type: 'copyCanvas', clipboard: state.canvasClipboard });
          }
        });
    if (webviewMode === 'vlx') startProjectTracking(sendProjectEdit);
    notifyReady();
    return () => {
      off();
      offClipboard?.();
    };
  }, [handle]);

  const stop = () => {
    const id = activeBoardId();
    if (id) sim().stopBoard(id);
  };
  const reset = () => {
    const id = activeBoardId();
    if (id) sim().resetBoard(id);
  };

  return (
    <div className="vx-root">
      <div className="vx-toolbar">
        <span className="vx-brand">Velxio</span>
        {title && <span className="vx-title" title={title}>{title}</span>}
        <span className="vx-board">{activeBoard ? activeBoard.boardKind : 'no board'}</span>
        <button
          className="vx-btn vx-run"
          onClick={() => {
            // Flush a pending canvas edit first so the build sees it.
            if (webviewMode === 'vlx') checkForEdit();
            requestCommand('run');
          }}
          title="Compile and run (Velxio: Run Simulation)"
        >
          ▶ Run
        </button>
        <button className="vx-btn" onClick={stop} disabled={!running} title="Stop the simulation">
          ■ Stop
        </button>
        <button className="vx-btn" onClick={reset} disabled={!running} title="Reset the board">
          ⟲ Reset
        </button>
        <button className="vx-btn" onClick={() => setSerialOpen((o) => !o)} title="Show or hide the serial monitor">
          Serial
        </button>
        <span className={`vx-status vx-status--${status.kind}`}>{running ? 'Running' : status.text}</span>
      </div>
      {note && <div className="vx-note">{note}</div>}
      <div className="vx-canvas">
        <SimulatorCanvas saveSchematic={(svg) => postToExtension({ type: 'saveSchematic', svg })} />
      </div>
      {serialOpen && (
        <div className="vx-serial">
          <SerialMonitor />
        </div>
      )}
    </div>
  );
}

// No StrictMode: the web app does not use it either, and its double-invoked
// effects would start the engines twice.
createRoot(document.getElementById('root')!).render(<App />);
