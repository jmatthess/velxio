//! DataLens controller (Seeed XIAO ESP32-C6): power, mode and event buttons
//! plus two mode LEDs.
//!
//! Wiring (every switch closes to GND, internal pull-up: pressed reads LOW;
//! every light goes pin -> 220R -> LED+ / anode, LED- / cathode -> GND):
//!
//! | Part                          | Switch       | Light            |
//! |-------------------------------|--------------|------------------|
//! | Power, mini blue power symbol | D0 (GPIO0)   | D3 (GPIO21)      |
//! | Mode, 16 mm blue              | D1 (GPIO1)   | D4 (GPIO22)      |
//! | Event, 16 mm white            | D2 (GPIO2)   | D5 (GPIO23)      |
//! | Mode LED 1 (mouse-click mode) | -            | D6 (GPIO16)      |
//! | Mode LED 2 (key-event mode)   | -            | D7 (GPIO17)      |
//!
//! Behaviour:
//! - White: light stays on so it can be found; it blinks off briefly on each
//!   press. Each press prints `EVENT white <n>` (what the PC listener reads),
//!   followed by `ACTION ...` for the current mode.
//! - Blue: short press toggles mode 1 <-> 2 (`MODE <n>`); exactly one mode LED
//!   is lit. Hold 3 s to enter pairing (`PAIRING start`): the blue light blinks
//!   until a short press or the timeout. Bluetooth itself is not in this
//!   firmware yet; this is the button/LED behaviour it will drive.
//! - Power: light on while running. Hold 3 s to switch off (`POWER off`, all
//!   lights out); a short press switches back on. This is a soft off for now;
//!   deep sleep with wake on GPIO0 comes with the Bluetooth firmware.
#![no_std]
#![no_main]
#![deny(
    clippy::mem_forget,
    reason = "mem::forget is generally not safe to do with esp_hal types, especially those \
    holding buffers for the duration of a data transfer."
)]
#![deny(clippy::large_stack_frames)]

use esp_backtrace as _;
use esp_hal::{
    clock::CpuClock,
    delay::Delay,
    gpio::{Input, InputConfig, Level, Output, OutputConfig, Pull},
    main,
};
use esp_println::println;
use velxio_rust::{pins, xiao};

// This creates a default app-descriptor required by the esp-idf bootloader.
esp_bootloader_esp_idf::esp_app_desc!();

/// How often the switches are sampled.
const POLL_MS: u32 = 5;
/// How long a switch must read the same level before we believe it.
const DEBOUNCE_MS: u32 = 20;
/// Hold time for power-off and for pairing.
const HOLD_MS: u32 = 3000;
/// How long the white light goes dark on a press.
const BLINK_MS: u32 = 100;
/// Pairing gives up after this long.
const PAIRING_MS: u32 = 30_000;
/// Blue light blink half-period while pairing.
const PAIRING_BLINK_MS: u32 = 250;

/// What a debounced button did during one poll.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Edge {
    None,
    Pressed,
    /// Held for `HOLD_MS`; fires once while the button is still down.
    LongHold,
    /// Let go. `long` is true when this press already fired `LongHold`.
    Released { long: bool },
}

/// A debounced switch to GND with press-and-hold detection.
struct Button<'a> {
    pin: Input<'a>,
    pressed: bool,
    stable_ms: u32,
    held_ms: u32,
    long_fired: bool,
}

impl<'a> Button<'a> {
    fn new(pin: Input<'a>) -> Self {
        Self { pin, pressed: false, stable_ms: 0, held_ms: 0, long_fired: false }
    }

    fn poll(&mut self) -> Edge {
        let raw = self.pin.is_low();
        if self.pressed {
            self.held_ms = self.held_ms.saturating_add(POLL_MS);
        }
        if raw != self.pressed {
            self.stable_ms += POLL_MS;
            if self.stable_ms >= DEBOUNCE_MS {
                self.pressed = raw;
                self.stable_ms = 0;
                if raw {
                    self.held_ms = 0;
                    self.long_fired = false;
                    return Edge::Pressed;
                }
                return Edge::Released { long: self.long_fired };
            }
        } else {
            self.stable_ms = 0;
        }
        if self.pressed && !self.long_fired && self.held_ms >= HOLD_MS {
            self.long_fired = true;
            return Edge::LongHold;
        }
        Edge::None
    }
}

