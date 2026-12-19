/**
 * MAX17048 LiPo fuel gauge (Analog Devices / Maxim; Adafruit breakout #5580),
 * the register model the tab runs for the `max17048` part.
 *
 * The chip answers at 0x36. Its registers are 16 bits, big-endian, and the
 * pointer counts BYTES: register N is the high byte at N and the low byte at
 * N + 1, and the pointer moves on by one per byte read or written. A write's
 * first byte sets the pointer; the bytes after it are data.
 *
 *   0x02 VCELL    read-only: the cell, 78.125 uV per LSB
 *   0x04 SOC      read-only: high byte whole %, low byte 1/256 %
 *   0x06 MODE     write-only, reads 0x0000
 *   0x08 VERSION  0x0012
 *   0x0A HIBRT    0x8030 at power-on, read/write
 *   0x0C CONFIG   0x971C at power-on, read/write (ALRT is bit 5, cleared by a 0)
 *   0x14 VALRT    0x00FF, read/write
 *   0x16 CRATE    0x0000, read-only (signed, 0.208 %/h per LSB)
 *   0x18 VRESET/ID 0x9600, the high byte read/write, the ID byte read-only
 *   0x1A STATUS   0x0100 at power-on (RI, reset indicator); writes are stored
 *   0xFE CMD      0x5400 is a power-on reset; reads 0x0000
 *   anything else reads 0
 *
 * VCELL is the voltage the part is given (`vcellMv`: the solved BAT+ net, or
 * the panel's fallback). SOC is that voltage read through the LiPo OCV curve
 * the `lipo-battery` part takes its voltage from (simulation/lipoOcv.ts).
 *
 * Alerts. Each new cell voltage is a conversion. At each one:
 *  - VH (STATUS bit 1) is set while VCELL > VALRT.MAX, VL (bit 2) while
 *    VCELL < VALRT.MIN (VALRT: MIN high byte, MAX low byte, 20 mV per LSB);
 *  - HD (bit 4) is set when SOC falls below the CONFIG.ATHD threshold,
 *    (32 - ATHD) %, from at or above it;
 *  - SC (bit 5) is set, with CONFIG.ALSC on, when SOC crosses a whole percent.
 * Any of them sets CONFIG.ALRT, and while ALRT is set the open-drain ALRT pad
 * (INT on the Adafruit board) pulls low (`intPad()`). The firmware clears it
 * by writing ALRT to 0, and the STATUS bits by writing them to 0; a condition
 * that still holds sets them again at the next conversion. A write to VALRT
 * checks VH and VL against the cell at once. RI is set at power-on and does
 * not alert; VR, hibernation and quick-start (MODE 0x4000, the QSTRT pin)
 * change nothing here, since SOC follows the voltage directly.
 *
 * Two behaviours of the real chip are kept because drivers depend on them:
 *  - It is powered from BAT+. Below MAX17048_RULES.powered_mv there is no
 *    chip on the bus: the address is not acknowledged (`powered()`), and it
 *    powers on again with its power-on registers.
 *  - The reset command is not acknowledged: "the MAX1704 will reset before
 *    ACKing, so I2C xfer is expected to *fail* with a NACK" (Adafruit
 *    MAX1704X library, reset()). The low byte of 0x5400 is NACKed.
 *
 * The backend twin, MAX17048Slave in backend/app/services/esp32_i2c_slaves.py,
 * answers the guest of a QEMU board. Both replay
 * test/fixtures/i2c-vectors/max17048.json and both export the rules table
 * that file carries.
 */
import type { I2CDevice } from '../I2CBusManager';
import { LIPO_OCV_CURVE, lipoSocFromMv } from '../lipoOcv';

export const MAX17048_ADDRESS = 0x36;

