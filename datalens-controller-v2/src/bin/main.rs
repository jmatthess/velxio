//! DataLens controller (Seeed XIAO ESP32-C6): power, mode (blue) and event
//! (white) buttons plus two mode LEDs, and (with the `hardware` feature) a
//! Bluetooth LE keyboard + mouse called "DataLens Controller".
//!
//! Wiring (every switch closes to GND, internal pull-up: pressed reads LOW;
//! every light goes pin -> 220R -> LED+ / anode, LED- / cathode -> GND):
//!
//! | Part                          | Switch       | Light            |
//! |-------------------------------|--------------|------------------|
//! | Power, mini blue power symbol | D0 (GPIO0)   | D3 (GPIO21)      |
//! | Mode, 16 mm blue              | D8 (GPIO19)  | D4 (GPIO22)      |
//! | Event, 16 mm white            | D2 (GPIO2)   | D5 (GPIO23)      |
//! | Mode LED 1 (mouse-click mode) | -            | D6 (GPIO16)      |
//! | Mode LED 2 (key-event mode)   | -            | D7 (GPIO17)      |
//! | Fuel gauge MAX17048           | SDA D9 (GPIO20), SCL D10 (GPIO18), 0x36 |
//! | Addressable battery strip     | D1 (GPIO1), WS2812 data |
//! | Strip supply control         | D3 (GPIO21), shared with power light |
//!
//! Battery (`src/battery.rs`): the MAX17048's state of charge and cell
//! voltage over I2C (100 kHz), read at start-up and every 30 s and printed as
//! `BATTERY <V> <percent>%`; with Bluetooth it is also the level Windows shows.
//! Start-up prints `BATTERY gauge MAX17048 v0x00NN` or `BATTERY gauge not
//! found`; without a gauge nothing is reported and everything else runs as
//! usual. The gauge is put in hibernate before deep sleep and woken on start.
//!
//! LED strip (`src/strip.rs`): battery percentage bar sent over RMT on D1.
//! A missing reading, soft off or deep sleep leaves the strip dark.
//!
//! Behaviour (button logic in `src/controller.rs`, shared by every build):
//! - White (event): light on and blinks off on each press (with Bluetooth,
//!   on only while a host is connected); the current mode's
//!   LED goes dark while it is held (at least 200 ms). Each press prints
//!   `EVENT white <n>` (what the PC listener reads), then `ACTION ...` for
//!   the current mode. With Bluetooth and a paired host connected, it also
//!   sends the action: mode 1 a left mouse click (button down, then up),
//!   mode 2 key F13 (down, then up). Not connected: serial output only.
//! - Blue (mode): a short press toggles mode 1 <-> 2 (`MODE <n>`); exactly one
//!   mode LED is lit. While pairing, a short press cancels it instead.
//!   Its light shows the connection: solid when a host is connected (over an
//!   encrypted, paired link), a fast blink while pairing, and a slow pulse
//!   (1 s on, 2 s off) otherwise. Builds without Bluetooth never connect, so
//!   it always pulses.
//! - Power + blue held together for 2 s: pairing (`PAIRING start`) until a
//!   host connects (`PAIRING done`), a blue press (`PAIRING cancel`) or 30 s
//!   (`PAIRING timeout`). A press that was part of the pair never counts as a
//!   mode press or a power hold. With Bluetooth, pairing drops the current
//!   host and advertises discoverable; the first host to pair replaces the
//!   stored bond (one host at a time). A host reconnecting with its old bond
//!   is dropped while pairing, so it does not end pairing.
//! - Power: light on and battery bar shown while running. Hold it alone for 3 s to
//!   switch off (`POWER off`, all lights and the strip out). A short press alone does nothing.
//!   - With the `deep-sleep` feature (real board: `cargo c6-test`, `cargo c6`)
//!     off is deep sleep, woken by a press of the power button (D0 = GPIO0, a
//!     low-power pad). The wake is a reset: it skips the lamp test and keeps
//!     the mode in RTC memory; the Bluetooth bond is read back from flash.
//!   - Without it (the simulator build) off is a soft off: the chip keeps
//!     running with every light out, and a press switches it back on.
//!
//! Bluetooth (`hardware` feature, `cargo c6`; see `src/ble.rs`): HID over GATT
//! with a keyboard (report 1) and mouse (report 2), LE Secure Connections
//! "Just Works" bonding, the bond kept in flash (`src/bond_store.rs`). Outside
//! pairing it advertises (not discoverable) only when a bond exists, so the
//! bonded host reconnects by itself; other hosts are dropped. `BLE ...` lines
//! on serial report what it does. Builds without `hardware` (the simulator
//! and `cargo c6-test`) run the same button loop without the radio.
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
};
#[cfg(feature = "deep-sleep")]
use esp_hal::rtc_cntl::sleep::LowPower;
use esp_println::println;
use velxio_rust::{
    battery::{Battery, Reading},
    controller::{self, Board, Controller},
    pins,
    strip::Strip,
    xiao,
};

