//! Tap to click with one finger, for [`crate::gesture`].
//!
//! A touch that lifts sooner than its [`TapConfig::tap_ms`] without moving
//! more than [`TapConfig::tap_travel`] is a tap. QMK taps on time alone; the
//! travel limit keeps a quick flick from clicking.
//!
//! A tap presses the button as it lifts, and holds it for
//! [`TapConfig::drag_ms`] to see what comes next: nothing, and the button lets
//! go; another tap, and it lets go and clicks again; a touch that moves (or
//! stays), and the button stays held while the finger drags, until it lifts (to
//! select text, say). With a drag time of 0 nothing drags, and a tap only
//! clicks.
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

/// How long a click holds the button at least, and lets go of it before the
/// next one. Linux (libinput) takes a button that is up for less than 25 ms for
/// a switch that bounces, and makes one click of two.
pub(crate) const CLICK_MS: Millis = 40;

/// The mouse buttons of taps, as in a mouse report.
pub(crate) const LEFT_BUTTON: u8 = 0b001;
pub(crate) const RIGHT_BUTTON: u8 = 0b010;
pub(crate) const MIDDLE_BUTTON: u8 = 0b100;

/// What counts as a tap.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TapConfig {
    /// A touch this long is no tap: a tap is shorter. 0: no taps.
    pub tap_ms: Millis,
    /// Counts a finger may move during a tap.
    pub tap_travel: i32,
    /// How long after a tap a touch that moves drags; the tap holds the button
    /// this long. 0: no drags.
    pub drag_ms: Millis,
}

impl TapConfig {
    pub const DEFAULT: TapConfig = TapConfig { tap_ms: 200, tap_travel: 10, drag_ms: 200 };