export const MAX17048_RULES = {
  /** Bytes that are not 0 at power-on (register address -> byte). */
  power_on: {
    0x08: 0x00,
    0x09: 0x12,
    0x0a: 0x80,
    0x0b: 0x30,
    0x0c: 0x97,
    0x0d: 0x1c,
    0x14: 0x00,
    0x15: 0xff,
    0x18: 0x96,
    0x1a: 0x01,
  } as Record<number, number>,
  /** Bytes a write stores and a read returns. */
  writable: [0x0a, 0x0b, 0x0c, 0x0d, 0x14, 0x15, 0x18, 0x1a, 0x1b],
  /** Bytes a write is acknowledged on but that read 0 (MODE, CMD). */
  write_only: [0x06, 0x07, 0xfe, 0xff],
  /** CMD high byte, low byte: a power-on reset, the low byte not acknowledged. */
  reset_command: [0xfe, 0x54, 0x00],
  vcell_register: 0x02,
  soc_register: 0x04,
  vcell_uv_per_lsb: 78.125,
  soc_lsb_per_percent: 256,
  crate_percent_per_hour_per_lsb: 0.208,
  /** Below this cell voltage (mV) the chip is unpowered and does not ACK. */
  powered_mv: 2500,
  ocv_curve: LIPO_OCV_CURVE.map(([mv, pct]) => [mv, pct]),
  /** VALRT.MIN (high byte) and VALRT.MAX (low byte): 20 mV per LSB. */
  valrt_mv_per_lsb: 20,
  /** STATUS (0x1A) high-byte bits. */
  status_bits: { RI: 0x01, VH: 0x02, VL: 0x04, VR: 0x08, HD: 0x10, SC: 0x20, EnVR: 0x40 } as Record<
    string,
    number
  >,
  /** CONFIG (0x0C) low-byte bits; the SOC-low threshold is (athd_full - ATHD) %. */
  config_bits: { SLEEP: 0x80, ALSC: 0x40, ALRT: 0x20, ATHD: 0x1f } as Record<string, number>,
  athd_full_percent: 32,
};

/** What the ALRT pad does: pulls its line low, or lets go (open drain). */
export type Max17048IntPad = 'low' | 'z';

/** Where the panel's fallback starts (sensorControlConfig, max17048.voltage). */
export const MAX17048_DEFAULT_MV = 3850;

/** The 16-bit VCELL register for a cell at `mv` millivolts. */
export function max17048Vcell(mv: number): number {
  const raw = Math.floor((Math.max(0, mv) * 1000) / MAX17048_RULES.vcell_uv_per_lsb + 0.5);
  return Math.min(0xffff, Math.max(0, raw));
}

/** The 16-bit SOC register for a cell at `mv` millivolts. */
export function max17048Soc(mv: number): number {
  const pct = Math.min(100, Math.max(0, lipoSocFromMv(mv)));
  const raw = Math.floor(pct * MAX17048_RULES.soc_lsb_per_percent + 0.5);
  return Math.min(0xffff, Math.max(0, raw));
}

export class VirtualMAX17048 implements I2CDevice {
  address = MAX17048_ADDRESS;
  private regs = new Uint8Array(256);
  private ptr = 0;
  private first = true;
  /** The CMD high byte written in the transfer in progress, null after any other. */
  private cmdHigh: number | null = null;
  private mv = MAX17048_DEFAULT_MV;
  /** SOC (%) at the last conversion, null before the first one. */
  private lastSoc: number | null = null;
  /** Called when the ALRT pad may have moved. */
  onIntChange: (() => void) | null = null;

  constructor(vcellMv = MAX17048_DEFAULT_MV) {
    this.mv = Number.isFinite(vcellMv) ? vcellMv : MAX17048_DEFAULT_MV;
    this.powerOn();
  }

  /** The cell voltage the chip measures (mV). */
  get vcellMv(): number {
    return this.mv;
  }

  set vcellMv(mv: number) {
    if (!Number.isFinite(mv)) return;
    const was = this.powered();
    const changed = mv !== this.mv;
    this.mv = mv;
    // Back from below the supply minimum: the chip went through a power-on.
    if (!was && this.powered()) this.powerOn();
    else if (changed && this.powered()) this.convert(false);
    this.onIntChange?.();
  }