// This creates a default app-descriptor required by the esp-idf bootloader.
esp_bootloader_esp_idf::esp_app_desc!();

fn pull_up() -> InputConfig {
    InputConfig::default().with_pull(Pull::Up)
}

/// Takes the switch and light pins out of `peripherals`. Lights start as the
/// firmware always has: all on except mode LED 2.
macro_rules! board {
    ($p:ident) => {
        Board {
            power_btn: Input::new(xiao!($p, D0), pull_up()),
            blue_btn: Input::new(xiao!($p, D8), pull_up()),
            white_btn: Input::new(xiao!($p, D2), pull_up()),
            power_light: Output::new(xiao!($p, D3), Level::High, OutputConfig::default()),
            blue_light: Output::new(xiao!($p, D4), Level::High, OutputConfig::default()),
            white_light: Output::new(xiao!($p, D5), Level::High, OutputConfig::default()),
            mode_led1: Output::new(xiao!($p, D6), Level::High, OutputConfig::default()),
            mode_led2: Output::new(xiao!($p, D7), Level::Low, OutputConfig::default()),
        }
    };
}

/// Banner, then the lamp test on a cold start or `POWER wake` after deep sleep.
fn start_up(board: &mut Board<'_>, woke: bool, delay: &Delay) {
    println!(
        "DataLens controller on {}: power D0/D3, mode (blue) D8/D4, event (white) D2/D5, mode LEDs D6/D7 (GPIO{}/GPIO{}), battery strip data D1 (GPIO{}), fuel gauge I2C SDA D9 (GPIO{}) SCL D10 (GPIO{})",
        pins::CHIP,
        pins::D[6],
        pins::D[7],
        pins::D[1],
        pins::D[9],
        pins::D[10]
    );
    if woke {
        println!("POWER wake (from deep sleep)");
    } else {
        board.lamp_test(delay);
    }
}

/// How often the battery is measured.
const BATTERY_EVERY_MS: u32 = 30_000;

/// Prints a battery reading.
fn report_battery(reading: Reading) {
    println!(
        "BATTERY {}.{:02}V {}%",
        reading.millivolts / 1000,
        reading.millivolts % 1000 / 10,
        reading.percent
    );
}

/// Simulator and buttons-only builds: a blocking 5 ms polling loop.
#[cfg(not(feature = "hardware"))]
#[allow(
    clippy::large_stack_frames,
    reason = "it's not unusual to allocate larger buffers etc. in main"
)]
#[esp_hal::main]
fn main() -> ! {
    let config = esp_hal::Config::default().with_cpu_clock(CpuClock::max());
    let peripherals = esp_hal::init(config);
    #[cfg(feature = "deep-sleep")]
    let mut low_power = LowPower::new(peripherals.LPWR);
    let woke = controller::woke_from_deep_sleep();

    let mut board = board!(peripherals);
    let initial = board.inputs();
    let mut strip = Strip::new(peripherals.RMT, xiao!(peripherals, D1));
    let delay = Delay::new();
    start_up(&mut board, woke, &delay);
    let mut battery = Battery::new(peripherals.I2C0, xiao!(peripherals, D9), xiao!(peripherals, D10));
    let mut latest = battery.read();
    if let Some(reading) = latest {
        report_battery(reading);
    }
    let mut battery_ms = 0u32;

    let mut ctl = Controller::new(initial, controller::start_mode(woke));
    loop {
        let step = ctl.step(board.inputs(), false, false);
        battery_ms += controller::POLL_MS;
        if battery_ms >= BATTERY_EVERY_MS {
            battery_ms = 0;
            latest = battery.read();
            if let Some(reading) = latest {
                report_battery(reading);
            }
        }
        strip.show(step.lights.strip, latest.map(|reading| reading.percent));
        board.show(&step.lights);
        #[cfg(feature = "deep-sleep")]
        if step.power_off {
            // A pad already at its wake level ends the sleep at once: wait
            // until the button has been let go (and stays up).
            while !ctl.power_released(board.power_btn.is_low()) {
                delay.delay_millis(controller::POLL_MS);
            }
            battery.hibernate();
            controller::deep_sleep(&mut board.power_btn, &mut low_power, ctl.mode());
        }
        delay.delay_millis(controller::POLL_MS);
    }
}

