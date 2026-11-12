/**
 * MicroPython on the ESP32-C6 prints its REPL on UART0 and the USB-Serial-JTAG (a
 * dupterm). A MicroPython run shows and types on the USJ alone.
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

import { Esp32Bridge } from '../simulation/Esp32Bridge';

type Sent = { type: string; data: { uart?: number; bytes?: number[] } };

function setup(kind: 'xiao-esp32c6' | 'xiao-esp32-c3', mpy: boolean) {
  const bridge = new Esp32Bridge('b', kind);
  bridge.connect();
  const ws = (bridge as unknown as { socket: MockWebSocket }).socket;
  ws.open();
  if (mpy) bridge.setPendingMicroPythonCode('print(6*7)');
  const shown: Array<[string, number | undefined]> = [];
  bridge.onSerialData = (ch, uart) => shown.push([ch, uart]);
  const feed = (text: string, uart?: number) =>
    ws.onmessage?.({
      data: JSON.stringify({ type: 'serial_output', data: { data: text, ...(uart === undefined ? {} : { uart }) } }),
    });
  const inputs = () =>
    ws.sent.map((m) => JSON.parse(m) as Sent).filter((m) => m.type === 'esp32_serial_input');
  return { bridge, feed, shown, inputs, ws };
}
const text = (shown: Array<[string, number | undefined]>) => shown.map((s) => s[0]).join('');

describe('ESP32-C6 MicroPython console dedup', () => {
  afterEach(() => vi.useRealTimers());

  it('shows the REPL once, from the USJ, and drops the UART0 copy', () => {
    const { bridge, feed, shown } = setup('xiao-esp32c6', true);
    feed('MicroPython v1.28\r\n>>> ', 0);
    feed('MicroPython v1.28\r\n>>> ', 0x10);
    expect(text(shown)).toBe('MicroPython v1.28\r\n>>> ');
    expect(new Set(shown.map((s) => s[1]))).toEqual(new Set([0x10]));
    bridge.disconnect();
  });

  it('outside MicroPython both streams still show (Arduino/Rust boot text)', () => {
    const { bridge, feed, shown } = setup('xiao-esp32c6', false);
    feed('ROM', 0);
    feed('app', 0x10);
    expect(text(shown)).toBe('ROMapp');
    bridge.disconnect();
  });

  it('other boards in MicroPython keep UART0', () => {
    const { bridge, feed, shown } = setup('xiao-esp32-c3', true);
    feed('>>> ', 0);
    expect(text(shown)).toBe('>>> ');
    bridge.disconnect();
  });

  it('monitor input goes to the USJ only in a MicroPython run', () => {
    const { bridge, inputs } = setup('xiao-esp32c6', true);
    bridge.sendMonitorBytes([65]);
    expect(inputs().map((m) => m.data.uart)).toEqual([0x10]);
    bridge.disconnect();
  });

  it('monitor input still goes to UART0 and the USJ outside MicroPython', () => {
    const { bridge, inputs } = setup('xiao-esp32c6', false);
    bridge.sendMonitorBytes([65]);
    expect(inputs().map((m) => m.data.uart)).toEqual([0, 0x10]);
    bridge.disconnect();
  });

  it('the raw-REPL upload sees one stream and writes to the same console', () => {
    vi.useFakeTimers();
    const { bridge, feed, inputs, shown } = setup('xiao-esp32c6', true);
    const BANNER = 'MicroPython v1.28'+'\r\n'+'Type "help()" for more information.'+'\r\n>>> ';
    // Banner + prompt on both consoles; the session must not see it twice.
    feed(BANNER, 0);
    feed(BANNER, 0x10);
    vi.advanceTimersByTime(5000);
    const sent = inputs();
    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent.map((m) => m.data.uart))).toEqual(new Set([0x10]));
    expect(text(shown).match(/MicroPython v1\.28/g)?.length).toBe(1);
    bridge.disconnect();
  });
});
