//! Button, mode and light logic shared by every build: the blocking firmware
//! (simulator and `cargo c6-test`) and the Bluetooth firmware (`cargo c6`).
//!
//! [`Controller::step`] is one 5 ms poll: it takes the raw switch levels and
//! the Bluetooth connection state, prints the serial lines and returns what
//! the lights should show plus anything the caller has to act on (an event
//! press, power-off). It never touches a pin, so both mains can drive it.

use esp_hal::{
    delay::Delay,
    gpio::{Input, Level, Output},
};
use esp_println::println;

/// How often the switches are sampled.
pub const POLL_MS: u32 = 5;
/// How long a switch must read the same level before we believe it.
const DEBOUNCE_MS: u32 = 20;
/// Hold time for both power transitions.
const HOLD_MS: u32 = 3000;
/// How long power and blue must be held together to start pairing.
const COMBO_HOLD_MS: u32 = 2000;
/// How long a button's own light goes dark on a press.
const BLINK_MS: u32 = 100;
/// Shortest time the current mode LED goes dark on an event press (it stays dark while white is held).
const EVENT_FLASH_MS: u32 = 200;
/// Pairing gives up after this long.
const PAIRING_MS: u32 = 30_000;
/// Blue light blink half-period while pairing (fast).
const PAIRING_BLINK_MS: u32 = 150;
/// Blue light while merely disconnected: on for DISCONNECTED_ON_MS out of
/// every DISCONNECTED_PERIOD_MS, a slow pulse that can't be mistaken for pairing.
const DISCONNECTED_ON_MS: u32 = 1000;
const DISCONNECTED_PERIOD_MS: u32 = 3000;
/// How long each light stays on in the start-up lamp test.
const LAMP_TEST_MS: u32 = 400;

/// The mode, kept in RTC memory through deep sleep (0 = never set: cold boot).
#[cfg(feature = "deep-sleep")]
#[esp_hal::ram(unstable(rtc_fast, persistent))]
static mut SAVED_MODE: u8 = 0;

/// What a debounced button did during one poll.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Edge {
    None,
    Pressed,
    /// Held for `HOLD_MS`; fires once while the button is still down.
    LongHold,
    /// Let go. `long` is true when this press already fired `LongHold` (or was
    /// already down at start-up), so it is not a short press.
    Released { long: bool },
}

/// A debounced switch to GND with press-and-hold detection. It is fed the raw
/// level (`true` = pressed, the pin reads LOW) once per poll.
struct Button {
    pressed: bool,
    stable_ms: u32,
    held_ms: u32,
    long_fired: bool,
    /// This press was part of a two-button combo: its own hold and release
    /// mean nothing. Cleared by the next press.
    consumed: bool,
}

impl Button {
    /// A button that may already be down at start-up (the press that woke the
    /// chip): that press is taken as already seen, so neither its hold nor its
    /// release counts as a new press.
    fn new(down: bool) -> Self {
        Self { pressed: down, stable_ms: 0, held_ms: 0, long_fired: down, consumed: false }
    }

    fn poll(&mut self, raw: bool) -> Edge {
        if self.pressed {
            self.held_ms = self.held_ms.saturating_add(POLL_MS);
        }
        if raw != self.pressed {
            self.stable_ms += POLL_MS;
            if self.stable_ms >= DEBOUNCE_MS {
                self.pressed = raw;
                self.stable_ms = 0;
                if raw {
                    self.held_ms = 0;
                    self.long_fired = false;
                    self.consumed = false;
                    return Edge::Pressed;
                }
                return Edge::Released { long: self.long_fired };
            }
        } else {
            self.stable_ms = 0;
        }
        if self.pressed && !self.long_fired && self.held_ms >= HOLD_MS {
            self.long_fired = true;
            return Edge::LongHold;
        }
        Edge::None
    }
}

/// Test output: every debounced edge of every button, so each switch can be
/// checked on its own whatever the logic does with it.
fn log_edge(name: &str, edge: Edge) {
    match edge {
        Edge::None => {}
        Edge::Pressed => println!("BUTTON {} down", name),
        Edge::LongHold => println!("BUTTON {} held 3s", name),
        Edge::Released { .. } => println!("BUTTON {} up", name),
    }
}

