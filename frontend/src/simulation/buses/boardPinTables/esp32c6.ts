/**
 * Seeed XIAO ESP32-C6. Board pins are GPIO numbers.
 *
 * GPIO matrix SoC: the table is the direct IO_MUX pins plus the pins
 * arduino-esp32 uses when begin() names none, restricted to the pads the
 * XIAO breaks out (D0-D10 = GPIO0, 1, 2, 21, 22, 23, 16, 17, 19, 20, 18).
 * The C6 has UART0-1 (plus the LP UART), one general-purpose SPI (GP-SPI2)
 * and one I2C.
 */
import type { BoardPinFunctions, ControllerDef } from '../pinFunctions';
import { matrixTable, type PinRow } from './build';

/** ESP-IDF components/soc/esp32c6 uart_pins.h / spi_pins.h (FSPI on GPIO2/6/7). */
const ESP32C6_IO_MUX: readonly PinRow[] = [
  [16, 'uart', 0, 'tx'], // U0TXD
  [17, 'uart', 0, 'rx'], // U0RXD
  [2, 'spi', 2, 'miso'], // FSPIQ
  [6, 'spi', 2, 'sck'], // FSPICLK
  [7, 'spi', 2, 'mosi'], // FSPID
  [16, 'spi', 2, 'cs', 0], // FSPICS0 (SPI2_IOMUX_PIN_NUM_CS)
];

/** variants/XIAO_ESP32C6/pins_arduino.h: SDA D4, SCL D5, SCK D8, MISO D9, MOSI D10, SS D3. */
const CONTROLLERS: ControllerDef[] = [
  { bus: 'uart', unit: 0, name: 'UART0', arduino: ['Serial0'], defaultPins: { tx: 16, rx: 17 } },
  { bus: 'uart', unit: 1, name: 'UART1', arduino: ['Serial1'], defaultPins: { tx: 5, rx: 4 } },
  {
    bus: 'spi',
    unit: 2,
    name: 'GPSPI2',
    arduino: ['SPI'],
    defaultPins: { sck: 19, miso: 20, mosi: 18, cs: 21 },
  },
  { bus: 'i2c', unit: 0, name: 'I2C0', arduino: ['Wire'], defaultPins: { sda: 22, scl: 23 } },
];

export const XIAO_ESP32C6_TABLE: BoardPinFunctions = matrixTable({
  controllers: CONTROLLERS,
  ioMux: ESP32C6_IO_MUX,
  boardPins: [0, 1, 2, 16, 17, 18, 19, 20, 21, 22, 23],
  source:
    'ESP32-C6 TRM, IO_MUX and GPIO matrix; ESP-IDF soc/esp32c6 uart_pins.h and spi_pins.h; ' +
    'arduino-esp32 variants/XIAO_ESP32C6/pins_arduino.h (FQBN esp32:esp32:XIAO_ESP32C6, CDC on).',
});
