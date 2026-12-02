#![no_std]
#![no_main]

use esp_backtrace as _;
use esp_hal::{
    analog::adc::{Adc, AdcConfig, Attenuation},
    delay::Delay,
    gpio::DriveMode,
    ledc::{channel::{self, ChannelIFace}, timer::{self, TimerIFace}, Ledc, LowSpeed, LSGlobalClkSource},
    main,
    time::Rate,
};
use esp_println::println;

esp_bootloader_esp_idf::esp_app_desc!();

#[main]
fn main() -> ! {
    let p = esp_hal::init(esp_hal::Config::default());
    let mut adc_config = AdcConfig::new();
    let mut battery = adc_config.enable_pin(p.GPIO0, Attenuation::_11dB);
    let mut adc = Adc::new(p.ADC1, adc_config);

    let mut ledc = Ledc::new(p.LEDC);
    ledc.set_global_slow_clock(LSGlobalClkSource::APBClk);
    let mut timer = ledc.timer::<LowSpeed>(timer::Number::Timer0);
    timer.configure(timer::config::Config {
        duty: timer::config::Duty::Duty14Bit,
        clock_source: timer::LSClockSource::APBClk,
        frequency: Rate::from_hz(50),
    }).unwrap();
    let mut servo = ledc.channel(channel::Number::Channel0, p.GPIO21);
    servo.configure(channel::config::Config {
        timer: &timer,
        duty_pct: 5,
        drive_mode: DriveMode::PushPull,
    }).unwrap();

    let delay = Delay::new();
    let mut open = false;
    println!("MATRIX READY");
    loop {
        let sample = match adc.read_oneshot(&mut battery) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let next_open = sample >= 1000;
        if next_open != open {
            servo.set_duty(if next_open { 10 } else { 5 }).unwrap();
            println!("VALVE {} ADC {}", if next_open { "OPEN" } else { "CLOSED" }, sample);
            open = next_open;
        }
        delay.delay_millis(25);
    }
}