/// Raw switch levels for one poll; `true` = pressed.
#[derive(Clone, Copy)]
pub struct Inputs {
    pub power: bool,
    pub blue: bool,
    pub white: bool,
}

/// What every light should show.
#[derive(Clone, Copy, Default)]
pub struct Lights {
    pub power: bool,
    pub blue: bool,
    pub white: bool,
    pub mode1: bool,
    pub mode2: bool,
}

/// What an event (white) press stands for in the current mode.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// Mode 1: left mouse click.
    MouseClick,
    /// Mode 2: key F13.
    KeyF13,
}

/// The result of one poll.
pub struct Step {
    pub lights: Lights,
    /// The event button was pressed this poll.
    pub action: Option<Action>,
    /// Power was held for 3 s (`deep-sleep` builds only): the caller turns the
    /// lights out (already all off in `lights`), waits for the power button to
    /// be let go ([`Controller::power_released`]) and calls [`deep_sleep`].
    pub power_off: bool,
}

/// Button, mode, pairing and light state.
pub struct Controller {
    power_btn: Button,
    blue_btn: Button,
    white_btn: Button,
    powered: bool,
    mode: u8,
    events: u32,
    white_blink_ms: u32, // white light dark time left
    flash_ms: u32,       // current mode LED dark, time left
    pairing_ms: u32,     // pairing time left, 0 = not pairing
    combo_ms: u32,       // how long power + blue have both been down
    combo_fired: bool,
    tick_ms: u32, // free-running, for blink phases
    was_connected: bool,
}

impl Controller {
    /// Starts in `mode` with the buttons as they read now (a button already
    /// down, e.g. the press that woke the chip, is not a new press). Prints
    /// `POWER on` and `MODE <n>`.
    pub fn new(now: Inputs, mode: u8) -> Self {
        println!("POWER on");
        println!("MODE {}", mode);
        Self {
            power_btn: Button::new(now.power),
            blue_btn: Button::new(now.blue),
            white_btn: Button::new(now.white),
            powered: true,
            mode,
            events: 0,
            white_blink_ms: 0,
            flash_ms: 0,
            pairing_ms: 0,
            combo_ms: 0,
            combo_fired: false,
            tick_ms: 0,
            was_connected: false,
        }
    }

    /// The current mode, 1 (mouse click) or 2 (key F13).
    pub fn mode(&self) -> u8 {
        self.mode
    }

    /// True while pairing (power + blue held 2 s, until a connection, a blue
    /// press or the 30 s timeout).
    pub fn pairing(&self) -> bool {
        self.pairing_ms > 0
    }