  /** The ALRT pad: low while CONFIG.ALRT is set and the chip is powered. */
  intPad(): Max17048IntPad {
    return this.powered() && this.regs[0x0d] & MAX17048_RULES.config_bits.ALRT ? 'low' : 'z';
  }

  /** Whether BAT+ holds the chip up, so it answers its address at all. */
  powered(): boolean {
    return this.mv >= MAX17048_RULES.powered_mv;
  }

  start(_read: boolean): void {
    this.first = true;
  }

  writeByte(value: number): boolean {
    if (!this.powered()) return false;
    const v = value & 0xff;
    if (this.first) {
      this.ptr = v;
      this.first = false;
      this.cmdHigh = null;
      return true;
    }
    const reg = this.ptr;
    this.ptr = (this.ptr + 1) & 0xff;
    const ack = this.write(reg, v);
    this.onIntChange?.();
    return ack;
  }

  readByte(): number {
    if (!this.powered()) return 0xff;
    const v = this.read(this.ptr);
    this.ptr = (this.ptr + 1) & 0xff;
    return v;
  }

  stop(): void {
    this.first = true;
    this.cmdHigh = null;
  }

  dumpRegisters(): Uint8Array {
    const out = new Uint8Array(256);
    for (let r = 0; r < 256; r++) out[r] = this.read(r);
    return out;
  }

  private powerOn(): void {
    this.regs.fill(0);
    for (const [reg, v] of Object.entries(MAX17048_RULES.power_on)) this.regs[Number(reg)] = v;
    this.cmdHigh = null;
    this.lastSoc = max17048Soc(this.mv) / MAX17048_RULES.soc_lsb_per_percent;
  }

  /**
   * One conversion: set the STATUS bits whose condition holds now, and
   * CONFIG.ALRT when any did. `voltageOnly` checks VH and VL alone (a write
   * to VALRT), leaving the SOC alerts to the next new cell voltage.
   */
  private convert(voltageOnly: boolean): void {
    const R = MAX17048_RULES;
    const S = R.status_bits;
    let fired = 0;
    if (this.mv > this.regs[0x15] * R.valrt_mv_per_lsb) fired |= S.VH;
    if (this.mv < this.regs[0x14] * R.valrt_mv_per_lsb) fired |= S.VL;
    if (!voltageOnly) {
      const soc = max17048Soc(this.mv) / R.soc_lsb_per_percent;
      const cfg = this.regs[0x0d];
      const threshold = R.athd_full_percent - (cfg & R.config_bits.ATHD);
      const prev = this.lastSoc;
      if (prev !== null && prev >= threshold && soc < threshold) fired |= S.HD;
      if (prev !== null && cfg & R.config_bits.ALSC && Math.floor(soc) !== Math.floor(prev))
        fired |= S.SC;
      this.lastSoc = soc;
    }
    if (fired) {
      this.regs[0x1a] |= fired;
      this.regs[0x0d] |= R.config_bits.ALRT;
    }
  }

  private read(reg: number): number {
    switch (reg) {
      case 0x02:
        return max17048Vcell(this.mv) >> 8;
      case 0x03:
        return max17048Vcell(this.mv) & 0xff;
      case 0x04:
        return max17048Soc(this.mv) >> 8;
      case 0x05:
        return max17048Soc(this.mv) & 0xff;
      default:
        return this.regs[reg];
    }
  }

  /** One data byte at `reg`; false is a NACK. */
  private write(reg: number, v: number): boolean {
    const [cmdHi, cmdMsb, cmdLsb] = MAX17048_RULES.reset_command;
    if (reg === cmdHi) {
      this.cmdHigh = v;
      return true;
    }
    if (reg === cmdHi + 1) {
      const reset = this.cmdHigh === cmdMsb && v === cmdLsb;
      this.cmdHigh = null;
      if (reset) {
        this.powerOn();
        return false;
      }
      return true;
    }
    this.cmdHigh = null;
    if (MAX17048_RULES.writable.includes(reg)) this.regs[reg] = v;
    if (reg === 0x14 || reg === 0x15) this.convert(true);
    return true;
  }
}
