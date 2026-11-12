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

describe('Esp32Bridge input to the USB-Serial-JTAG (ESP32-C6)', () => {
  const bridges: Esp32Bridge[] = [];
  afterEach(() => {
    while (bridges.length) bridges.pop()!.disconnect();
  });

  function open(kind: 'xiao-esp32c6' | 'xiao-esp32-c3' | 'esp32') {
    const b = new Esp32Bridge(`b-${kind}`, kind);
    bridges.push(b);
    b.connect();
    const ws = (b as unknown as { socket: MockWebSocket }).socket;
    ws.open();
    ws.sent.length = 0;
    const inputs = () =>
      ws.sent
        .map((m) => JSON.parse(m))
        .filter((m) => m.type === 'esp32_serial_input')
        .map((m) => m.data.uart as number);
    return { b, inputs };
  }

  it('a monitor send reaches UART0 and the USJ on a C6', () => {
    const { b, inputs } = open('xiao-esp32c6');
    b.sendMonitorBytes([0x68, 0x69]);
    expect(inputs()).toEqual([0, 0x10]);
  });

  it('a pad-borne send (peer board, UART part on D7) reaches UART0 only', () => {
    const { b, inputs } = open('xiao-esp32c6');
    b.sendSerialBytes([0x24, 0x47], 0);
    expect(inputs()).toEqual([0]);
    expect(inputs()).not.toContain(0x10);
  });

  it('a MicroPython run sends monitor input to the USJ console only', () => {
    const { b, inputs } = open('xiao-esp32c6');
    b.micropythonMode = true;
    b.sendMonitorBytes([0x31]);
    expect(inputs()).toEqual([0x10]);
  });

  it('other chips have no USJ copy', () => {
    for (const kind of ['xiao-esp32-c3', 'esp32'] as const) {
      const { b, inputs } = open(kind);
      b.sendMonitorBytes([0x31]);
      expect(inputs()).toEqual([0]);
    }
  });
});