    /// One poll. `connected` is true while a Bluetooth host is connected (always
    /// false without Bluetooth). `pairing_advertising` is true while the radio
    /// is advertising for pairing. A new connection ends the pairing request.
    pub fn step(&mut self, raw: Inputs, connected: bool, pairing_advertising: bool) -> Step {
        let power_edge = self.power_btn.poll(raw.power);
        let blue_edge = self.blue_btn.poll(raw.blue);
        let white_edge = self.white_btn.poll(raw.white);
        log_edge("power", power_edge);
        if self.powered {
            log_edge("blue", blue_edge);
            log_edge("white", white_edge);
        }
        let mut action = None;

        // Power + blue down together: a combo. Neither press counts on its own
        // any more, and 2 s of it starts pairing.
        if self.power_btn.pressed && self.blue_btn.pressed {
            self.power_btn.consumed = true;
            self.blue_btn.consumed = true;
            self.combo_ms = self.combo_ms.saturating_add(POLL_MS);
            if self.powered && !self.combo_fired && self.combo_ms >= COMBO_HOLD_MS {
                self.combo_fired = true;
                self.pairing_ms = PAIRING_MS;
                println!("PAIRING start");
            }
        } else {
            self.combo_ms = 0;
            self.combo_fired = false;
        }

        // Power held alone for 3 s toggles power. With `deep-sleep` the caller puts the
        // chip to sleep; without it this is a soft off.
        let long_hold = power_edge == Edge::LongHold && !self.power_btn.consumed;
        let power_off = long_hold && self.powered && cfg!(feature = "deep-sleep");
        if long_hold && self.powered {
            println!("POWER off");
            self.pairing_ms = 0;
            if !power_off {
                self.powered = false;
            }
        } else if long_hold {
            self.powered = true;
            println!("POWER on");
            println!("MODE {}", self.mode);
        }

        if self.powered && !power_off {
            if blue_edge == (Edge::Released { long: false }) && !self.blue_btn.consumed {
                if self.pairing_ms > 0 {
                    self.pairing_ms = 0;
                    println!("PAIRING cancel");
                } else {
                    self.mode = if self.mode == 1 { 2 } else { 1 };
                    println!("MODE {}", self.mode);
                }
            }

            if white_edge == Edge::Pressed {
                self.events += 1;
                self.white_blink_ms = BLINK_MS;
                self.flash_ms = EVENT_FLASH_MS;
                println!("EVENT white {}", self.events);
                if self.mode == 1 {
                    println!("ACTION mouse-click");
                    action = Some(Action::MouseClick);
                } else {
                    println!("ACTION key F13");
                    action = Some(Action::KeyF13);
                }
            }

            if self.pairing_ms > 0 && connected && !self.was_connected {
                self.pairing_ms = 0;
                println!("PAIRING done");
            }
            if self.pairing_ms > 0 {
                self.pairing_ms = self.pairing_ms.saturating_sub(POLL_MS);
                if self.pairing_ms == 0 {
                    println!("PAIRING timeout");
                }
            }
            self.white_blink_ms = self.white_blink_ms.saturating_sub(POLL_MS);
            self.flash_ms = self.flash_ms.saturating_sub(POLL_MS);
        }
        self.was_connected = connected;
        self.tick_ms = self.tick_ms.wrapping_add(POLL_MS);

        if power_off {
            return Step { lights: Lights::default(), action, power_off };
        }

        // Lights.
        // Blue shows the connection: solid when connected, a fast blink while
        // pairing, and a slow pulse (1 s on, 2 s off) otherwise.
        let blue_on = if connected {
            true
        } else if self.pairing_ms > 0 && pairing_advertising {
            (self.tick_ms / PAIRING_BLINK_MS) % 2 == 0
        } else {
            self.tick_ms % DISCONNECTED_PERIOD_MS < DISCONNECTED_ON_MS
        };
        // With Bluetooth, the white (event) light is only on while a PC is
        // connected: a press does nothing on the PC otherwise. Builds without
        // Bluetooth never connect, so there it stays on.
        let white_ready = connected || !cfg!(feature = "hardware");
        // An event press blinks the current mode's LED off ("sent in this
        // mode"): while held, and for at least EVENT_FLASH_MS, so even a
        // quick tap is visible. The other mode LED stays off.
        let powered = self.powered;
        let event_flash = powered && (self.white_btn.pressed || self.flash_ms > 0);
        let lights = Lights {
            power: powered,
            blue: powered && blue_on,
            white: powered && white_ready && self.white_blink_ms == 0,
            mode1: powered && self.mode == 1 && !event_flash,
            mode2: powered && self.mode == 2 && !event_flash,
        };
        Step { lights, action, power_off }
    }

    /// After `power_off`: polls the power button alone (nothing printed) and
    /// returns true once it has been let go and stayed up. A pad already at its
    /// wake level would end the deep sleep at once.
    pub fn power_released(&mut self, raw_power: bool) -> bool {
        matches!(self.power_btn.poll(raw_power), Edge::Released { .. })
    }
}

/// The switches and lights (see the wiring table in `src/bin/main.rs`).
pub struct Board<'a> {
    pub power_btn: Input<'a>,
    pub blue_btn: Input<'a>,
    pub white_btn: Input<'a>,
    pub power_light: Output<'a>,
    pub blue_light: Output<'a>,
    pub white_light: Output<'a>,
    pub mode_led1: Output<'a>,
    pub mode_led2: Output<'a>,
}

