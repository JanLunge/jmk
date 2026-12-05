//! Tap to click, for a trackpad that says when a finger touches and lifts
//! but does not tap by itself (a Cirque in absolute mode).
//!
//! A touch that lifts sooner than [`TAP_MS`] without moving more than
//! [`TAP_TRAVEL`] is a tap: the first button is held for [`CLICK_MS`]. QMK
//! taps on time alone; the travel limit keeps a quick flick from clicking.
//!
//! While a touch could still be a tap, its movement is held back, so a tap
//! does not nudge the pointer. Once the finger has moved or stayed too long
//! for a tap, what was held back comes out at once, and the rest as it comes.
//! Like [`crate::glide`], it knows nothing of chips: it is told what the
//! finger did and asked whether the button is held.

use jmk_core::Millis;

/// A touch this long is no tap: a tap is shorter. 0 would mean no taps.
pub const TAP_MS: Millis = 200;
/// Counts a finger may move during a tap.
pub const TAP_TRAVEL: i32 = 10;
/// How long a tap holds the button, so the computer sees a press and a
/// release in reports of their own.
pub const CLICK_MS: Millis = 20;

/// Taps of one trackpad.
#[derive(Default)]
pub struct Tap {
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
    pub fn new() -> Self {
        Self::default()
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
        if now - since >= TAP_MS || travel > TAP_TRAVEL {
            self.moving = true;
            return core::mem::take(&mut self.held);
        }
        (0, 0)
    }

    /// The finger lifted. A short touch that stayed put clicks, and what it
    /// moved is dropped.
    pub fn lifted(&mut self, now: Millis) {
        if let Some((since, travel)) = self.touch.take() {
            if !self.moving && now - since < TAP_MS && travel <= TAP_TRAVEL {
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
        let mut tap = Tap::new();
        let lift = touch(&mut tap, 1000, 80, 0);
        assert_eq!(tap.buttons(lift), 1);
        assert_eq!(tap.buttons(lift + CLICK_MS - 1), 1);
        assert_eq!(tap.buttons(lift + CLICK_MS), 0);
        assert_eq!(tap.buttons(lift + 100), 0);
    }

    #[test]
    fn a_long_touch_does_not_click() {
        let mut tap = Tap::new();
        let lift = touch(&mut tap, 1000, TAP_MS + 1, 0);
        assert_eq!(tap.buttons(lift), 0);
        // Exactly TAP_MS is no tap: a tap is shorter (so a limit of 0 means none).
        let lift = touch(&mut tap, 2000, TAP_MS, 0);
        assert_eq!(tap.buttons(lift), 0);
    }

    #[test]
    fn a_quick_flick_does_not_click() {
        let mut tap = Tap::new();
        let lift = touch(&mut tap, 1000, 80, 20);
        assert_eq!(tap.buttons(lift), 0);
    }

    #[test]
    fn a_little_wobble_still_clicks() {
        let mut tap = Tap::new();
        let lift = touch(&mut tap, 1000, 50, 2);
        assert_eq!(tap.buttons(lift), 1);
    }

    #[test]
    fn a_lift_without_a_touch_does_nothing() {
        let mut tap = Tap::new();
        tap.lifted(1000);
        assert_eq!(tap.buttons(1000), 0);
    }

    #[test]
    fn a_tap_does_not_move_the_pointer() {
        let mut tap = Tap::new();
        let (lift, passed) = touch_moving(&mut tap, 1000, 50, 2);
        assert_eq!(tap.buttons(lift), 1);
        assert_eq!(passed, 0);
    }

    #[test]
    fn a_move_loses_nothing_it_held_back() {
        let mut tap = Tap::new();
        // Twelve steps of 4: held back until past the travel limit, then all of it.
        let (_, passed) = touch_moving(&mut tap, 1000, 120, 4);
        assert_eq!(passed, 48);
        // Slow but long: held back until the tap time is up, then all of it.
        let (_, passed) = touch_moving(&mut tap, 2000, TAP_MS + 100, 1);
        assert_eq!(passed, 30);
    }

    #[test]
    fn movement_goes_straight_through_once_it_is_no_tap() {
        let mut tap = Tap::new();
        tap.touching(0, 0, 1000);
        assert_eq!(tap.touching(6, 0, 1010), (0, 0));
        assert_eq!(tap.touching(6, 0, 1020), (12, 0));
        assert_eq!(tap.touching(1, -1, 1030), (1, -1));
    }

    #[test]
    fn each_touch_is_timed_from_its_own_start() {
        let mut tap = Tap::new();
        touch(&mut tap, 1000, TAP_MS + 50, 0);
        let lift = touch(&mut tap, 2000, 60, 0);
        assert_eq!(tap.buttons(lift), 1);
    }
}