/// Real board with Bluetooth: the same button loop as an async task every
/// 5 ms, beside the Bluetooth task.
#[cfg(feature = "hardware")]
#[allow(
    clippy::large_stack_frames,
    reason = "it's not unusual to allocate larger buffers etc. in main"
)]
#[esp_rtos::main]
async fn main(spawner: embassy_executor::Spawner) {
    use core::sync::atomic::Ordering;
    use embassy_time::{Duration, Timer};
    use velxio_rust::{
        ble::{COMMANDS, CONNECTED, Command, PAIRING_ADVERTISING},
        controller::Action,
    };

    let config = esp_hal::Config::default().with_cpu_clock(CpuClock::max());
    let peripherals = esp_hal::init(config);
    // The BLE controller allocates its buffers on this heap.
    esp_alloc::heap_allocator!(size: 72 * 1024);
    let timg0 = esp_hal::timer::timg::TimerGroup::new(peripherals.TIMG0);
    esp_rtos::start(timg0.timer0, peripherals.FROM_CPU_INTR0);
    let mut low_power = LowPower::new(peripherals.LPWR);
    let woke = controller::woke_from_deep_sleep();

    // XIAO ESP32-C6 RF switch: GPIO3 LOW powers it, GPIO14 picks the antenna
    // (LOW = onboard ceramic, HIGH = external U.FL). Unpowered, the radio
    // reaches the antenna badly and links drop even at short range. Kept
    // alive for as long as main runs (it never returns).
    let _rf_switch_power = Output::new(peripherals.GPIO3, Level::Low, OutputConfig::default());
    let _antenna_select = Output::new(peripherals.GPIO14, Level::Low, OutputConfig::default());

    let mut board = board!(peripherals);
    let initial = board.inputs();
    let mut strip = Strip::new(peripherals.RMT, xiao!(peripherals, D1));
    start_up(&mut board, woke, &Delay::new());

    let mut battery = Battery::new(peripherals.I2C0, xiao!(peripherals, D9), xiao!(peripherals, D10));

    spawner.spawn(ble_task(peripherals.BT, peripherals.FLASH).unwrap());

    let send = |command: Command| {
        if COMMANDS.try_send(command).is_err() {
            println!("BLE busy: command dropped");
        }
    };
    // Measure now and every BATTERY_EVERY_MS; tell the Bluetooth side when
    // the percentage changes. Without a gauge nothing is reported or sent.
    let mut latest = battery.read();
    let mut last_reported = latest.map(|reading| reading.percent);
    if let Some(reading) = latest {
        report_battery(reading);
        send(Command::Battery(reading.percent));
    }
    let mut battery_ms = 0u32;
    let poll = Duration::from_millis(controller::POLL_MS as u64);
    let mut ctl = Controller::new(initial, controller::start_mode(woke));
    let mut pairing = false;
    loop {
        let connected = CONNECTED.load(Ordering::Relaxed);
        let pairing_advertising = PAIRING_ADVERTISING.load(Ordering::Relaxed);
        let step = ctl.step(board.inputs(), connected, pairing_advertising);
        battery_ms += controller::POLL_MS;
        if battery_ms >= BATTERY_EVERY_MS {
            battery_ms = 0;
            latest = battery.read();
            if let Some(reading) = latest {
                report_battery(reading);
                if last_reported != Some(reading.percent) {
                    send(Command::Battery(reading.percent));
                    last_reported = Some(reading.percent);
                }
            }
        }
        strip.show(step.lights.strip, latest.map(|reading| reading.percent));
        board.show(&step.lights);
        if let Some(action) = step.action
            && connected
        {
            send(match action {
                Action::MouseClick => Command::MouseClick,
                Action::KeyF13 => Command::KeyF13,
            });
        }
        if ctl.pairing() != pairing {
            pairing = ctl.pairing();
            send(if pairing { Command::PairingStart } else { Command::PairingStop });
        }
        if step.power_off {
            // Let the host know we are going, then wait for the power button
            // to be let go (a pad at its wake level ends the sleep at once).
            send(Command::Disconnect);
            while !ctl.power_released(board.power_btn.is_low()) {
                Timer::after(poll).await;
            }
            battery.hibernate();
            controller::deep_sleep(&mut board.power_btn, &mut low_power, ctl.mode());
        }
        Timer::after(poll).await;
    }
}

#[cfg(feature = "hardware")]
#[embassy_executor::task]
async fn ble_task(bt: esp_hal::peripherals::BT<'static>, flash: esp_hal::peripherals::FLASH<'static>) {
    velxio_rust::ble::run(bt, flash).await;
}
