//! LiPo level from an Adafruit MAX17048 fuel gauge on I2C.
//!
//! Wiring: SDA to D9, SCL to D10, Qwiic VIN to 3.3 V for the pull-ups,
//! and common ground. The MAX17048 itself is powered by the LiPo on JST PH.
//! Address 0x36, run at 100 kHz.
//!
//! The gauge tracks the cell itself (ModelGauge), so the percentage is its
//! state of charge rather than a guess from the voltage. Registers are 16-bit
//! big-endian: write the register address, then read two bytes.
//!
//! A missing or silent gauge never stops the firmware: [`Battery::read`]
//! returns `None` on any I2C error and the caller reports nothing.

use esp_hal::{
    Blocking,
    gpio::interconnect::{PeripheralInput, PeripheralOutput},
    i2c::master::{Config, I2c, SoftwareTimeout},
    peripherals::I2C0,
    time::{Duration, Rate},
};
use esp_println::println;

/// 7-bit I2C address of the MAX17048.
const ADDRESS: u8 = 0x36;
/// Cell voltage, 78.125 µV per LSB.
const REG_VCELL: u8 = 0x02;
/// State of charge: high byte whole %, low byte 1/256 %.
const REG_SOC: u8 = 0x04;
/// Production version, 0x001x.
const REG_VERSION: u8 = 0x08;
/// Hibernate thresholds: 0xFFFF forces hibernate, 0x0000 keeps it awake.
const REG_HIBRT: u8 = 0x0A;
/// Longest one I2C transaction may take before it counts as failed (so a
/// missing gauge or a stuck bus can't hang the button loop).
const TIMEOUT_MS: u64 = 10;

/// One measurement.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Reading {
    /// Cell voltage in mV.
    pub millivolts: u32,
    /// State of charge, 0-100.
    pub percent: u8,
}

/// The fuel gauge on its I2C bus.
pub struct Battery<'d> {
    /// `None` when the I2C driver could not be set up at all.
    i2c: Option<I2c<'d, Blocking>>,
    /// The gauge has answered at least once (start-up or a later read).
    present: bool,
}

impl<'d> Battery<'d> {
    /// `sda` is the XIAO's D9 and `scl` its D10:
    /// `xiao!(peripherals, D9)`, `xiao!(peripherals, D10)`. Reads the gauge's
    /// version and prints `BATTERY gauge MAX17048 v0x00NN` or
    /// `BATTERY gauge not found`; a gauge that answers is taken out of
    /// hibernate (where [`Battery::hibernate`] put it before deep sleep).
    pub fn new(
        i2c0: I2C0<'d>,
        sda: impl PeripheralInput<'d> + PeripheralOutput<'d>,
        scl: impl PeripheralInput<'d> + PeripheralOutput<'d>,
    ) -> Self {
        let config = Config::default()
            .with_frequency(Rate::from_khz(100))
            .with_software_timeout(SoftwareTimeout::Transaction(Duration::from_millis(TIMEOUT_MS)));
        let i2c = I2c::new(i2c0, config).ok().map(|i2c| i2c.with_sda(sda).with_scl(scl));
        let mut battery = Self { i2c, present: false };
        match battery.read_reg(REG_VERSION) {
            Some(version) => {
                println!("BATTERY gauge MAX17048 v0x{:04X}", version);
                battery.present = true;
                battery.write_reg(REG_HIBRT, 0x0000);
            }
            None => println!("BATTERY gauge not found"),
        }
        battery
    }

    /// Cell voltage and state of charge, or `None` if the gauge doesn't answer.
    pub fn read(&mut self) -> Option<Reading> {
        let vcell = self.read_reg(REG_VCELL)?;
        let soc = self.read_reg(REG_SOC)?;
        self.present = true;
        Some(Reading {
            // 78.125 µV = 625/8 µV per LSB; the product fits in a u32.
            millivolts: u32::from(vcell) * 625 / 8000,
            // Whole percent; the gauge can read a little over 100 % for a while.
            percent: (soc >> 8).min(100) as u8,
        })
    }

    /// Puts the gauge in hibernate (its lowest-current mode) before deep
    /// sleep. Does nothing if the gauge never answered.
    pub fn hibernate(&mut self) {
        if self.present {
            self.write_reg(REG_HIBRT, 0xFFFF);
        }
    }

    fn read_reg(&mut self, reg: u8) -> Option<u16> {
        let mut buf = [0u8; 2];
        self.i2c.as_mut()?.write_read(ADDRESS, &[reg], &mut buf).ok()?;
        Some(u16::from_be_bytes(buf))
    }

    /// Writes a register; a failure is ignored (the next read shows it).
    fn write_reg(&mut self, reg: u8, value: u16) {
        let [hi, lo] = value.to_be_bytes();
        if let Some(i2c) = self.i2c.as_mut() {
            let _ = i2c.write(ADDRESS, &[reg, hi, lo]);
        }
    }
}
