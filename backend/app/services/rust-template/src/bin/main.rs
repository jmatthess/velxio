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

use core::cell::{Cell, RefCell};

use critical_section::Mutex;
use esp_backtrace as _;
use esp_hal::{
    clock::CpuClock,
    delay::Delay,
    gpio::{Event, Input, InputConfig, Io, Level, Output, OutputConfig, Pull},
    handler, main,
};
use esp_println::println;
use velxio_rust::{pins, xiao};

// This creates a default app-descriptor required by the esp-idf bootloader.
// For more information see: <https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-reference/system/app_image_format.html#application-description>
esp_bootloader_esp_idf::esp_app_desc!();

/// The button, shared with the GPIO interrupt handler.
static BUTTON: Mutex<RefCell<Option<Input<'static>>>> = Mutex::new(RefCell::new(None));
/// Set by the interrupt handler when the button is pressed.
static PRESSED: Mutex<Cell<bool>> = Mutex::new(Cell::new(false));

#[allow(
    clippy::large_stack_frames,
    reason = "it's not unusual to allocate larger buffers etc. in main"
)]
#[main]
fn main() -> ! {
    let config = esp_hal::Config::default().with_cpu_clock(CpuClock::max());
    let peripherals = esp_hal::init(config);

    println!("Hello from Rust on {}!", pins::CHIP);

    // LED on D10, off at start.
    let mut led = Output::new(xiao!(peripherals, D10), Level::Low, OutputConfig::default());

    // Button on D1 to GND: pulled up, so a press is a falling edge.
    let mut io = Io::new(peripherals.IO_MUX);
    io.set_interrupt_handler(on_button);
    let mut button = Input::new(
        xiao!(peripherals, D1),
        InputConfig::default().with_pull(Pull::Up),
    );
    critical_section::with(|cs| {
        button.listen(Event::FallingEdge);
        BUTTON.borrow_ref_mut(cs).replace(button);
    });

    println!("LED on GPIO{}, button on GPIO{}", pins::D[10], pins::D[1]);

    let delay = Delay::new();
    let mut fast = false;
    loop {
        led.toggle();
        println!("LED {}", if led.is_set_high() { "ON" } else { "OFF" });

        if critical_section::with(|cs| PRESSED.borrow(cs).replace(false)) {
            fast = !fast;
            println!("Button pressed: {} blink", if fast { "fast" } else { "slow" });
        }

        // 2 Hz blink = toggle every 250 ms; fast mode toggles every 50 ms.
        delay.delay_millis(if fast { 50 } else { 250 });
    }
}

/// Runs on every GPIO interrupt: note a button press and acknowledge it.
#[handler]
fn on_button() {
    critical_section::with(|cs| {
        if let Some(button) = BUTTON.borrow_ref_mut(cs).as_mut()
            && button.is_interrupt_set()
        {
            button.clear_interrupt();
            PRESSED.borrow(cs).set(true);
        }
    });
}
