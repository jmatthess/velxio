/**
 * The Rust compile lane says what it built (`firmware_kind: 'rust'`), and the
 * QEMU worker times a Rust esp-hal image differently from an Arduino one. The
 * kind rides with the firmware: Esp32Bridge sends it in start_esp32 and in
 * load_firmware, and the store keeps it on the board with compiledProgram.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

class MockWebSocket {
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }
  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }
}

vi.stubGlobal('WebSocket', MockWebSocket);
vi.stubGlobal('requestAnimationFrame', (_cb: FrameRequestCallback) => 1);
vi.stubGlobal('cancelAnimationFrame', vi.fn());

import { Esp32Bridge } from '../simulation/Esp32Bridge';

function sentOf(bridge: Esp32Bridge) {
  const ws = (bridge as unknown as { socket: MockWebSocket }).socket;
  return ws.sent.map((s) => JSON.parse(s) as { type: string; data: Record<string, unknown> });
}

describe('Esp32Bridge firmware_kind', () => {
  let bridge: Esp32Bridge;
  afterEach(() => bridge.disconnect());

  it('sends firmware_kind with start_esp32 for a Rust build', () => {
    bridge = new Esp32Bridge('b1', 'xiao-esp32-c3');
    bridge.loadFirmware('AAAA', 'rust');
    bridge.connect();
    (bridge as unknown as { socket: MockWebSocket }).socket.open();
    const start = sentOf(bridge).find((m) => m.type === 'start_esp32');
    expect(start?.data.firmware_kind).toBe('rust');
    expect(start?.data.firmware_b64).toBe('AAAA');
  });

  it('leaves it out when the kind is unknown (an upload, an Arduino build)', () => {
    bridge = new Esp32Bridge('b2', 'xiao-esp32-c3');
    bridge.loadFirmware('AAAA');
    bridge.connect();
    (bridge as unknown as { socket: MockWebSocket }).socket.open();
    const start = sentOf(bridge).find((m) => m.type === 'start_esp32');
    expect(start).toBeDefined();
    expect('firmware_kind' in (start?.data ?? {})).toBe(false);
  });

  it('sends it with a hot load_firmware, and a later unknown build clears it', () => {
    bridge = new Esp32Bridge('b3', 'xiao-esp32-c3');
    bridge.connect();
    (bridge as unknown as { socket: MockWebSocket }).socket.open();
    bridge.loadFirmware('BBBB', 'rust');
    bridge.loadFirmware('CCCC');
    const loads = sentOf(bridge).filter((m) => m.type === 'load_firmware');
    expect(loads[0].data).toEqual({ firmware_b64: 'BBBB', firmware_kind: 'rust' });
    expect(loads[1].data).toEqual({ firmware_b64: 'CCCC' });
    expect(bridge.firmwareKind).toBeNull();
  });
});