    /// A pointer's tap settings: those in its list, the defaults for the rest.
    pub fn of(pointer: &Pointer) -> Self {
        let mut config = Self::DEFAULT;
        for setting in &pointer.settings {
            match *setting {
                PointerSetting::TapMs(ms) => config.tap_ms = ms as Millis,
                PointerSetting::TapTravel(travel) => config.tap_travel = travel as i32,
                PointerSetting::TapDragMs(ms) => config.drag_ms = ms as Millis,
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

/// Where a trackpad's taps stand.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum State {
    #[default]
    Idle,
    /// A finger is on the pad: since when, how far it moved, and whether it
    /// came down soon after a tap (a second tap, or the start of a drag).
    Touch { since: Millis, travel: i32, after_tap: bool },
    /// A tap lifted then. The button is held for the drag time: a touch until
    /// then is another tap or a drag.
    Tapped { at: Millis },
    /// Tap, then touch and move: the button stays held until the finger lifts.
    Dragging,
}

/// Taps of one trackpad.
#[derive(Default)]
pub(crate) struct Tap {
    config: TapConfig,
    state: State,
    /// Movement held back while the touch could still be a tap, and whether
    /// it no longer can.
    held: (i32, i32),
    moving: bool,
    /// The button last pressed, and from when.
    button: u8,
    pressed_at: Millis,
}

impl Tap {
    pub fn new(config: TapConfig) -> Self {
        Self { config, ..Self::default() }
    }

    /// The finger is on the pad, moved this far since the last report (0, 0
    /// if not at all). The first report of a touch starts it. Returns the
    /// movement to pass on now: none while it could still be a tap.
    pub fn touching(&mut self, x: i32, y: i32, now: Millis) -> (i32, i32) {
        self.settle(now);
        let (since, travel, after_tap) = match self.state {
            State::Dragging => return (x, y),
            State::Touch { since, travel, after_tap } => (since, travel, after_tap),
            // Within the drag time of a tap: `settle` has dealt with an older one.
            State::Tapped { .. } => (now, 0, true),
            State::Idle => (now, 0, false),
        };
        let travel = travel.saturating_add(x.abs()).saturating_add(y.abs());
        self.state = State::Touch { since, travel, after_tap };
        if self.moving {
            return (x, y);
        }
        self.held = (self.held.0.saturating_add(x), self.held.1.saturating_add(y));
        if now - since >= self.config.tap_ms || travel > self.config.tap_travel {
            // No tap. Soon after one, it is a drag: the button holds.
            self.moving = true;
            if after_tap {
                self.state = State::Dragging;
            }
            return core::mem::take(&mut self.held);
        }
        (0, 0)
    }

    /// The finger lifted. A short touch that stayed put is a tap, and what it
    /// moved is dropped; a drag lets go of the button.
    pub fn lifted(&mut self, now: Millis) {
        // A tap, and whether it came soon after another; None if no tap.
        let tap = match self.state {
            State::Touch { since, travel, after_tap }
                if !self.moving && now - since < self.config.tap_ms && travel <= self.config.tap_travel =>
            {
                Some(after_tap)
            }
            // A move, or a drag, whose button lets go now.
            _ => None,
        };
        self.state = State::Idle;
        match tap {
            // The tap before still holds the button: let go of it first.
            Some(true) => {
                self.click(LEFT_BUTTON, now + CLICK_MS);
                self.state = State::Tapped { at: now };
            }
            Some(false) => {
                self.click(LEFT_BUTTON, now);
                self.state = State::Tapped { at: now };
            }
            None => {}
        }
        self.held = (0, 0);
        self.moving = false;
    }

    /// This touch is no tap after all (a second finger came down). What it
    /// moved is dropped; the button of a tap just before it lets go. Returns
    /// whether it could still have been a tap.
    pub fn cancel(&mut self) -> bool {
        self.state = State::Idle;
        self.held = (0, 0);
        !core::mem::take(&mut self.moving)
    }

    /// Whether the button is held for a drag.
    pub fn is_dragging(&self) -> bool {
        self.state == State::Dragging
    }

    /// The buttons a tap holds now, one bit each as in a mouse report.
    pub fn buttons(&mut self, now: Millis) -> u8 {
        self.settle(now);
        if now < self.pressed_at {
            return 0;
        }
        let held = match self.state {
            State::Tapped { .. } | State::Touch { after_tap: true, .. } | State::Dragging => true,
            State::Touch { after_tap: false, .. } | State::Idle => now - self.pressed_at < CLICK_MS,
        };
        if held {
            self.button
        } else {
            0
        }
    }

    /// A tap that nothing followed within the drag time lets go of the button.
    fn settle(&mut self, now: Millis) {
        if let State::Tapped { at } = self.state {
            if now - at >= self.config.drag_ms {
                self.state = State::Idle;
            }
        }
    }

    /// Press a button at `from`. It lets go after [`CLICK_MS`], unless a tap or
    /// a drag holds it for longer.
    pub fn click(&mut self, button: u8, from: Millis) {
        self.button = button;
        self.pressed_at = from;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TAP: Millis = TapConfig::DEFAULT.tap_ms;
    const DRAG: Millis = TapConfig::DEFAULT.drag_ms;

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

    /// The buttons from `from` to `to`, a millisecond at a time, as the
    /// presses and releases they make: (when, held).
    fn edges(tap: &mut Tap, from: Millis, to: Millis) -> std::vec::Vec<(Millis, u8)> {
        let mut last = 0;
        let mut edges = std::vec::Vec::new();
        for now in from..to {
            let buttons = tap.buttons(now);
            if buttons != last {
                edges.push((now, buttons));
                last = buttons;
            }
        }
        edges
    }

    #[test]
    fn a_tap_presses_at_once_and_lets_go_when_the_drag_time_is_up() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        let lift = touch(&mut tap, 1000, 80, 0);
        assert_eq!(edges(&mut tap, lift, lift + 1000), [(lift, 1), (lift + DRAG, 0)]);
    }

    #[test]
    fn a_long_touch_or_a_quick_flick_does_not_click() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        let lift = touch(&mut tap, 1000, TAP + 1, 0);
        assert_eq!(edges(&mut tap, lift, lift + 1000), []);
        // Exactly TAP is no tap: a tap is shorter (so a limit of 0 means none).
        let lift = touch(&mut tap, 3000, TAP, 0);
        assert_eq!(edges(&mut tap, lift, lift + 1000), []);
        let lift = touch(&mut tap, 5000, 80, 20);
        assert_eq!(edges(&mut tap, lift, lift + 1000), []);
    }

    #[test]
    fn a_little_wobble_still_clicks() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        let lift = touch(&mut tap, 1000, 50, 2);
        assert_eq!(edges(&mut tap, lift, lift + 1000).len(), 2);
    }

    #[test]
    fn a_lift_without_a_touch_does_nothing() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        tap.lifted(1000);
        assert_eq!(edges(&mut tap, 1000, 2000), []);
    }

