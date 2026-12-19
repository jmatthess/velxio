/**
 * Absolute-maximum supply-voltage ratings for components/boards that have a
 * rated input voltage. The circuit verifier reads the solved voltage across
 * each part's supply pin (vs its ground pin) and warns — non-blocking — when
 * it exceeds the datasheet absolute maximum. This is the classic "fed too much
 * voltage" mistake: a 3.3 V module or sensor wired straight to a 9 V battery.
 *
 * Per-PIN thresholds (not one per part): a board's 3V3 pin tolerates far less
 * than its VIN pin, so each supply pin carries its own absMax. The first
 * supply pin that is actually wired AND has a solved voltage is checked; a
 * pin that isn't wired (or whose net is floating) is skipped. Ground is the
 * first wired gnd pin, falling back to circuit ground (net "0").
 *
 * Thresholds are ABSOLUTE maximums chosen to NOT fire on normal 3.3 V / 5 V
 * use (e.g. a 3V3 pin warns above ~3.6 V, a 5 V/VIN pin above ~6 V) so a
 * warning means real hardware would likely be damaged. Adding a part here is
 * safe — an unknown metadataId / boardKind is simply not checked.
 */
export interface SupplyPin {
  /** Exact pin name as used in wiring (case-sensitive). */
  name: string;
  /** Absolute-maximum voltage on this pin (vs ground) before damage, volts. */
  absMaxVoltage: number;
}

export interface ComponentRating {
  /** Human label used in the warning message. */
  label: string;
  /** Supply pins with their individual absolute-max ratings. */
  supplyPins: SupplyPin[];
  /** Ground reference pin name(s); falls back to circuit ground if none wired. */
  gndPins: string[];
}

