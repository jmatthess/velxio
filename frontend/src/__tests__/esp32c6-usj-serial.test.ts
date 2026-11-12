/** USB-Serial-JTAG output (uart id 0x10) is console-only: no TX-pad waveform, no chip/scope feed. */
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

import { Esp32Bridge } from '../simulation/Esp32Bridge';

function feed(bridge: Esp32Bridge, data: Record<string, unknown>) {
  const ws = (bridge as unknown as { socket: MockWebSocket }).socket;
  ws.onmessage?.({ data: JSON.stringify({ type: 'serial_output', data }) });
}

describe('Esp32Bridge USB-Serial-JTAG output (ESP32-C6)', () => {
  let bridge: Esp32Bridge;
  afterEach(() => bridge.disconnect());

  function setup() {
    bridge = new Esp32Bridge('c6', 'xiao-esp32c6');
    bridge.connect();
    (bridge as unknown as { socket: MockWebSocket }).socket.open();
    const serial: Array<[string, number | undefined]> = [];
    const pins: number[] = [];
    const uartBytes: number[] = [];
    bridge.onSerialData = (ch, uart) => serial.push([ch, uart]);
    bridge.onPinChangeWithTime = (pin) => pins.push(pin);
    bridge.onUartTxBytes = (uart) => uartBytes.push(uart);
    return { serial, pins, uartBytes };
  }

  it('shows USJ bytes in the serial monitor but skips waveform and byte feed', () => {
    const { serial, pins, uartBytes } = setup();
    feed(bridge, { data: 'hi', uart: 0x10 });
    expect(serial.map((s) => s[0]).join('')).toBe('hi');
    expect(pins).toEqual([]);
    expect(uartBytes).toEqual([]);
  });

  it('still draws the waveform for a real UART0 byte', () => {
    const { serial, pins, uartBytes } = setup();
    feed(bridge, { data: 'A', uart: 0 });
    expect(serial.length).toBe(1);
    expect(pins.length).toBeGreaterThan(0);
    expect(uartBytes).toEqual([0]);
  });
});
