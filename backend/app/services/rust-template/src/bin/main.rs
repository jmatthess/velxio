//! Blink + button for a Seeed XIAO ESP32-C3 (simulated) or ESP32-C6.
//!
//! Wiring: an LED (with resistor) from D10 to GND, and a push button from
//! D1 to GND. The LED blinks at 2 Hz; each button press switches between
//! slow and fast blinking. Messages appear in the Serial Monitor.
#![no_std]
#![no_main]
#![deny(
    clippy::mem_forget,
    reason = "mem::forget is generally not safe to do with esp_hal types, especially those \
    holding buffers for the duration of a data transfer."
)]
#![deny(clippy::large_stack_frames)]

use esp_hal::{
    clock::CpuClock,
    gpio::{Input, InputConfig, Level, Output, OutputConfig, Pull},
    main,
    time::Duration,
};
use esp_backtrace as _;
use esp_println::println;
use velxio_rust::{pins, sleep::Sleeper, xiao};

// This creates a default app-descriptor required by the esp-idf bootloader.
// For more information see: <https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-reference/system/app_image_format.html#application-description>
esp_bootloader_esp_idf::esp_app_desc!();

#[allow(
    clippy::large_stack_frames,
    reason = "it's not unusual to allocate larger buffers etc. in main"
)]
#[main]
fn main() -> ! {
    let config = esp_hal::Config::default().with_cpu_clock(CpuClock::max());
    let peripherals = esp_hal::init(config);
    // Use `sleeper.sleep(..)` to wait (see src/sleep.rs for why).
    let mut sleeper = Sleeper::new(peripherals.SYSTIMER);

    println!("Hello from Rust on {}!", pins::CHIP);

    // LED on D10, off at start.
    let mut led = Output::new(xiao!(peripherals, D10), Level::Low, OutputConfig::default());
    // Button on D1 to GND: pulled up, so it reads low while pressed.
    let button = Input::new(
        xiao!(peripherals, D1),
        InputConfig::default().with_pull(Pull::Up),
    );

    println!("LED on GPIO{}, button on GPIO{}", pins::D[10], pins::D[1]);

    let mut was_up = button.is_high();
    let mut fast = false;
    loop {
        led.toggle();
        println!("LED {}", if led.is_set_high() { "ON" } else { "OFF" });

        // 2 Hz blink = toggle every 250 ms; fast mode toggles every 50 ms.
        // Check the button every 10 ms while waiting.
        let steps = if fast { 5 } else { 25 };
        for _ in 0..steps {
            sleeper.sleep(Duration::from_millis(10));
            let up = button.is_high();
            if was_up && !up {
                fast = !fast;
                println!("Button pressed: {} blink", if fast { "fast" } else { "slow" });
            }
            was_up = up;
        }
    }
}