impl Board<'_> {
    /// Every switch, pressed = pin LOW.
    pub fn inputs(&self) -> Inputs {
        Inputs {
            power: self.power_btn.is_low(),
            blue: self.blue_btn.is_low(),
            white: self.white_btn.is_low(),
        }
    }

    pub fn show(&mut self, lights: &Lights) {
        self.power_light.set_level(Level::from(lights.power));
        self.blue_light.set_level(Level::from(lights.blue));
        self.white_light.set_level(Level::from(lights.white));
        self.mode_led1.set_level(Level::from(lights.mode1));
        self.mode_led2.set_level(Level::from(lights.mode2));
    }

    /// Lamp test: each light alone for LAMP_TEST_MS, named on serial, so a
    /// miswired or reversed LED shows up before anything else happens.
    pub fn lamp_test(&mut self, delay: &Delay) {
        self.show(&Lights::default());
        let lamps: [(&str, &mut Output<'_>); 5] = [
            ("power light D3", &mut self.power_light),
            ("blue light D4", &mut self.blue_light),
            ("white light D5", &mut self.white_light),
            ("mode LED 1 D6", &mut self.mode_led1),
            ("mode LED 2 D7", &mut self.mode_led2),
        ];
        for (name, light) in lamps {
            println!("TEST {}", name);
            light.set_high();
            delay.delay_millis(LAMP_TEST_MS);
            light.set_low();
        }
        println!("TEST done: press each button; every press and release is printed");
    }
}

/// True when this start is a wake from deep sleep (always false without the
/// `deep-sleep` feature).
pub fn woke_from_deep_sleep() -> bool {
    #[cfg(feature = "deep-sleep")]
    {
        use esp_hal::rtc_cntl::SocResetReason;
        esp_hal::system::reset_reason() == Some(SocResetReason::CoreDeepSleep)
    }
    #[cfg(not(feature = "deep-sleep"))]
    {
        false
    }
}

/// The mode to start in: the one saved before deep sleep on a wake, else 1.
pub fn start_mode(woke: bool) -> u8 {
    #[cfg(feature = "deep-sleep")]
    {
        // SAFETY: single core, no interrupts touch it; read once at start.
        let saved = unsafe { SAVED_MODE };
        if woke && (saved == 1 || saved == 2) {
            return saved;
        }
    }
    let _ = woke;
    1
}

/// GPIO0 wakes the chip immediately. Keep the outputs dark and the radio
/// off until the same press qualifies as a long hold.
#[cfg(feature = "deep-sleep")]
pub fn confirm_wake(
    power_btn: &mut Input<'_>,
    low_power: &mut esp_hal::rtc_cntl::sleep::LowPower<'_>,
) {
    let delay = Delay::new();
    let mut button = Button::new(true);
    button.long_fired = false;
    loop {
        delay.delay_millis(POLL_MS);
        if matches!(button.poll(power_btn.is_low()), Edge::Released { .. }) {
            deep_sleep(power_btn, low_power, start_mode(true));
        }
        // A release bouncing at the threshold must settle before accepting it.
        if button.long_fired && button.stable_ms == 0 {
            return;
        }
    }
}

/// Saves `mode` in RTC memory and enters deep sleep, woken by the power button
/// (D0 = GPIO0, a low-power pad). Call it once the power button is up.
#[cfg(feature = "deep-sleep")]
pub fn deep_sleep(
    power_btn: &mut Input<'_>,
    low_power: &mut esp_hal::rtc_cntl::sleep::LowPower<'_>,
    mode: u8,
) -> ! {
    use esp_hal::{
        gpio::{Event, WakeupConfig},
        rtc_cntl::sleep::RtcSleepConfig,
    };
    // SAFETY: single core, no interrupts touch it.
    unsafe { SAVED_MODE = mode };
    power_btn.listen(Event::LowLevel);
    power_btn
        .apply_wakeup_config(&WakeupConfig::default().with_low_power_path(true))
        .expect("GPIO0 is a low-power pad");
    println!("POWER sleep: hold power for 3 s to wake");
    Delay::new().delay_millis(20); // let the line leave the port
    low_power.sleep_deep(RtcSleepConfig::deep())
}
