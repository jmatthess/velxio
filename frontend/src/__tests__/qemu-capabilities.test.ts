/**
 * Review M5/M6: a board this server's QEMU cannot run is badged in the
 * pickers, and the worker's capability notice reaches the tab.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

class MockWebSocket {
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send() {}
  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }
  open() {
    this.onopen?.();
  }
}
vi.stubGlobal('WebSocket', MockWebSocket);
vi.stubGlobal('requestAnimationFrame', (_cb: FrameRequestCallback) => 1);

import {
  boardMachineIssue,
  fetchQemuCapabilities,
  qemuMachineForBoard,
  resetQemuCapabilitiesCache,
  type QemuCapabilities,
} from '../services/qemuCapabilities';
import { Esp32Bridge } from '../simulation/Esp32Bridge';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const NO_C6: QemuCapabilities = {
  machines: {
    'esp32-picsimlab': { available: true, library: 'xtensa', rom: true },
    'esp32c3-picsimlab': { available: true, library: 'riscv32', rom: true },
    'esp32c6-picsimlab': { available: false, library: 'riscv32', rom: true, revision: 0 },
  },
};

describe('boardMachineIssue', () => {
  it('badges the C6 when its machine is missing, with the build pointer', () => {
    const why = boardMachineIssue(NO_C6, 'xiao-esp32c6');
    expect(why).toContain('libqemu-riscv32 with the esp32c6-picsimlab machine');
    expect(why).toContain('docs/BUILD-QEMU.md');
  });

  it('says nothing for boards whose machine is there, or that the document omits', () => {
    expect(boardMachineIssue(NO_C6, 'xiao-esp32-c3')).toBeNull();
    expect(boardMachineIssue(NO_C6, 'esp32')).toBeNull();
    expect(boardMachineIssue(NO_C6, 'esp32-s3')).toBeNull(); // not listed: assume supported
    expect(boardMachineIssue(NO_C6, 'arduino-uno')).toBeNull();
  });

  it('says nothing without a document (older backend)', () => {
    expect(boardMachineIssue(null, 'xiao-esp32c6')).toBeNull();
    expect(boardMachineIssue({}, 'xiao-esp32c6')).toBeNull();
  });

  it('mentions a missing ROM', () => {
    const caps: QemuCapabilities = {
      machines: { 'esp32c6-picsimlab': { available: false, library: 'riscv32', rom: false } },
    };
    expect(boardMachineIssue(caps, 'xiao-esp32c6')).toContain('ROM');
  });

  it('maps each ESP32 board to its chip machine', () => {
    expect(qemuMachineForBoard('xiao-esp32c6')).toBe('esp32c6-picsimlab');
    expect(qemuMachineForBoard('arduino-nano-esp32')).toBe('esp32s3-picsimlab');
    expect(qemuMachineForBoard('wemos-lolin32-lite')).toBe('esp32-picsimlab');
    expect(qemuMachineForBoard('raspberry-pi-pico')).toBeNull();
  });
});

describe('fetchQemuCapabilities', () => {
  beforeEach(() => resetQemuCapabilitiesCache());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('requestAnimationFrame', (_cb: FrameRequestCallback) => 1);
  });

  it('fetches once and caches', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => NO_C6 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchQemuCapabilities()).toEqual(NO_C6);
    expect(await fetchQemuCapabilities()).toEqual(NO_C6);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(/\/simulation\/capabilities$/);
  });

  it('tolerates an older backend (404) and a network error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({}) })));
    expect(await fetchQemuCapabilities()).toBeNull();
    resetQemuCapabilitiesCache();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    expect(await fetchQemuCapabilities()).toBeNull();
  });
});

describe('worker capability notice in the tab', () => {
  let bridge: Esp32Bridge;
  afterEach(() => bridge.disconnect());

  function setup(micropython = false) {
    bridge = new Esp32Bridge('c6', 'xiao-esp32c6');
    if (micropython) (bridge as unknown as { micropythonMode: boolean }).micropythonMode = true;
    bridge.connect();
    const ws = (bridge as unknown as { socket: MockWebSocket }).socket;
    ws.open();
    const serial: string[] = [];
    const notices: Array<[string, string]> = [];
    const pins: number[] = [];
    bridge.onSerialData = (ch) => serial.push(ch);
    bridge.onNotice = (code, msg) => notices.push([code, msg]);
    bridge.onPinChangeWithTime = (pin) => pins.push(pin);
    // The worker's _notice(): a system event, then the same text on UART0.
    const send = (type: string, data: Record<string, unknown>) =>
      ws.onmessage?.({ data: JSON.stringify({ type, data }) });
    send('system', { event: 'notice', code: 'c6-no-machine', message: 'no ESP32-C6 machine' });
    send('serial_output', { data: '[Velxio] no ESP32-C6 machine\n', uart: 0 });
    return { serial, notices, pins };
  }

  it('shows the notice once, reports it, and draws no UART waveform for it', () => {
    const { serial, notices, pins } = setup();
    expect(serial.join('')).toBe('[Velxio] no ESP32-C6 machine\r\n');
    expect(notices).toEqual([['c6-no-machine', 'no ESP32-C6 machine']]);
    expect(pins).toEqual([]);
  });

  it('shows it in a MicroPython run too, where the C6 console drops UART0', () => {
    const { serial } = setup(true);
    expect(serial.join('')).toContain('no ESP32-C6 machine');
  });
});

describe('M6: the XIAO ESP32-C6 cards do not promise a radio', () => {
  it('says the radio is not simulated', () => {
    for (const rel of ['components/ComponentPickerModal.tsx', 'components/editor/NewProjectDialog.tsx']) {
      const src = fs.readFileSync(path.join(SRC, rel), 'utf8');
      const line = src.split('\n').find((l) => l.includes("'xiao-esp32c6': 'Seeed"));
      expect(line, rel).toBeDefined();
      expect(line, rel).not.toMatch(/WiFi|BLE/);
      expect(line, rel).toMatch(/radio not simulated/);
    }
  });
});
