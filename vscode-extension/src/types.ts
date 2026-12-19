/**
 * Shared types for extension ↔ WebView communication.
 */

export type BoardKind =
  | 'arduino-uno'
  | 'arduino-nano'
  | 'arduino-mega'
  | 'raspberry-pi-pico'
  | 'pi-pico-w'
  | 'esp32'
  | 'esp32-s3'
  | 'esp32-c3'
  | 'xiao-esp32-c3'
  | 'xiao-esp32c6'
  | 'xiao-esp32-s3'
  | 'attiny85';

export type LanguageMode = 'arduino' | 'micropython' | 'rust';

/** Messages from the VS Code extension → WebView */
export type ToWebviewMessage =
  | { type: 'loadHex'; hex: string; board: BoardKind }
  | { type: 'loadBinary'; firmwareBase64: string; board: BoardKind; firmwareKind?: string | null }
  | { type: 'loadMicroPython'; files: Array<{ name: string; content: string }>; board: BoardKind }
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'serialInput'; text: string }
  | { type: 'setBoard'; board: BoardKind }
  | { type: 'setDiagram'; diagram: DiagramJson }
  | { type: 'setApiBase'; apiBase: string }
  | { type: 'compileStatus'; state: 'compiling' | 'success' | 'error'; message?: string }
  /** .vlx editor: (re)load the whole project from the document text. */
  | { type: 'setProject'; text: string }
  | { type: 'setCanvasClipboard'; clipboard: unknown }
  /** A one-line banner under the toolbar (null hides it). */
  | { type: 'setNote'; note: string | null }
  /** Ask the webview for data only it can compute (store → .vlx / diagram.json). */
  | { type: 'request'; id: number; op: 'vlxPayload' | 'wokwiDiagram' | 'testView' }
  /** Integration tests only (VELXIO_E2E_HOOKS=1): move the first part as a drag would. */
  | { type: 'testMove'; dx: number; dy: number }
  | { type: 'testPan'; dx: number; dy: number; on?: 'canvas' | 'board' | 'part' };

/** Messages from the WebView → VS Code extension */
export type FromWebviewMessage =
  | { type: 'ready' }
  | { type: 'serialOutput'; text: string }
  | { type: 'simulationState'; running: boolean }
  | { type: 'error'; message: string }
  | { type: 'command'; command: 'run' | 'compile' | 'stop' }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  /** .vlx editor: the user changed the circuit; `text` is the new .vlx JSON. */
  | { type: 'projectEdit'; text: string; label?: string }
  | { type: 'copyCanvas'; clipboard: unknown }
  | { type: 'saveSchematic'; svg: string }
  | { type: 'response'; id: number; ok: boolean; data?: unknown; error?: string };

/** Anything that can receive a compiled program: the side panel or a custom editor. */
export interface SimTarget {
  loadHex(hex: string, board: BoardKind): void;
  loadBinary(firmwareBase64: string, board: BoardKind, firmwareKind?: string | null): void;
  loadMicroPython(files: Array<{ name: string; content: string }>, board: BoardKind): void;
  compileStatus(state: 'compiling' | 'success' | 'error', message?: string): void;
  setApiBase(apiBase: string): void;
  start(): void;
}

/** diagram.json format (Wokwi-compatible) */
export interface DiagramJson {
  version: 1;
  author?: string;
  editor?: string;
  parts: DiagramPart[];
  connections: DiagramConnection[];
  serialMonitor?: { display?: string; newline?: string };
}

export interface DiagramPart {
  id: string;
  type: string;
  left: number;
  top: number;
  rotate?: number;
  hide?: boolean;
  attrs?: Record<string, string>;
}

/** [fromPin, toPin, wireColor, routingHints?] */
export type DiagramConnection = [string, string, string, string[]?];

/** velxio.toml parsed config */
export interface VelxioConfig {
  velxio: {
    version: number;
    board?: string;
    firmware?: string;
    elf?: string;
    language?: LanguageMode;
  };
}

export const BOARD_LABELS: Record<BoardKind, string> = {
  'arduino-uno': 'Arduino Uno',
  'arduino-nano': 'Arduino Nano',
  'arduino-mega': 'Arduino Mega 2560',
  'raspberry-pi-pico': 'Raspberry Pi Pico',
  'pi-pico-w': 'Raspberry Pi Pico W',
  'esp32': 'ESP32 DevKit V1',
  'esp32-s3': 'ESP32-S3 DevKit',
  'esp32-c3': 'ESP32-C3 DevKit',
  'xiao-esp32-c3': 'Seeed XIAO ESP32-C3',
  'xiao-esp32c6': 'Seeed XIAO ESP32-C6',
  'xiao-esp32-s3': 'Seeed XIAO ESP32-S3',
  'attiny85': 'ATtiny85',
};

/** FQBNs, as frontend/src/types/board.ts BOARD_KIND_FQBN. */
export const BOARD_FQBN: Record<BoardKind, string> = {
  'arduino-uno': 'arduino:avr:uno',
  'arduino-nano': 'arduino:avr:nano:cpu=atmega328',
  'arduino-mega': 'arduino:avr:mega',
  'raspberry-pi-pico': 'rp2040:rp2040:rpipico',
  'pi-pico-w': 'rp2040:rp2040:rpipicow',
  'esp32': 'esp32:esp32:esp32',
  'esp32-s3': 'esp32:esp32:esp32s3',
  'esp32-c3': 'esp32:esp32:esp32c3',
  'xiao-esp32-c3': 'esp32:esp32:XIAO_ESP32C3',
  'xiao-esp32c6': 'esp32:esp32:XIAO_ESP32C6',
  'xiao-esp32-s3': 'esp32:esp32:XIAO_ESP32S3',
  'attiny85': 'ATTinyCore:avr:attinyx5:chip=85,clock=internal16mhz',
};

/** Boards that run in QEMU on the backend (ESP32 family). */
export function isEsp32Board(board: BoardKind): boolean {
  return board.includes('esp32');
}

/** Boards the Rust (esp-hal) lane can build for. */
export const RUST_BOARDS: ReadonlySet<BoardKind> = new Set<BoardKind>([
  'xiao-esp32c6', 'esp32-c3', 'xiao-esp32-c3', 'xiao-esp32-s3', 'esp32-s3',
]);
