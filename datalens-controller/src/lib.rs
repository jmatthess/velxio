#![no_std]

// --- Velxio overlay (not from esp-generate) ---
pub mod controller;
pub mod pins;

// Bluetooth LE HID (real board only: `cargo c6`).
#[cfg(feature = "hardware")]
pub mod ble;
#[cfg(feature = "hardware")]
pub mod bond_store;
