//! Tap to click, for a trackpad that says when a finger touches and lifts
//! but does not tap by itself (a Cirque in absolute mode).
//!
//! A touch that lifts sooner than its [`TapConfig::tap_ms`] without moving
//! more than [`TapConfig::tap_travel`] is a tap: the first button is held for [`CLICK_MS`]. QMK
//! taps on time alone; the travel limit keeps a quick flick from clicking.
//!
//! While a touch could still be a tap, its movement is held back, so a tap
//! does not nudge the pointer. Once the finger has moved or stayed too long
//! for a tap, what was held back comes out at once, and the rest as it comes.
//! Like [`crate::glide`], it knows nothing of chips: it is told what the
//! finger did and asked whether the button is held.

use jmk_core::Millis;
use jmk_proto::{
    Pointer,
    PointerSetting,
};

/// How long a tap holds the button, so the computer sees a press and a
/// release in reports of their own.
pub const CLICK_MS: Millis = 20;

/// What counts as a tap.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TapConfig {
    /// A touch this long is no tap: a tap is shorter. 0: no taps.
    pub tap_ms: Millis,
    /// Counts a finger may move during a tap.
    pub tap_travel: i32,
}

impl TapConfig {
    pub const DEFAULT: TapConfig = TapConfig { tap_ms: 200, tap_travel: 10 };

    /// A pointer's tap settings: those in its list, the defaults for the rest.
    pub fn of(pointer: &Pointer) -> Self {
        let mut config = Self::DEFAULT;
        for setting in &pointer.settings {
            match *setting {
                PointerSetting::TapMs(ms) => config.tap_ms = ms as Millis,
                PointerSetting::TapTravel(travel) => config.tap_travel = travel as i32,
                PointerSetting::GlideFriction(_)
                | PointerSetting::GlideSpeedThreshold(_)
                | PointerSetting::Rotation(_) => {}
            }
        }
        config
    }
}

impl Default for TapConfig {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// Taps of one trackpad.
#[derive(Default)]
pub struct Tap {
    config: TapConfig,
    /// While a finger is on the pad: since when, and how far it moved.
    touch: Option<(Millis, i32)>,
    /// Movement held back while the touch could still be a tap, and whether
    /// it no longer can.
    held: (i32, i32),
    moving: bool,
    /// Until when a tap holds the button.
    click_until: Option<Millis>,
}

impl Tap {
    pub fn new(config: TapConfig) -> Self {
        Self { config, ..Self::default() }
    }

    /// The finger is on the pad, moved this far since the last report (0, 0
    /// if not at all). The first report of a touch starts it. Returns the
    /// movement to pass on now: none while it could still be a tap.
    pub fn touching(&mut self, x: i32, y: i32, now: Millis) -> (i32, i32) {
        let (since, travel) = self.touch.unwrap_or((now, 0));
        let travel = travel.saturating_add(x.abs()).saturating_add(y.abs());
        self.touch = Some((since, travel));
        if self.moving {
            return (x, y);
        }
        self.held = (self.held.0.saturating_add(x), self.held.1.saturating_add(y));
        if now - since >= self.config.tap_ms || travel > self.config.tap_travel {
            self.moving = true;
            return core::mem::take(&mut self.held);
        }
        (0, 0)
    }

    /// The finger lifted. A short touch that stayed put clicks, and what it
    /// moved is dropped.
    pub fn lifted(&mut self, now: Millis) {
        if let Some((since, travel)) = self.touch.take() {
            if !self.moving && now - since < self.config.tap_ms && travel <= self.config.tap_travel {
                self.click_until = Some(now + CLICK_MS);
            }
        }
        self.held = (0, 0);
        self.moving = false;
    }