    #[test]
    fn a_tap_does_not_move_the_pointer() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        let (lift, passed) = touch_moving(&mut tap, 1000, 50, 2);
        assert_eq!(passed, 0);
        assert_eq!(edges(&mut tap, lift, lift + 1000).len(), 2);
    }

    #[test]
    fn a_move_loses_nothing_it_held_back() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        // Twelve steps of 4: held back until past the travel limit, then all of it.
        let (_, passed) = touch_moving(&mut tap, 1000, 120, 4);
        assert_eq!(passed, 48);
        // Slow but long: held back until the tap time is up, then all of it.
        let (_, passed) = touch_moving(&mut tap, 2000, TAP + 100, 1);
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

    /// The presses and releases of `count` taps of 60 ms with `gap` ms between
    /// them, from the lift of the first.
    fn quick_taps(count: u64, gap: Millis) -> std::vec::Vec<(Millis, u8)> {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        let first_lift = 1060;
        let mut edges = std::vec::Vec::new();
        let mut last = 0;
        for now in 1000..4000 {
            let (touch, at) = ((now - 1000) / (60 + gap), (now - 1000) % (60 + gap));
            if touch < count && at < 60 {
                tap.touching(0, 0, now);
            } else if touch < count && at == 60 {
                tap.lifted(now);
            }
            let buttons = tap.buttons(now);
            if buttons != last {
                edges.push((now - first_lift, buttons));
                last = buttons;
            }
        }
        edges
    }

    #[test]
    fn every_quick_tap_clicks() {
        // The button lets go as the next tap lifts, and is pressed again.
        assert_eq!(quick_taps(2, 100), [(0, 1), (160, 0), (200, 1), (360, 0)]);
        assert_eq!(quick_taps(3, 100), [(0, 1), (160, 0), (200, 1), (320, 0), (360, 1), (520, 0)]);
        for gap in [15, 50, 100, 150, 190, 250, 400] {
            for count in 1..=5 {
                let edges = quick_taps(count, gap);
                assert_eq!(edges.len() as u64, 2 * count, "{count} taps, {gap} ms between them: {edges:?}");
                for up in edges.windows(2).filter(|pair| pair[0].1 == 0) {
                    assert!(up[1].0 - up[0].0 >= CLICK_MS, "{count} taps, {gap} ms between them: {edges:?}");
                }
            }
        }
    }

    #[test]
    fn a_drag_can_follow_any_number_of_quick_taps() {
        for taps in 1..=4 {
            let mut tap = Tap::new(TapConfig::DEFAULT);
            let mut at = 1000;
            for _ in 0..taps {
                at = touch(&mut tap, at, 60, 0) + 100;
            }
            tap.touching(0, 0, at);
            assert_eq!(tap.touching(20, 0, at + 10), (20, 0));
            assert_eq!(tap.buttons(at + 10), 1, "{taps} taps before it");
            tap.touching(5, 0, at + 1000);
            assert_eq!(tap.buttons(at + 1000), 1, "{taps} taps before it");
            tap.lifted(at + 1010);
            assert_eq!(tap.buttons(at + 1010), 0);
        }
    }

    #[test]
    fn tap_then_touch_and_move_drags_until_the_lift() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        let first = touch(&mut tap, 1000, 50, 0);
        assert_eq!(tap.buttons(first + 10), 1);
        // Down again soon, then moving: the button stays held.
        tap.touching(0, 0, 1100);
        let mut passed = 0;
        for step in 1..=20 {
            passed += tap.touching(4, 0, 1100 + step * 10).0;
            assert_eq!(tap.buttons(1100 + step * 10), 1, "held while dragging, step {step}");
        }
        assert_eq!(passed, 80);
        tap.lifted(1310);
        assert_eq!(edges(&mut tap, 1310, 2000), []);
        assert_eq!(tap.buttons(1310), 0);
    }

    #[test]
    fn tap_then_touch_and_hold_still_holds_the_button() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        touch(&mut tap, 1000, 50, 0);
        tap.touching(0, 0, 1100);
        tap.touching(0, 0, 1100 + TAP);
        assert_eq!(tap.buttons(1100 + TAP), 1);
        tap.lifted(1500);
        assert_eq!(tap.buttons(1500), 0);
    }

    #[test]
    fn a_touch_after_the_drag_time_is_a_move() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        let lift = touch(&mut tap, 1000, 50, 0);
        // The button lets go, then a new touch moves without it.
        assert_eq!(edges(&mut tap, lift, lift + DRAG + 100).len(), 2);
        let at = lift + DRAG + 200;
        tap.touching(0, 0, at);
        for step in 1..=10 {
            tap.touching(4, 0, at + step * 10);
            assert_eq!(tap.buttons(at + step * 10), 0);
        }
    }

    #[test]
    fn its_limits_come_from_the_pointers_settings() {
        let bus = jmk_proto::Bus::I2c(jmk_proto::I2cPins { sda: 14, scl: 15 });
        let mut pointer = Pointer::new(jmk_proto::PointerWiring::new(jmk_proto::Chip::Cirque, bus));
        pointer.settings = [PointerSetting::TapMs(0), PointerSetting::GlideFriction(5), PointerSetting::TapDragMs(150)]
            .into_iter()
            .collect();
        let config = TapConfig::of(&pointer);
        assert_eq!(config, TapConfig { tap_ms: 0, drag_ms: 150, ..TapConfig::DEFAULT });
        // No taps at all with a tap time of 0.
        let mut tap = Tap::new(config);
        let lift = touch(&mut tap, 1000, 1, 0);
        assert_eq!(edges(&mut tap, lift, lift + 1000), []);
        // A longer limit takes longer touches.
        let mut tap = Tap::new(TapConfig { tap_ms: 500, ..TapConfig::DEFAULT });
        let lift = touch(&mut tap, 1000, 400, 0);
        assert_eq!(edges(&mut tap, lift, lift + 1000).len(), 2);
    }

    #[test]
    fn with_no_drag_time_a_tap_clicks_at_once_and_nothing_drags() {
        let mut tap = Tap::new(TapConfig { drag_ms: 0, ..TapConfig::DEFAULT });
        let lift = touch(&mut tap, 1000, 50, 0);
        assert_eq!(edges(&mut tap, lift, lift + 1000), [(lift, 1), (lift + CLICK_MS, 0)]);
        // Down again right after the click and moving: a move, not a drag.
        let at = lift + CLICK_MS;
        tap.touching(0, 0, at);
        for step in 1..=10 {
            tap.touching(4, 0, at + step * 10);
            assert_eq!(tap.buttons(at + step * 10), 0);
        }
    }

    #[test]
    fn each_touch_is_timed_from_its_own_start() {
        let mut tap = Tap::new(TapConfig::DEFAULT);
        touch(&mut tap, 1000, TAP + 50, 0);
        let lift = touch(&mut tap, 2000, 60, 0);
        assert_eq!(edges(&mut tap, lift, lift + 1000).len(), 2);
    }
}
