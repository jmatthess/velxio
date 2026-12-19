/**
 * ESP32 chip families and the OSS boards built on them — one table each.
 *
 * Every per-kind question the frontend asks about an ESP32 board (which QEMU
 * machine, RISC-V or Xtensa, how many GPIOs, does it have a USB-Serial-JTAG
 * console, which ADC channel sits on a GPIO, which MicroPython image, PSRAM,
 * which languages) is answered here. The ESP32-C6 used to be added by editing
 * about 25 hand-kept lists, one of which filed it under the C3 (review M7);
 * a missed list failed silently (wrong ADC channel, monitor dropping the USB
 * console, no Tools menu).
 *
 * Adding a board on an existing chip (an ESP32-C6-DevKitC-1, a second S3
 * module) is one `ESP32_BOARDS` entry. Adding a chip (H2, C5) is one
 * `ESP32_FAMILY` entry plus its boards. What stays per board elsewhere is
 * presentation keyed by `Record<BoardKind, …>` (label, art, geometry, pad
 * tables), which the compiler already forces to be complete.
 *
 * Overlay (pro) boards are not listed here: they declare their chip through
 * `ProBoardDef.esp32Family` and the callers consult the registry themselves,
 * exactly as before.
 *
 * Mirrors the backend's per-chip tables (`esp32_signals.py`, `*_BY_CHIP`).
 */

import type { BoardKind } from './board';

export type Esp32Family = 'esp32' | 'esp32-s3' | 'esp32-c3' | 'esp32-c6';

/**
 * The uart id the backend gives the USB-Serial-JTAG console (ESP32-C6).
 * Must equal `USJ_UART_ID` in backend/app/services/esp32_signals.py (16).
 */
export const USJ_UART_ID = 0x10;

export type Esp32PsramSupport = 'none' | 'quad' | 'quad+opi';

export interface Esp32FamilySpec {
  /** Board type sent in `start_esp32` (keys of esp32_lib_manager._MACHINE). */
  readonly qemuBoardType: Esp32Family;
  /** The QEMU `-M` machine; keys `machines` in GET /api/simulation/capabilities. */
  readonly qemuMachine: string;
  /** RISC-V core (libqemu-riscv32) rather than Xtensa. */
  readonly riscv: boolean;
  /** GPIO pads the chip has (GPIO0 … gpioCount-1). */
  readonly gpioCount: number;
  /** A USB-Serial-JTAG console (uart id USJ_UART_ID) besides UART0. */
  readonly hasUsbSerialJtag: boolean;
  /** Uart ids whose output is the board's console (shown in the serial monitor). */
  readonly consoleUarts: readonly number[];
  /** U0TXD default pad (IO_MUX), where the tab draws the UART0 waveform. */
  readonly uart0TxGpio: number;
  readonly psram: Esp32PsramSupport;
  /** Key of the MicroPython firmware image (Esp32MicroPythonLoader). */
  readonly firmwareVariant: Esp32Family;
  readonly languages: { readonly micropython: boolean; readonly espidf: boolean; readonly rust: boolean };
  /**
   * GPIO → ADC channel in the tab's convention: ADC1 channel c is c, ADC2
   * channel c is 10 + c. -1 for a pad with no ADC.
   */
  adcChannelForGpio(gpio: number): number;
  /** Tab ADC channel → the worker's analog slot (esp32_sens.c ADC_values[]). */
  workerAdcSlot(channel: number): number;
}

/** Classic ESP32 ADC2 channel → GPIO (soc/adc_channel.h): ch0..9. */
export const ESP32_ADC2_GPIO: readonly number[] = [4, 0, 2, 15, 13, 12, 14, 27, 25, 26];

const identity = (c: number) => c;

export const ESP32_FAMILY: Readonly<Record<Esp32Family, Esp32FamilySpec>> = {
  esp32: {
    qemuBoardType: 'esp32',
    qemuMachine: 'esp32-picsimlab',
    riscv: false,
    gpioCount: 40,
    hasUsbSerialJtag: false,
    consoleUarts: [0],
    uart0TxGpio: 1,
    psram: 'quad',
    firmwareVariant: 'esp32',
    languages: { micropython: true, espidf: true, rust: false },
    adcChannelForGpio(pin) {
      if (pin >= 36 && pin <= 39) return pin - 36; // GPIO 36→CH0 … 39→CH3
      if (pin >= 32 && pin <= 35) return pin - 28; // GPIO 32→CH4 … 35→CH7
      // ADC2: GPIO4/0/2/15/13/12/14/27/25/26 → ch0..9, answered as 10 + ch.
      const adc2 = ESP32_ADC2_GPIO.indexOf(pin);
      return adc2 >= 0 ? 10 + adc2 : -1;
    },
    // ADC2 channel c is slot 8 + c in the worker (`ch = s->channel2 + 8`).
    workerAdcSlot: (channel) => (channel >= 10 ? 8 + (channel - 10) : channel),
  },
  'esp32-s3': {
    qemuBoardType: 'esp32-s3',
    qemuMachine: 'esp32s3-picsimlab',
    riscv: false,
    gpioCount: 45,
    hasUsbSerialJtag: false,
    consoleUarts: [0],
    uart0TxGpio: 43,
    psram: 'quad+opi',
    firmwareVariant: 'esp32-s3',
    // Rust needs the server's Xtensa toolchain; the compile reports when it
    // is missing, and the worker warns when the QEMU library predates the
    // S3 interrupt fixes (velxio_cap_s3).
    languages: { micropython: true, espidf: true, rust: true },
    adcChannelForGpio(pin) {
      if (pin >= 1 && pin <= 10) return pin - 1;
      if (pin >= 11 && pin <= 20) return 10 + (pin - 11);
      return -1;
    },
    workerAdcSlot: identity, // the S3 stub takes 10-19 as is
  },
  'esp32-c3': {
    qemuBoardType: 'esp32-c3',
    qemuMachine: 'esp32c3-picsimlab',
    riscv: true,
    gpioCount: 22,
    hasUsbSerialJtag: false,
    consoleUarts: [0],
    uart0TxGpio: 21,
    psram: 'none',
    firmwareVariant: 'esp32-c3',
    languages: { micropython: true, espidf: true, rust: true },
    adcChannelForGpio: (pin) => (pin >= 0 && pin <= 5 ? pin : -1),
    workerAdcSlot: identity,
  },
  'esp32-c6': {
    qemuBoardType: 'esp32-c6',
    qemuMachine: 'esp32c6-picsimlab',
    riscv: true,
    gpioCount: 31,
    hasUsbSerialJtag: true,
    consoleUarts: [0, USJ_UART_ID],
    uart0TxGpio: 16, // U0TXD default on the C6 (silkscreen TX on the DevKitC-1)
    psram: 'none',
    firmwareVariant: 'esp32-c6',
    languages: { micropython: true, espidf: true, rust: true },
    adcChannelForGpio: (pin) => (pin >= 0 && pin <= 6 ? pin : -1), // ADC1 CH0-6 on GPIO0-6
    workerAdcSlot: identity,
  },
};