// Keyed by component metadataId OR board boardKind (both are checked).
export const COMPONENT_RATINGS: Record<string, ComponentRating> = {
  // ── Peripheral modules (loads) — the high-value cases ──────────────────────
  ssd1306: {
    label: 'SSD1306 OLED',
    supplyPins: [
      { name: '3V3', absMaxVoltage: 3.6 },
      { name: 'VIN', absMaxVoltage: 6 },
      // Alias: some variants / saved projects label the supply pin VCC
      // (regulator input, same tolerance as VIN).
      { name: 'VCC', absMaxVoltage: 6 },
    ],
    gndPins: ['GND'],
  },
  // 4-pin I2C-only module (GND/VCC/SCL/SDA, see Ssd1306I2cElement.ts) — same
  // panel as ssd1306, supply comes in on the single VCC pin.
  'ssd1306-i2c-4pin': {
    label: 'SSD1306 OLED (I2C)',
    supplyPins: [{ name: 'VCC', absMaxVoltage: 6 }],
    gndPins: ['GND'],
  },
  ili9341: { label: 'ILI9341 display', supplyPins: [{ name: 'VCC', absMaxVoltage: 6 }], gndPins: ['GND'] },
  dht22: { label: 'DHT22 sensor', supplyPins: [{ name: 'VCC', absMaxVoltage: 6 }], gndPins: ['GND'] },
  dht11: { label: 'DHT11 sensor', supplyPins: [{ name: 'VCC', absMaxVoltage: 5.5 }], gndPins: ['GND'] },
  bmp280: { label: 'BMP280 sensor', supplyPins: [{ name: 'VCC', absMaxVoltage: 6 }], gndPins: ['GND'] },
  // MAX17048 fuel gauge breakout (Adafruit #5580): VBAT (the BAT pad) feeds
  // the chip's VDD and CELL pins. The datasheet's absolute maximum for VDD is 6 V; it is
  // meant for one LiPo cell (4.2 V full). Either JST-PH battery connector is
  // the same node as BAT / GND, so wiring only a connector powers it. VIN
  // (or a STEMMA QT socket's V+) feeds only the board's pull-ups and LED;
  // Adafruit gives it 3-5 V.
  max17048: {
    label: 'MAX17048 fuel gauge',
    supplyPins: [
      { name: 'BAT', absMaxVoltage: 6 },
      { name: 'JST1+', absMaxVoltage: 6 },
      { name: 'JST2+', absMaxVoltage: 6 },
      { name: 'VIN', absMaxVoltage: 6 },
      { name: 'QT1-VIN', absMaxVoltage: 6 },
      { name: 'QT2-VIN', absMaxVoltage: 6 },
    ],
    gndPins: ['GND', 'BAT_GND', 'JST1-', 'JST2-', 'QT1-GND', 'QT2-GND'],
  },
  // MT3608-style boost module: the MT3608's VIN is rated to 24 V (abs. max
  // 24 V, datasheet). VOUT+ is the module's own output, not a supply pin.
  'boost-converter': {
    label: 'DC-DC boost converter',
    supplyPins: [{ name: 'VIN+', absMaxVoltage: 24 }],
    gndPins: ['VIN-', 'VOUT-'],
  },
  // Adafruit MOSFET Driver (#5648): V+ is rated 3-30 V (the AO3406 is a
  // 30 V part). The signal input takes 2.5-20 V.
  'mosfet-driver': {
    label: 'MOSFET driver',
    supplyPins: [
      { name: 'V+', absMaxVoltage: 30 },
      { name: 'JST-V+', absMaxVoltage: 30 },
      { name: 'LOAD+', absMaxVoltage: 30 },
    ],
    gndPins: ['GND', 'JST-GND'],
  },
  'hc-sr04': { label: 'HC-SR04 sensor', supplyPins: [{ name: 'VCC', absMaxVoltage: 6 }], gndPins: ['GND'] },
  mpu6050: { label: 'MPU6050 IMU', supplyPins: [{ name: 'VCC', absMaxVoltage: 6 }], gndPins: ['GND'] },
  servo: { label: 'servo motor', supplyPins: [{ name: 'V+', absMaxVoltage: 7.2 }], gndPins: ['GND'] },
  neopixel: { label: 'NeoPixel', supplyPins: [{ name: 'VDD', absMaxVoltage: 6 }], gndPins: ['VSS', 'GND'] },
  // WS2812B strip / cut piece: the same pixel as `neopixel`, fed from either
  // end's +5V pad.
  'neopixel-strip': {
    label: 'NeoPixel strip',
    supplyPins: [
      { name: '5V', absMaxVoltage: 6 },
      { name: '5V_OUT', absMaxVoltage: 6 },
    ],
    gndPins: ['GND', 'GND_OUT'],
  },
  // Mini illuminated pushbutton (Adafruit #3105): the tactile switch is rated
  // 12 V (and 50 mA, which this voltage-only check does not cover). Checked as
  // the voltage across the open contacts. The 16 mm part (#1477) publishes no
  // switch rating, so it is not listed.
  'illuminated-pushbutton-mini-power': {
    label: 'Mini illuminated pushbutton (switch rated 12 V)',
    supplyPins: [
      { name: 'SW1', absMaxVoltage: 12 },
      { name: 'SW2', absMaxVoltage: 12 },
    ],
    gndPins: ['SW2'],
  },
  // Op-amps: the supply across V+ and V- (V- unwired is circuit ground), from
  // the datasheets' absolute maximum ratings: 32 V single supply for the
  // LM358 / LM324, ±18 V (36 V) for the LM741 and TL072.
  'opamp-lm358': { label: 'LM358 op-amp', supplyPins: [{ name: 'V+', absMaxVoltage: 32 }], gndPins: ['V-'] },
  'opamp-lm324': { label: 'LM324 op-amp', supplyPins: [{ name: 'V+', absMaxVoltage: 32 }], gndPins: ['V-'] },
  'opamp-lm741': { label: 'LM741 op-amp', supplyPins: [{ name: 'V+', absMaxVoltage: 36 }], gndPins: ['V-'] },
  'opamp-tl072': { label: 'TL072 op-amp', supplyPins: [{ name: 'V+', absMaxVoltage: 36 }], gndPins: ['V-'] },

  // ── Boards (checked against their own supply pins) ─────────────────────────
  // Each board self-drives its VCC rail to its logic voltage, so normal use
  // sits below these thresholds and never warns; only genuine over-drive does.
  esp32: {
    label: 'ESP32',
    supplyPins: [
      { name: '3V3', absMaxVoltage: 3.6 },
      { name: 'VIN', absMaxVoltage: 6 },
    ],
    gndPins: ['GND', 'GND.1', 'GND.2'],
  },
  'raspberry-pi-pico': {
    label: 'Raspberry Pi Pico',
    supplyPins: [
      { name: '3V3', absMaxVoltage: 3.6 },
      { name: 'VBUS', absMaxVoltage: 5.5 },
      { name: 'VSYS', absMaxVoltage: 5.5 },
    ],
    gndPins: ['GND.1', 'GND.2', 'GND.3', 'GND.4', 'GND'],
  },
  'pi-pico-w': {
    label: 'Raspberry Pi Pico W',
    supplyPins: [
      { name: '3V3', absMaxVoltage: 3.6 },
      { name: 'VBUS', absMaxVoltage: 5.5 },
      { name: 'VSYS', absMaxVoltage: 5.5 },
    ],
    gndPins: ['GND.1', 'GND.2', 'GND.3', 'GND.4', 'GND'],
  },
  attiny85: { label: 'ATtiny85', supplyPins: [{ name: 'VCC', absMaxVoltage: 6 }], gndPins: ['GND'] },
  'arduino-uno': {
    label: 'Arduino Uno',
    supplyPins: [
      { name: '5V', absMaxVoltage: 6 },
      { name: '3.3V', absMaxVoltage: 3.6 },
    ],
    gndPins: ['GND.1', 'GND.2', 'GND.3', 'GND'],
  },
  'arduino-nano': {
    label: 'Arduino Nano',
    supplyPins: [
      { name: '5V', absMaxVoltage: 6 },
      { name: '3V3', absMaxVoltage: 3.6 },
    ],
    gndPins: ['GND.1', 'GND.2', 'GND'],
  },
  'arduino-mega': {
    label: 'Arduino Mega',
    supplyPins: [
      { name: '5V', absMaxVoltage: 6 },
      { name: '3.3V', absMaxVoltage: 3.6 },
    ],
    gndPins: ['GND.1', 'GND.2', 'GND.3', 'GND.4', 'GND'],
  },
};
