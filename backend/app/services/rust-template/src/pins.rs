//! Seeed XIAO pin names (D0..D10) mapped to GPIOs for each chip.
//!
//! Use `velxio_rust::xiao!(peripherals, D10)` to take the GPIO peripheral behind a XIAO
//! pin name, and `pins::D[10]` for its GPIO number.
//!
//! | Pin | XIAO ESP32-C3 | XIAO ESP32-C6 | XIAO ESP32-S3 |
//! |-----|---------------|---------------|---------------|
//! | D0  | GPIO2         | GPIO0         | GPIO1         |
//! | D1  | GPIO3         | GPIO1         | GPIO2         |
//! | D2  | GPIO4         | GPIO2         | GPIO3         |
//! | D3  | GPIO5         | GPIO21        | GPIO4         |
//! | D4  | GPIO6 (SDA)   | GPIO22 (SDA)  | GPIO5 (SDA)   |
//! | D5  | GPIO7 (SCL)   | GPIO23 (SCL)  | GPIO6 (SCL)   |
//! | D6  | GPIO21 (TX)   | GPIO16 (TX)   | GPIO43 (TX)   |
//! | D7  | GPIO20 (RX)   | GPIO17 (RX)   | GPIO44 (RX)   |
//! | D8  | GPIO8 (SCK)   | GPIO19 (SCK)  | GPIO7 (SCK)   |
//! | D9  | GPIO9 (MISO)  | GPIO20 (MISO) | GPIO8 (MISO)  |
//! | D10 | GPIO10 (MOSI) | GPIO18 (MOSI) | GPIO9 (MOSI)  |
//!
//! The XIAO ESP32-C3 has no user LED; the XIAO ESP32-C6 has one on GPIO15
//! and the XIAO ESP32-S3 on GPIO21 (both lit when LOW). On the C3, D6 is
//! UART0 TX, which carries `println!`; on the S3, D6/D7 are the UART0 pads.

#[cfg(any(
    all(feature = "esp32c3", feature = "esp32c6"),
    all(feature = "esp32c3", feature = "esp32s3"),
    all(feature = "esp32c6", feature = "esp32s3"),
))]
compile_error!("enable exactly one chip feature: `esp32c3`, `esp32c6` or `esp32s3`");
#[cfg(not(any(feature = "esp32c3", feature = "esp32c6", feature = "esp32s3")))]
compile_error!("enable one chip feature: `esp32c3` (default), `esp32c6` or `esp32s3`");

/// GPIO numbers of D0..D10, indexed by the D number.
#[cfg(feature = "esp32c3")]
pub const D: [u8; 11] = [2, 3, 4, 5, 6, 7, 21, 20, 8, 9, 10];
#[cfg(feature = "esp32c6")]
pub const D: [u8; 11] = [0, 1, 2, 21, 22, 23, 16, 17, 19, 20, 18];
#[cfg(feature = "esp32s3")]
pub const D: [u8; 11] = [1, 2, 3, 4, 5, 6, 43, 44, 7, 8, 9];

/// Name of the chip this build targets.
#[cfg(feature = "esp32c3")]
pub const CHIP: &str = "esp32c3";
#[cfg(feature = "esp32c6")]
pub const CHIP: &str = "esp32c6";
#[cfg(feature = "esp32s3")]
pub const CHIP: &str = "esp32s3";

/// `xiao!(peripherals, D10)` expands to the GPIO peripheral behind that pin.
#[cfg(feature = "esp32c3")]
#[macro_export]
macro_rules! xiao {
    ($p:ident, D0) => { $p.GPIO2 };
    ($p:ident, D1) => { $p.GPIO3 };
    ($p:ident, D2) => { $p.GPIO4 };
    ($p:ident, D3) => { $p.GPIO5 };
    ($p:ident, D4) => { $p.GPIO6 };
    ($p:ident, D5) => { $p.GPIO7 };
    ($p:ident, D6) => { $p.GPIO21 };
    ($p:ident, D7) => { $p.GPIO20 };
    ($p:ident, D8) => { $p.GPIO8 };
    ($p:ident, D9) => { $p.GPIO9 };
    ($p:ident, D10) => { $p.GPIO10 };
}

#[cfg(feature = "esp32c6")]
#[macro_export]
macro_rules! xiao {
    ($p:ident, D0) => { $p.GPIO0 };
    ($p:ident, D1) => { $p.GPIO1 };
    ($p:ident, D2) => { $p.GPIO2 };
    ($p:ident, D3) => { $p.GPIO21 };
    ($p:ident, D4) => { $p.GPIO22 };
    ($p:ident, D5) => { $p.GPIO23 };
    ($p:ident, D6) => { $p.GPIO16 };
    ($p:ident, D7) => { $p.GPIO17 };
    ($p:ident, D8) => { $p.GPIO19 };
    ($p:ident, D9) => { $p.GPIO20 };
    ($p:ident, D10) => { $p.GPIO18 };
}

#[cfg(feature = "esp32s3")]
#[macro_export]
macro_rules! xiao {
    ($p:ident, D0) => { $p.GPIO1 };
    ($p:ident, D1) => { $p.GPIO2 };
    ($p:ident, D2) => { $p.GPIO3 };
    ($p:ident, D3) => { $p.GPIO4 };
    ($p:ident, D4) => { $p.GPIO5 };
    ($p:ident, D5) => { $p.GPIO6 };
    ($p:ident, D6) => { $p.GPIO43 };
    ($p:ident, D7) => { $p.GPIO44 };
    ($p:ident, D8) => { $p.GPIO7 };
    ($p:ident, D9) => { $p.GPIO8 };
    ($p:ident, D10) => { $p.GPIO9 };
}
