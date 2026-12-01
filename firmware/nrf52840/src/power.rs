//! Switching the chip off when the keyboard is not used.
//!
//! In System OFF the nRF52840 draws a few microamps and keeps only its GPIO
//! settings. The matrix is left so that a key press changes the level of a
//! watched pin, which starts the chip again from reset: the firmware comes
//! up as after power-on, and bonded hosts and the other half reconnect by
//! themselves. The press that wakes the keyboard is not typed.

use embassy_nrf::pac;
use embassy_nrf::pac::gpio::vals::{
    Dir,
    Drive,
    Input,
    Pull,
    Sense,
};
use jmk_core::Millis;
use jmk_device::WakePlan;
use jmk_proto::Pin;

/// The configured time without a key (15 minutes unless changed, as in
/// ZMK) and no USB power switch the chip off. `--features sleep-soon` makes
/// it 20 s and lets it happen on USB power too, for trying it out on a desk.
#[cfg(not(feature = "sleep-soon"))]
pub const SLEEP_AFTER_MS: Option<Millis> = None;
#[cfg(feature = "sleep-soon")]
pub const SLEEP_AFTER_MS: Option<Millis> = Some(20 * 1000);

/// Whether switching off is allowed now: not while USB supplies power, as
/// a keyboard on a cable has no battery to save and should stay reachable.
pub fn may_sleep() -> bool {
    cfg!(feature = "sleep-soon") || !pac::POWER.usbregstatus().read().vbusdetect()
}

/// Set the pins as `plan` says and switch off. Does not return: a watched
/// pin changing level resets the chip.
pub fn sleep(plan: &WakePlan) -> ! {
    let gpio = |pin: Pin| (if pin < 32 { pac::P0 } else { pac::P1 }, (pin % 32) as usize);
    let configure = |pin: Pin, dir: Dir, pull: Pull, sense: Sense| {
        let (port, n) = gpio(pin);
        port.pin_cnf(n).write(|w| {
            w.set_dir(dir);
            w.set_input(if dir == Dir::Output { Input::Disconnect } else { Input::Connect });
            w.set_pull(pull);
            w.set_drive(Drive::S0s1);
            w.set_sense(sense);
        });
    };
    cortex_m::interrupt::disable();
    for pin in &plan.drive_low {
        let (port, n) = gpio(*pin);
        port.outclr().write(|w| w.set_pin(n, true));
        configure(*pin, Dir::Output, Pull::Disabled, Sense::Disabled);
    }
    for pin in &plan.wake_low {
        configure(*pin, Dir::Input, Pull::Pullup, Sense::Low);
    }
    for pin in &plan.wake_high {
        configure(*pin, Dir::Input, Pull::Pulldown, Sense::High);
    }
    // Let the pulls bring the lines to rest; a line that still showed a
    // press would wake the chip at once, which only costs a restart.
    cortex_m::asm::delay(64 * 100);
    pac::POWER.systemoff().write(|w| w.set_systemoff(true));
    // System OFF takes effect at once on hardware; under a debugger it is
    // emulated and this loop is where the chip waits.
    loop {
        cortex_m::asm::wfe();
    }
}
