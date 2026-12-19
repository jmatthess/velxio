//! Battery bar for a 5 V, 800 kHz WS2812-compatible RGB strip on D1.

use esp_hal::{
    Blocking,
    gpio::{Level, interconnect::PeripheralOutput},
    peripherals::RMT,
    rmt::{CHANNEL_RAM_SIZE, Channel, PulseCode, Rmt, Tx, TxChannelConfig, TxChannelCreator},
    time::{Instant, Rate},
};
use esp_println::println;

/// Match the number of individually addressable pixels on the cut strip.
pub const PIXEL_COUNT: usize = 6;
// Bytes on the wire are GRB, most significant bit first.
const OFF: [u8; 3] = [0, 0, 0];
const GREEN: [u8; 3] = [32, 0, 0];
const RED: [u8; 3] = [0, 32, 0];
// RMT counter at 40 MHz divided by two gives 50 ns ticks.
const ZERO: PulseCode = PulseCode::new(Level::High, 7, Level::Low, 18);
const ONE: PulseCode = PulseCode::new(Level::High, 14, Level::Low, 11);
const RESET: PulseCode = PulseCode::new(Level::Low, 3600, Level::Low, 3600);
const FRAME_LEN: usize = PIXEL_COUNT * 24 + 2;
const POWER_SETTLE_MS: u64 = 50;
const TX_TIMEOUT_MS: u64 = 4;

pub struct Strip<'d> {
    channel: Option<Channel<'d, Blocking, Tx>>,
    power_on_at: Option<Instant>,
    shown: Option<(usize, [u8; 3])>,
    last_failure: Option<Instant>,
}

impl<'d> Strip<'d> {
    pub fn new(rmt: RMT<'d>, pin: impl PeripheralOutput<'d>) -> Self {
        let config = TxChannelConfig::default()
            .with_clk_divider(2)
            .with_idle_output(true)
            .with_idle_output_level(Level::Low)
            .with_memsize(FRAME_LEN.div_ceil(CHANNEL_RAM_SIZE).min(4) as u8);
        let channel = Rmt::new(rmt, Rate::from_mhz(40))
            .and_then(|rmt| rmt.channel0.configure_tx(&config))
            .map(|channel| channel.with_pin(pin));
        if let Err(err) = &channel {
            println!("STRIP setup error: {:?}", err);
        }
        Self { channel: channel.ok(), power_on_at: None, shown: None, last_failure: None }
    }

    /// Wait for the D3-controlled supply on power-up, then update the bar
    /// whenever its appearance changes. Off/unknown displays a black frame.
    pub fn show(&mut self, on: bool, percent: Option<u8>) {
        let percent = if on {
            if self.power_on_at.is_none() {
                self.shown = None;
                self.last_failure = None;
            }
            let powered_at = self.power_on_at.get_or_insert_with(Instant::now);
            if powered_at.elapsed().as_millis() < POWER_SETTLE_MS {
                return;
            }
            percent.unwrap_or(0).min(100)
        } else {
            if self.power_on_at.take().is_some() {
                self.shown = None;
                self.last_failure = None;
            }
            0
        };
        let lit = (usize::from(percent) * PIXEL_COUNT).div_ceil(100);
        let color = match percent {
            0 => OFF,
            1..=20 => RED,
            _ => GREEN,
        };
        if self.shown == Some((lit, color))
            || self.last_failure.is_some_and(|at| at.elapsed().as_millis() < 250)
        {
            return;
        }
        if let Some(channel) = self.channel.as_mut() {
            if send_frame(channel, lit, color).is_err() {
                self.last_failure = Some(Instant::now());
                println!("STRIP transmission failed");
                return;
            }
        }
        self.shown = Some((lit, color));
    }
}

fn send_frame(channel: &mut Channel<'_, Blocking, Tx>, lit: usize, color: [u8; 3]) -> Result<(), ()> {
    let mut frame = [PulseCode::end_marker(); FRAME_LEN];
    for (pixel, symbols) in frame[..PIXEL_COUNT * 24].chunks_exact_mut(24).enumerate() {
        let grb = if pixel < lit { color } else { OFF };
        for (byte, bits) in grb.into_iter().zip(symbols.chunks_exact_mut(8)) {
            for (shift, symbol) in bits.iter_mut().rev().enumerate() {
                *symbol = if byte & (1 << shift) != 0 { ONE } else { ZERO };
            }
        }
    }
    frame[FRAME_LEN - 2] = RESET;

    let started_at = Instant::now();
    let mut tx = channel.reborrow().transmit(&frame).map_err(|_| ())?;
    while !tx.poll() {
        if started_at.elapsed().as_millis() >= TX_TIMEOUT_MS {
            return Err(());
        }
    }
    tx.wait().map(|_| ()).map_err(|_| ())
}
