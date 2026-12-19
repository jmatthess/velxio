/**
 * The ESP32 chip/board table (types/esp32Chips.ts) — review M7.
 *
 * Before the table, an ESP32 board was described by ~25 hand-kept per-kind
 * lists (the XIAO ESP32-C6 sat in one named ESP32_C3_KINDS). The lists were
 * replaced by lookups in one table, and nothing a board does may change:
 *
 *   1. Every per-kind value the app derives (QEMU board type, MicroPython
 *      image, PSRAM, Tools-menu defaults, language sets, the GPIO→ADC channel
 *      map for GPIO0-48, the worker ADC slot, UART0 TX pad, USB-Serial-JTAG,
 *      the silkscreen → GPIO resolution) is compared with a snapshot taken
 *      from the pre-table code (fixtures/esp32-chip-table-baseline.json).
 *   2. The per-kind lists that were module-private (store isEsp32Kind /
 *      isRiscVEsp32Kind, toolbar isQemuBoardKind, canvas isEsp32Kind,
 *      Interconnect isEsp32Bridge, Oscilloscope pad counts, BoardOnCanvas)
 *      are checked against their old literal contents, and their sources are
 *      checked to route through the table instead of listing kinds again.
 */

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import baseline from './fixtures/esp32-chip-table-baseline.json';
import { toQemuBoardType, Esp32Bridge } from '../simulation/Esp32Bridge';
import { toFirmwareVariant } from '../simulation/Esp32MicroPythonLoader';
import {
  isEsp32Family,
  boardSupportsPsram,
  boardSupportsOpiPsram,
  getDefaultOptionsForKind,
} from '../types/boardOptions';
import {
  BOARD_KIND_LABELS,
  BOARD_SUPPORTS_MICROPYTHON,
  BOARD_SUPPORTS_ESPIDF,
  BOARD_SUPPORTS_RUST,
} from '../types/board';
import { Esp32BridgeShim } from '../store/useSimulatorStore';
import { boardPinToNumber, BOARD_COMPONENT_IDS } from '../utils/boardPinMapping';
import {
  ESP32_BOARDS,
  esp32BoardSpec,
  ESP32_BOARD_KINDS,
  ESP32_FAMILY,
  USJ_UART_ID,
  esp32SpecForBoard,
  isMonitorUart,
  isOssEsp32Board,
} from '../types/esp32Chips';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf8');

const PIN_NAMES = [
  'D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D9', 'D10',
  'A0', 'A1', 'A2', 'TX', 'RX', '3V3', 'GND', '5V', '15', 'GPIO15', '8', 'LED', 'BOOT',
];

/** What the app derives for `k`, in the shape the baseline was recorded in. */
function derive(k: string) {
  let q: unknown;
  try {
    q = toQemuBoardType(k as never);
  } catch {
    q = 'throw';
  }
  const adc: number[] = [];
  for (let p = 0; p < 49; p++) {
    const seen: number[] = [];
    const shim = new Esp32BridgeShim(
      { boardKind: k, setAdc: (c: number) => seen.push(c) } as never,
      {} as never,
    ) as unknown as { setAdcVoltage(pin: number, v: number): boolean };
    adc.push(shim.setAdcVoltage(p, 1.5) ? seen[0] : -1);
  }
  const br = new Esp32Bridge('b', k as never) as unknown as {
    uart0TxPin(): number;
    hasUsbSerialJtag(): boolean;
    workerAdcSlot(c: number): number;
  };
  const pins: Record<string, number | null> = {};
  for (const n of PIN_NAMES) pins[n] = boardPinToNumber(k, n);
  return {
    q,
    fw: toFirmwareVariant(k as never),
    fam: isEsp32Family(k as never),
    psram: boardSupportsPsram(k as never),
    opi: boardSupportsOpiPsram(k as never),
    defaults: getDefaultOptionsForKind(k as never),
    mpy: BOARD_SUPPORTS_MICROPYTHON.has(k as never),
    idf: BOARD_SUPPORTS_ESPIDF.has(k as never),
    rust: BOARD_SUPPORTS_RUST.has(k as never),
    adc,
    uart0: br.uart0TxPin(),
    usj: br.hasUsbSerialJtag(),
    slots: [0, 3, 9, 10, 12, 19].map((c) => br.workerAdcSlot(c)),
    pins,
  };
}

const BASE = baseline as Record<string, ReturnType<typeof derive>>;

// The OSS ESP32 kinds before the table, by chip.
const CLASSIC = ['esp32', 'esp32-devkit-c-v4', 'esp32-cam', 'wemos-lolin32-lite'];
const S3 = ['esp32-s3', 'xiao-esp32-s3', 'arduino-nano-esp32'];
const C3 = ['esp32-c3', 'xiao-esp32-c3', 'aitewinrobot-esp32c3-supermini'];
const C6 = ['xiao-esp32c6'];
const OLD_ESP32_KINDS = [...CLASSIC, ...S3, ...C3, ...C6];

describe('ESP32 chip table: derived per-kind values are unchanged', () => {
  for (const kind of Object.keys(BASE)) {
    it(kind, () => {
      expect(derive(kind)).toEqual(BASE[kind]);
    });
  }

  it('the baseline covers every OSS ESP32 board', () => {
    for (const k of ESP32_BOARD_KINDS) expect(Object.keys(BASE)).toContain(k);
  });
});