fn pull_up() -> InputConfig {
    InputConfig::default().with_pull(Pull::Up)
}

#[allow(
    clippy::large_stack_frames,
    reason = "it's not unusual to allocate larger buffers etc. in main"
)]
#[main]
fn main() -> ! {
    let config = esp_hal::Config::default().with_cpu_clock(CpuClock::max());
    let peripherals = esp_hal::init(config);

    let mut power_btn = Button::new(Input::new(xiao!(peripherals, D0), pull_up()));
    let mut mode_btn = Button::new(Input::new(xiao!(peripherals, D1), pull_up()));
    let mut event_btn = Button::new(Input::new(xiao!(peripherals, D2), pull_up()));

    let mut power_light = Output::new(xiao!(peripherals, D3), Level::High, OutputConfig::default());
    let mut mode_light = Output::new(xiao!(peripherals, D4), Level::High, OutputConfig::default());
    let mut event_light = Output::new(xiao!(peripherals, D5), Level::High, OutputConfig::default());
    let mut mode_led1 = Output::new(xiao!(peripherals, D6), Level::High, OutputConfig::default());
    let mut mode_led2 = Output::new(xiao!(peripherals, D7), Level::Low, OutputConfig::default());

    println!(
        "DataLens controller on {}: power D0/D3, mode D1/D4, event D2/D5, mode LEDs D6/D7 (GPIO{}/GPIO{})",
        pins::CHIP,
        pins::D[6],
        pins::D[7]
    );

    let delay = Delay::new();
    let mut powered = true;
    let mut mode: u8 = 1;
    let mut presses = 0u32;
    let mut blink_ms = 0u32; // white light dark time left
    let mut pairing_ms = 0u32; // pairing time left, 0 = not pairing
    println!("POWER on");
    println!("MODE {}", mode);

    loop {
        match power_btn.poll() {
            Edge::LongHold if powered => {
                powered = false;
                pairing_ms = 0;
                println!("POWER off");
            }
            Edge::Released { long: false } if !powered => {
                powered = true;
                println!("POWER on");
                println!("MODE {}", mode);
            }
            _ => {}
        }

        if powered {
            match mode_btn.poll() {
                Edge::Released { long: false } => {
                    if pairing_ms > 0 {
                        pairing_ms = 0;
                        println!("PAIRING cancel");
                    } else {
                        mode = if mode == 1 { 2 } else { 1 };
                        println!("MODE {}", mode);
                    }
                }
                Edge::LongHold => {
                    pairing_ms = PAIRING_MS;
                    println!("PAIRING start");
                }
                _ => {}
            }

            if event_btn.poll() == Edge::Pressed {
                presses += 1;
                blink_ms = BLINK_MS;
                println!("EVENT white {}", presses);
                if mode == 1 {
                    println!("ACTION mouse-click");
                } else {
                    println!("ACTION key F13");
                }
            }

            if pairing_ms > 0 {
                pairing_ms = pairing_ms.saturating_sub(POLL_MS);
                if pairing_ms == 0 {
                    println!("PAIRING timeout");
                }
            }
            blink_ms = blink_ms.saturating_sub(POLL_MS);
        } else {
            // Keep the debouncers in step so a press held through power-on
            // isn't seen as new.
            let _ = mode_btn.poll();
            let _ = event_btn.poll();
        }

        // Lights.
        let pairing_dark = pairing_ms > 0 && (pairing_ms / PAIRING_BLINK_MS) % 2 == 1;
        power_light.set_level(Level::from(powered));
        mode_light.set_level(Level::from(powered && !pairing_dark));
        event_light.set_level(Level::from(powered && blink_ms == 0));
        mode_led1.set_level(Level::from(powered && mode == 1));
        mode_led2.set_level(Level::from(powered && mode == 2));

        delay.delay_millis(POLL_MS);
    }
}