export interface Esp32BoardSpec {
  readonly family: Esp32Family;
  /**
   * Silkscreen pad name → GPIO for boards whose header is resolved from this
   * table alone (power pads → -1, then these names, then a bare number).
   * Boards with richer resolution keep their branch in boardPinMapping.ts.
   */
  readonly pinAliases?: Readonly<Record<string, number>>;
}

/** Every OSS ESP32 board, in picker order. */
export const ESP32_BOARDS: Readonly<Partial<Record<BoardKind, Esp32BoardSpec>>> = {
  esp32: { family: 'esp32' },
  'esp32-devkit-c-v4': { family: 'esp32' },
  'esp32-cam': { family: 'esp32' },
  'wemos-lolin32-lite': { family: 'esp32' },
  'esp32-s3': { family: 'esp32-s3' },
  'xiao-esp32-s3': { family: 'esp32-s3' },
  'arduino-nano-esp32': { family: 'esp32-s3' },
  'esp32-c3': { family: 'esp32-c3' },
  'xiao-esp32-c3': {
    family: 'esp32-c3',
    pinAliases: { D0: 2, D1: 3, D2: 4, D3: 5, D4: 6, D5: 7, D6: 21, D7: 20, D8: 8, D9: 9, D10: 10 },
  },
  // arduino-esp32 variants/XIAO_ESP32C6/pins_arduino.h
  'xiao-esp32c6': {
    family: 'esp32-c6',
    pinAliases: { D0: 0, D1: 1, D2: 2, D3: 21, D4: 22, D5: 23, D6: 16, D7: 17, D8: 19, D9: 20, D10: 18 },
  },
  'aitewinrobot-esp32c3-supermini': { family: 'esp32-c3' },
};

/** The OSS ESP32 board kinds, in table order. */
export const ESP32_BOARD_KINDS: readonly BoardKind[] = Object.keys(ESP32_BOARDS) as BoardKind[];

/** The OSS board entry for `kind`, or undefined (non-ESP32 and overlay boards). */
export function esp32BoardSpec(kind: string | undefined | null): Esp32BoardSpec | undefined {
  if (!kind || !Object.prototype.hasOwnProperty.call(ESP32_BOARDS, kind)) return undefined;
  return ESP32_BOARDS[kind as BoardKind];
}

/** True for an OSS ESP32 board kind (overlay boards are not included). */
export function isOssEsp32Board(kind: string | undefined | null): boolean {
  return esp32BoardSpec(kind) !== undefined;
}

/** The chip family of an OSS ESP32 board, or null. */
export function ossEsp32Family(kind: string | undefined | null): Esp32Family | null {
  return esp32BoardSpec(kind)?.family ?? null;
}

/** True when `name` is one of the family keys above. */
export function isEsp32FamilyName(name: string | undefined | null): name is Esp32Family {
  return !!name && Object.prototype.hasOwnProperty.call(ESP32_FAMILY, name);
}

/** The family spec for a family name, or undefined (e.g. an overlay-only chip). */
export function esp32FamilySpec(family: string | undefined | null): Esp32FamilySpec | undefined {
  return isEsp32FamilyName(family) ? ESP32_FAMILY[family] : undefined;
}

/** The family spec of an OSS ESP32 board, or undefined. */
export function esp32SpecForBoard(kind: string | undefined | null): Esp32FamilySpec | undefined {
  return esp32FamilySpec(ossEsp32Family(kind));
}

/** OSS ESP32 board kinds whose family satisfies `pred`. */
export function esp32BoardKindsWhere(pred: (spec: Esp32FamilySpec, kind: BoardKind) => boolean): BoardKind[] {
  return ESP32_BOARD_KINDS.filter((k) => pred(ESP32_FAMILY[ESP32_BOARDS[k]!.family], k));
}

/** Uart ids that are a console on some chip: UART0 (also an absent id) and the USJ. */
const MONITOR_UARTS: ReadonlySet<number> = new Set(
  Object.values(ESP32_FAMILY).flatMap((f) => f.consoleUarts),
);

/**
 * True when serial output on `uart` belongs on the board's monitor: UART0 (or
 * no id), or a console uart such as the C6's USB-Serial-JTAG. Output on
 * UART1/2 is a peripheral on the header and stays off the monitor.
 */
export function isMonitorUart(uart: number | undefined): boolean {
  return !uart || MONITOR_UARTS.has(uart);
}
