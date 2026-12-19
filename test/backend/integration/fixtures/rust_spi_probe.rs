//! Real esp-hal SPI FIFO boundaries, modes and bit orders through a pad jumper.
#![no_std]
#![no_main]

use esp_backtrace as _;
use esp_hal::{
    delay::Delay,
    main,
    spi::{master::{Config, Spi}, BitOrder, Mode},
    time::Rate,
};
use esp_println::println;

esp_bootloader_esp_idf::esp_app_desc!();

const DMA_CHANNEL: usize = 0;

#[main]
fn main() -> ! {
    let p = esp_hal::init(esp_hal::Config::default());
    let mut spi = Spi::new(p.SPI2, Config::default()).unwrap()
        .with_sck(p.GPIO2).with_mosi(p.GPIO0).with_miso(p.GPIO1);
    println!("RUST SPI READY");
    let mut sample = [0x96];
    spi.transfer(&mut sample).unwrap();
    println!("RUST SPI FIRST RX {:02X}", sample[0]);
    if sample == [0xFF] {
        // The host also runs this firmware with MISO disconnected.
        let delay = Delay::new();
        loop {
            delay.delay_millis(1000);
        }
    }
    assert_eq!(sample, [0x96]);
    for mhz in [1, 8] {
        for (mode_index, mode) in [Mode::_0, Mode::_1, Mode::_2, Mode::_3].into_iter().enumerate() {
            for (order_index, order) in [BitOrder::MsbFirst, BitOrder::LsbFirst].into_iter().enumerate() {
                spi.apply_config(&Config::default().with_frequency(Rate::from_mhz(mhz))
                    .with_mode(mode).with_read_bit_order(order).with_write_bit_order(order)).unwrap();
                for len in [0, 1, 3, 63, 64, 65, 96, 257] {
                    let mut data = [0u8; 257];
                    for (i, byte) in data[..len].iter_mut().enumerate() {
                        *byte = (i as u8).wrapping_mul(37).wrapping_add(0x96);
                    }
                    spi.transfer(&mut data[..len]).unwrap();
                    for (i, byte) in data[..len].iter().enumerate() {
                        assert_eq!(*byte, (i as u8).wrapping_mul(37).wrapping_add(0x96));
                    }
                }
                println!("RUST SPI mhz={} mode={} order={} PASS", mhz, mode_index, order_index);
            }
        }
    }
    let mut dma = spi.with_dma(p.DMA_CH0);
    // RX/TX interrupt banks are separate on C6, including unused channels.
    // Save and restore masks so the check does not alter driver configuration.
    #[cfg(feature = "esp32c6")]
    unsafe {
        for channel in 0..3 {
            let rx = (0x60080008 + channel * 0x10) as *mut u32;
            let tx = (0x60080038 + channel * 0x10) as *mut u32;
            let old_rx = core::ptr::read_volatile(rx);
            let old_tx = core::ptr::read_volatile(tx);
            core::ptr::write_volatile(rx, 0x1b);
            core::ptr::write_volatile(tx, 0x0d);
            assert_eq!(core::ptr::read_volatile(rx), 0x1b);
            assert_eq!(core::ptr::read_volatile(tx), 0x0d);
            core::ptr::write_volatile(rx, old_rx);
            core::ptr::write_volatile(tx, old_tx);
        }
    }
    #[cfg(feature = "esp32c6")]
    println!("RUST SPI DMA BANKS PASS");
    // C3 combines RX/TX interrupt fields, with one 16-byte bank per channel.
    #[cfg(feature = "esp32c3")]
    unsafe {
        for channel in 0..3 {
            let ena = (0x6003f008 + channel * 0x10) as *mut u32;
            let old = core::ptr::read_volatile(ena);
            for bit in 0..9 {
                core::ptr::write_volatile(ena, 1 << bit);
                assert_eq!(core::ptr::read_volatile(ena), 1 << bit);
            }
            core::ptr::write_volatile(ena, old);
        }
    }
    #[cfg(feature = "esp32c3")]
    println!("RUST SPI DMA BANKS PASS");
    for (mode_index, mode) in [Mode::_0, Mode::_1, Mode::_2, Mode::_3].into_iter().enumerate() {
        dma.apply_config(&Config::default().with_frequency(Rate::from_mhz(8)).with_mode(mode)).unwrap();
        for len in [1, 63, 64, 65, 96, 4092, 4093, 4097] {
            let mut data = [0u8; 4097];
            for (i, byte) in data[..len].iter_mut().enumerate() {
                *byte = (i as u8).wrapping_mul(37).wrapping_add(0x69);
            }
            dma.transfer_in_place(&mut data[..len]).unwrap();
            for (i, byte) in data[..len].iter().enumerate() {
                assert_eq!(*byte, (i as u8).wrapping_mul(37).wrapping_add(0x69));
            }
            println!("RUST SPI DMA mode={} len={} PASS", mode_index, len);
        }
    }
    // Both directions share one C3 source. Clearing either must preserve
    // the other's pending level, rather than letting the last callback win.
    #[cfg(feature = "esp32c3")]
    unsafe {
        let raw = (0x6003f000 + DMA_CHANNEL * 0x10) as *const u32;
        let ena = (0x6003f008 + DMA_CHANNEL * 0x10) as *mut u32;
        let source = esp_hal::peripherals::Interrupt::DMA_CH0 as usize + DMA_CHANNEL;
        let status = (0x600c20f8 + (source / 32) * 4) as *const u32;
        let mask = 1 << (source % 32);
        let old = core::ptr::read_volatile(ena);
        assert_eq!(core::ptr::read_volatile(raw) & 0x12, 0x12);
        core::ptr::write_volatile(ena, 0x12);
        assert_ne!(core::ptr::read_volatile(status) & mask, 0);
        core::ptr::write_volatile(ena, 0x02);
        assert_ne!(core::ptr::read_volatile(status) & mask, 0);
        core::ptr::write_volatile(ena, 0);
        assert_eq!(core::ptr::read_volatile(status) & mask, 0);
        core::ptr::write_volatile(ena, 0x12);
        core::ptr::write_volatile(ena, 0x10);
        assert_ne!(core::ptr::read_volatile(status) & mask, 0);
        core::ptr::write_volatile(ena, old);
    }
    #[cfg(feature = "esp32c3")]
    println!("RUST SPI DMA IRQ PASS");
    println!("RUST SPI PASS");
    let delay = Delay::new();
    loop { delay.delay_millis(1000); }
}
