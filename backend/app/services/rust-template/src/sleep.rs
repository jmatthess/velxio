//! INTERIM: real-time waiting that works the same in Velxio's simulator and on
//! a board. Goes away once Velxio's QEMU reports interrupt sources.
//!
//! `Sleeper::sleep` arms a SYSTIMER alarm and halts the CPU (`wfi`) until it
//! fires, the way FreeRTOS `delay()` does in Arduino sketches.
//!
//! Why not `esp_hal::delay::Delay` or interrupt handlers? In Velxio's
//! ESP32-C3 simulator:
//! - busy-wait delays run about 13x slower than real time, and
//! - esp-hal interrupt handlers (GPIO `listen`, timer handlers, and
//!   embassy/esp-rtos, which depend on them) never run, and the chip hangs.
//!   The simulated interrupt controller does not report which peripheral
//!   fired, and esp-hal needs that to dispatch.
//!
//! So interrupts stay masked globally. The alarm still wakes `wfi`, because a
//! RISC-V core leaves `wfi` on any pending, enabled interrupt even while
//! interrupts are masked. No handler ever runs.

use esp_hal::{
    interrupt::{self, Priority},
    peripherals::{Interrupt, SYSTIMER},
    time::Duration,
    timer::{
        Timer,
        systimer::{Alarm, SystemTimer},
    },
};

pub struct Sleeper {
    alarm: Alarm<'static>,
}

impl Sleeper {
    pub fn new(systimer: SYSTIMER<'static>) -> Self {
        let alarm = SystemTimer::new(systimer).alarm0;
        // Mask interrupts globally (clear mstatus.MIE): see the module docs.
        unsafe { core::arch::asm!("csrci mstatus, 8") };
        // Route the alarm to a CPU interrupt line so it can end a `wfi`.
        interrupt::enable(Interrupt::SYSTIMER_TARGET0, Priority::Priority1);
        alarm.enable_interrupt(true);
        Self { alarm }
    }

    /// Sleeps for `duration`, with the CPU halted until the alarm fires.
    pub fn sleep(&mut self, duration: Duration) {
        self.alarm.load_value(duration).unwrap();
        self.alarm.start();
        while !self.alarm.is_interrupt_set() {
            unsafe { core::arch::asm!("wfi") };
        }
        self.alarm.clear_interrupt();
    }
}