describe('ESP32 chip table: contents', () => {
  it('lists exactly the ESP32 kinds the old per-kind lists named, each a real BoardKind', () => {
    expect([...ESP32_BOARD_KINDS].sort()).toEqual([...OLD_ESP32_KINDS].sort());
    for (const k of ESP32_BOARD_KINDS) expect(BOARD_KIND_LABELS[k]).toBeTruthy();
  });

  it('files each board under its own chip (the C6 is no longer a C3)', () => {
    for (const k of CLASSIC) expect(esp32BoardSpec(k)?.family).toBe('esp32');
    for (const k of S3) expect(esp32BoardSpec(k)?.family).toBe('esp32-s3');
    for (const k of C3) expect(esp32BoardSpec(k)?.family).toBe('esp32-c3');
    expect(ESP32_BOARDS['xiao-esp32c6']?.family).toBe('esp32-c6');
  });

  it('keeps the USB-Serial-JTAG uart id in one constant equal to the backend (16)', () => {
    expect(USJ_UART_ID).toBe(16);
    expect(Esp32Bridge.USB_SERIAL_JTAG_UART).toBe(USJ_UART_ID);
    const backend = fs.readFileSync(
      path.join(SRC, '..', '..', 'backend', 'app', 'services', 'esp32_signals.py'),
      'utf8',
    );
    const m = /^USJ_UART_ID\s*=\s*(0x[0-9a-fA-F]+|\d+)/m.exec(backend);
    expect(m, 'USJ_UART_ID in esp32_signals.py').not.toBeNull();
    expect(Number(m![1])).toBe(USJ_UART_ID);
    expect(ESP32_FAMILY['esp32-c6'].consoleUarts).toContain(USJ_UART_ID);
    for (const f of ['esp32', 'esp32-s3', 'esp32-c3'] as const) {
      expect(ESP32_FAMILY[f].hasUsbSerialJtag).toBe(false);
    }
  });

  it('isMonitorUart keeps the old `!uart || uart === 0x10` rule', () => {
    for (const u of [undefined, 0, 1, 2, 3, 15, 16, 17]) {
      expect(isMonitorUart(u)).toBe(!u || u === 0x10);
    }
  });

  it('names the QEMU machine each chip needs, as the backend does', () => {
    expect(Object.fromEntries(Object.entries(ESP32_FAMILY).map(([f, s]) => [f, s.qemuMachine]))).toEqual({
      esp32: 'esp32-picsimlab',
      'esp32-s3': 'esp32s3-picsimlab',
      'esp32-c3': 'esp32c3-picsimlab',
      'esp32-c6': 'esp32c6-picsimlab',
    });
    for (const [f, s] of Object.entries(ESP32_FAMILY)) expect(s.qemuBoardType).toBe(f);
  });
});

describe('ESP32 chip table: the formerly private per-kind lists', () => {
  it('store isEsp32Kind / isRiscVEsp32Kind: OSS kinds by table, overlay by registry', () => {
    for (const k of OLD_ESP32_KINDS) expect(isOssEsp32Board(k)).toBe(true);
    for (const k of ['arduino-uno', 'raspberry-pi-pico', 'stm32-bluepill', 'xiao-c3', 'esp32-c6', 'attiny85']) {
      expect(isOssEsp32Board(k)).toBe(false);
    }
    const riscv = OLD_ESP32_KINDS.filter((k) => esp32SpecForBoard(k)?.riscv);
    expect(riscv.sort()).toEqual([...C3, ...C6].sort());

    const src = read('store/useSimulatorStore.ts');
    expect(src).not.toMatch(/const ESP32_KINDS\b/);
    expect(src).not.toMatch(/const ESP32_RISCV_KINDS\b/);
    expect(src).not.toMatch(/uart === 0x10/);
    expect(src).toMatch(/function isEsp32Kind[\s\S]{0,200}isOssEsp32Board\(kind\)/);
  });

  it('Oscilloscope pad counts per chip (40 / 45 / 22 / 31)', () => {
    const want: Record<string, number> = {};
    for (const k of CLASSIC) want[k] = 40;
    for (const k of S3) want[k] = 45;
    for (const k of C3) want[k] = 22;
    for (const k of C6) want[k] = 31;
    for (const k of OLD_ESP32_KINDS) expect(esp32SpecForBoard(k)?.gpioCount).toBe(want[k]);
    expect(read('components/simulator/Oscilloscope.tsx')).not.toMatch(/case 'xiao-esp32c6'/);
  });

  it('no file lists the ESP32 kinds one by one any more', () => {
    for (const rel of [
      'components/editor/EditorToolbar.tsx',
      'components/simulator/SimulatorCanvas.tsx',
      'components/simulator/BoardOnCanvas.tsx',
      'simulation/Interconnect.ts',
      'simulation/Esp32MicroPythonLoader.ts',
      'types/boardOptions.ts',
    ]) {
      const src = read(rel);
      expect(src, rel).not.toMatch(/'xiao-esp32c6'/);
      expect(src, rel).not.toMatch(/'aitewinrobot-esp32c3-supermini'/);
    }
    expect(read('types/boardOptions.ts')).not.toMatch(/ESP32_C3_KINDS/);
    expect(read('simulation/Esp32Bridge.ts')).not.toMatch(/kind === 'xiao-esp32c6'/);
  });

  it('every OSS ESP32 board is a board component id (wire endpoints)', () => {
    for (const k of ESP32_BOARD_KINDS) expect(BOARD_COMPONENT_IDS).toContain(k);
  });
});