    /// The buttons a tap holds now, one bit each as in a mouse report.
    pub fn buttons(&mut self, now: Millis) -> u8 {
        match self.click_until {
            Some(until) if now < until => 1,
            _ => {
                self.click_until = None;
                0
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A touch from `at` for `ms`, moving `step` counts every 10 ms, then a
    /// lift. Returns when it lifted, and the movement passed on.
    fn touch_moving(tap: &mut Tap, at: Millis, ms: Millis, step: i32) -> (Millis, i32) {
        let mut now = at;
        let mut passed = tap.touching(0, 0, now).0;
        while now + 10 <= at + ms {
            now += 10;
            passed += tap.touching(step, 0, now).0;
        }
        tap.lifted(at + ms);
        (at + ms, passed)
    }

    fn touch(tap: &mut Tap, at: Millis, ms: Millis, step: i32) -> Millis {
        touch_moving(tap, at, ms, step).0
    }

    #[test]
    fn a_short_touch_clicks_once() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        let lift = touch(&mut tap, 1000, 80, 0);
        assert_eq!(tap.buttons(lift), 1);
        assert_eq!(tap.buttons(lift + CLICK_MS - 1), 1);
        assert_eq!(tap.buttons(lift + CLICK_MS), 0);
        assert_eq!(tap.buttons(lift + 100), 0);
    }

    #[test]
    fn a_long_touch_does_not_click() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        let lift = touch(&mut tap, 1000, TapConfig::DEFAULT.tap_ms + 1, 0);
        assert_eq!(tap.buttons(lift), 0);
        // Exactly TapConfig::DEFAULT.tap_ms is no tap: a tap is shorter (so a limit of 0 means none).
        let lift = touch(&mut tap, 2000, TapConfig::DEFAULT.tap_ms, 0);
        assert_eq!(tap.buttons(lift), 0);
    }

    #[test]
    fn a_quick_flick_does_not_click() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        let lift = touch(&mut tap, 1000, 80, 20);
        assert_eq!(tap.buttons(lift), 0);
    }

    #[test]
    fn a_little_wobble_still_clicks() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        let lift = touch(&mut tap, 1000, 50, 2);
        assert_eq!(tap.buttons(lift), 1);
    }

    #[test]
    fn a_lift_without_a_touch_does_nothing() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        tap.lifted(1000);
        assert_eq!(tap.buttons(1000), 0);
    }

    #[test]
    fn a_tap_does_not_move_the_pointer() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        let (lift, passed) = touch_moving(&mut tap, 1000, 50, 2);
        assert_eq!(tap.buttons(lift), 1);
        assert_eq!(passed, 0);
    }

    #[test]
    fn a_move_loses_nothing_it_held_back() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        // Twelve steps of 4: held back until past the travel limit, then all of it.
        let (_, passed) = touch_moving(&mut tap, 1000, 120, 4);
        assert_eq!(passed, 48);
        // Slow but long: held back until the tap time is up, then all of it.
        let (_, passed) = touch_moving(&mut tap, 2000, TapConfig::DEFAULT.tap_ms + 100, 1);
        assert_eq!(passed, 30);
    }

    #[test]
    fn movement_goes_straight_through_once_it_is_no_tap() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        tap.touching(0, 0, 1000);
        assert_eq!(tap.touching(6, 0, 1010), (0, 0));
        assert_eq!(tap.touching(6, 0, 1020), (12, 0));
        assert_eq!(tap.touching(1, -1, 1030), (1, -1));
    }

    #[test]
    fn its_limits_come_from_the_pointers_settings() {
        let bus = jmk_proto::Bus::I2c(jmk_proto::I2cPins { sda: 14, scl: 15 });
        let mut pointer = Pointer::new(jmk_proto::PointerWiring::new(jmk_proto::Chip::Cirque, bus));
        pointer.settings = [PointerSetting::TapMs(0), PointerSetting::GlideFriction(5)].into_iter().collect();
        let config = TapConfig::of(&pointer);
        assert_eq!(config, TapConfig { tap_ms: 0, ..TapConfig::DEFAULT });
        // No taps at all with 0.
        let mut tap = Tap::new(config);
        let lift = touch(&mut tap, 1000, 1, 0);
        assert_eq!(tap.buttons(lift), 0);
        // A longer limit takes longer touches.
        let mut tap = Tap::new(TapConfig { tap_ms: 500, ..TapConfig::DEFAULT });
        let lift = touch(&mut tap, 1000, 400, 0);
        assert_eq!(tap.buttons(lift), 1);
    }

    #[test]
    fn each_touch_is_timed_from_its_own_start() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        touch(&mut tap, 1000, TapConfig::DEFAULT.tap_ms + 50, 0);
        let lift = touch(&mut tap, 2000, 60, 0);
        assert_eq!(tap.buttons(lift), 1);
    }
}
