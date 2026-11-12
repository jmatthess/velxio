#![no_std]

// --- Velxio overlay (not from esp-generate) ---
pub mod pins;
// INTERIM: real-time waits without interrupt handlers, until Velxio's QEMU
// reports interrupt sources (see PHASE0.md). Removed with the seed swap.
pub mod sleep;
