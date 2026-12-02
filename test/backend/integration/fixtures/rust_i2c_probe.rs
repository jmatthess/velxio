//! Exercise esp-hal's I2C command/FIFO path against worker-hosted devices.
#![no_std]
#![no_main]

use esp_backtrace as _;
use esp_hal::{
    delay::Delay,
    i2c::master::{Config, Error, I2c},
    main,
    time::Rate,
};
use esp_println::println;

esp_bootloader_esp_idf::esp_app_desc!();

#[main]
fn main() -> ! {
    let peripherals = esp_hal::init(esp_hal::Config::default());
    let mut bus = I2c::new(peripherals.I2C0, Config::default())
        .unwrap()
        .with_sda(peripherals.GPIO0)
        .with_scl(peripherals.GPIO2);
    println!("RUST I2C READY");

    for (index, khz) in [100, 400, 1000].into_iter().enumerate() {
        bus.apply_config(&Config::default().with_frequency(Rate::from_khz(khz)))
            .unwrap();
        let mut pixels = [0u8; 96];
        for (i, byte) in pixels.iter_mut().enumerate() {
            *byte = if i == 0 { 0x40 } else { (i + index) as u8 };
        }
        let result = bus.write(0x3cu8, &pixels);
        println!("RUST I2C OLED {} {:?}", khz, result);
        result.unwrap();

        // Exercise a NACK after a successful write, then verify recovery
        // without recreating the controller or changing its configuration.
        let missing = bus.write(0x3du8, &[0]);
        assert!(
            matches!(missing, Err(Error::AcknowledgeCheckFailed(_))),
            "missing device at {} kHz: {:?}",
            khz,
            missing
        );
        bus.write(0x76u8, &[0xf4, 0x27]).unwrap();
        let mut control = [0u8; 1];
        bus.write_read(0x76u8, &[0xf4], &mut control).unwrap();
        assert_eq!(control, [0x27]);

        let mut burst = [0u8; 64];
        let result = bus.write_read(0x76u8, &[0x88], &mut burst);
        println!("RUST I2C READ {} {:?}", khz, result);
        result.unwrap();
        // The worker's BMP280 fixture starts with these little-endian
        // temperature calibration coefficients.
        assert_eq!(&burst[..6], &[0x70, 0x6b, 0x43, 0x67, 0x18, 0xfc]);
        let mut chunks = [0u8; 64];
        for (i, chunk) in chunks.chunks_mut(16).enumerate() {
            bus.write_read(0x76u8, &[0x88 + 16 * i as u8], chunk)
                .unwrap();
        }
        assert_eq!(burst, chunks);

        // Start at 0xb8 so both known registers land on opposite sides
        // of the 32-byte RX FIFO boundary in one repeated-start read.
        bus.write_read(0x76u8, &[0xb8], &mut burst).unwrap();
        assert_eq!(burst[0xd0 - 0xb8], 0x58); // chip ID
        assert_eq!(burst[0xf4 - 0xb8], 0x27); // control value written above
        println!("RUST I2C {} PASS", khz);
    }

    println!("RUST I2C PASS");
    let delay = Delay::new();
    loop {
        delay.delay_millis(1000);
    }
}
