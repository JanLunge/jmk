//! What the fingers on a trackpad mean, for every trackpad: one moves the
//! pointer and taps ([`crate::tap`]), two fingers scroll, a tap with two is
//! the right button and one with three the middle one.
//!
//! Fingers never land or lift at the same moment. So once a second finger
//! came down, the whole touch scrolls or taps with several: the finger that
//! lands first or lifts last neither moves the pointer nor clicks. What
//! counts as a tap is the same for any number of fingers ([`TapConfig`]),
//! counted from when the first lands to when the last lifts.
//!
//! After a flick the movement glides on ([`crate::glide`]).
//!
//! Like [`crate::glide`], it knows nothing of chips: it is told what fingers
//! a driver saw ([`Fingers`]) and gives back the movement and the buttons.

use jmk_core::Millis;
use jmk_proto::Pointer;

use crate::glide::{
    self,
    Glide,
    GlideConfig,
};
use crate::pointing::Roles;
use crate::tap::{
    Tap,
    TapConfig,
    MIDDLE_BUTTON,
    RIGHT_BUTTON,
};

/// Movement of a pointing device, in its own counts and axes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Movement {
    pub x: i32,
    pub y: i32,
    /// It scrolls, whatever the pointing device usually does.
    pub scroll: bool,
}

impl Movement {
    pub fn is_none(&self) -> bool {
        (self.x, self.y) == (0, 0)
    }

    /// Add later movement. Pointing and scrolling do not add up: when one
    /// follows the other, the later one counts.
    pub fn add(&mut self, later: Movement) {
        if later.is_none() {
            // Fingers that scroll without moving yet still say so, for the
            // pointer not to glide on from before they came.
            if later.scroll && self.is_none() {
                self.scroll = true;
            }
            return;
        }
        if self.scroll != later.scroll {
            *self = later;
            return;
        }
        self.x = self.x.saturating_add(later.x);
        self.y = self.y.saturating_add(later.y);
    }
}

/// The fingers on a trackpad now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fingers {
    /// None are on it.
    Lifted,
    /// How far the one finger moved since the last report.
    One { x: i32, y: i32 },
    /// Two or more: how many, and where they are, as far as the chip says.
    /// A finger keeps its place in the list from one report to the next,
    /// also when one before it lifts.
    Several { count: u8, places: Places },
    /// The chip said something that cannot be, as it now and then does in
    /// its low-power modes.
    Unclear,
}

impl Fingers {
    /// This and the `later` report as one, if nothing is lost by that.
    pub fn joined(self, later: Fingers) -> Option<Fingers> {
        match (self, later) {
            (Fingers::One { x, y }, Fingers::One { x: more_x, y: more_y }) => {
                Some(Fingers::One { x: x.saturating_add(more_x), y: y.saturating_add(more_y) })
            }
            _ => (self == later).then_some(later),
        }
    }
}

/// The most fingers a chip lists.
pub const MOST_FINGERS: usize = 5;

pub type Places = [Option<(i32, i32)>; MOST_FINGERS];

/// A touch in which more than one finger came down.
#[derive(Clone, Copy)]
struct Several {
    /// The most fingers down at once.
    most: u8,
    /// Where the fingers were in the last report.
    places: Places,
    /// How far each finger went, added up.
    travel: [i32; MOST_FINGERS],
    /// How far the finger left alone went once the others lifted.
    alone: i32,
    /// Too long or too far for a tap.
    moving: bool,
    /// Scrolling held back while it could still be a tap, in half counts.
    held: (i32, i32),
}

/// How long a chip may say only what cannot be ([`Fingers::Unclear`])
/// before the touch it last saw counts as gone.
pub const UNCLEAR_MS: Millis = 100;

/// What a finger on the trackpad did up to the step before.
#[derive(Clone, Copy, Default)]
struct Finger {
    /// It was on the device.
    down: bool,
    /// A button was held while it was: it dragged (tap, then touch and move),
    /// so its lift does not glide on after the button let go.
    dragged: bool,
    /// The last movement scrolled by itself (two fingers), so its glide does.
    scrolls: bool,
}

/// The gestures of one trackpad. One whose chip sees a single finger only
/// never says [`Fingers::Several`].
pub struct Gestures {
    config: TapConfig,
    tap: Tap,
    /// Since when a finger is on the pad.
    since: Option<Millis>,
    several: Option<Several>,
    steering: bool,
    /// Since when the chip says only what cannot be.
    unclear_since: Option<Millis>,
    /// Movement of the fingers since the last step.
    motion: Movement,
    finger: Finger,
    glide_config: GlideConfig,
    glide: Glide,
    /// As in the settings of the pointer.
    scroll: bool,
    scroll_counts: u8,
    /// Whether one finger scrolled at the last step.
    scrolled: bool,
}

impl Default for Gestures {
    fn default() -> Self {
        Self::new(TapConfig::DEFAULT, GlideConfig::DEFAULT)
    }
}

impl Gestures {
    pub fn new(config: TapConfig, glide: GlideConfig) -> Self {
        Self {
            config,
            tap: Tap::new(config),
            since: None,
            several: None,
            steering: false,
            unclear_since: None,
            motion: Movement::default(),
            finger: Finger::default(),
            glide_config: glide,
            glide: Glide::new(glide),
            scroll: false,
            scroll_counts: 1,
            scrolled: false,
        }
    }

    /// Take on the settings of `pointer`. New ones for taps or the glide
    /// start afresh.
    pub fn configure(&mut self, pointer: &Pointer) {
        let (tap, glide) = (TapConfig::of(pointer), GlideConfig::of(pointer));
        if (tap, glide) != (self.config, self.glide_config) {
            *self = Self::new(tap, glide);
        }
        self.scroll = pointer.scroll;
        self.scroll_counts = pointer.scroll_counts;
    }

    /// Start afresh with the same settings: nothing glides on or stays held.
    pub fn reset(&mut self) {
        *self = Self {
            scroll: self.scroll,
            scroll_counts: self.scroll_counts,
            ..Self::new(self.config, self.glide_config)
        };
    }

    /// The fingers on the pad now, at every report of the chip. The next
    /// [`step`](Self::step) returns what they moved.
    pub fn add_fingers(&mut self, fingers: Fingers, now: Millis) {
        let movement = self.update(fingers, now);
        self.motion.add(movement);
        // Fingers that may still tap or scroll say so before they move.
        if (!self.motion.is_none() || self.motion.scroll) && self.finger.scrolls != self.motion.scroll {
            self.finger.scrolls = self.motion.scroll;
            self.glide.forget();
        }
    }

    /// Call every millisecond. Returns what the fingers moved since the last
    /// call, or how far the movement glides on after they lifted.
    pub fn step(&mut self, roles: Roles, now: Millis) -> Movement {
        // A glide keeps to the role it started in: a scroll key pressed or
        // let go, or the roles swapped, stops it if that changes the role.
        let scrolls = self.scroll != roles.swapped || roles.scroll_held;
        if scrolls != self.scrolled {
            self.scrolled = scrolls;
            self.glide.touched();
        }
        // A pointer that scrolls glides as scrolling. Two fingers always
        // scroll; the roles swap only what the settings say.
        let scrolls = scrolls || self.finger.scrolls;
        let slowest =
            if scrolls && !roles.smooth { glide::slowest_in_notches(self.scroll_counts) } else { glide::SLOWEST };
        let motion = core::mem::take(&mut self.motion);
        let (glide_x, glide_y) = self.glide_on((motion.x, motion.y), slowest, now);
        Movement {
            x: motion.x.saturating_add(glide_x),
            y: motion.y.saturating_add(glide_y),
            scroll: self.finger.scrolls,
        }
    }

    /// Tell the glide what the finger did since the last step, and return the
    /// glide's movement, if any.
    fn glide_on(&mut self, moved: (i32, i32), slowest: u16, now: Millis) -> (i32, i32) {
        let touching = self.is_steering();
        let buttons = self.buttons(now);
        let (finger, glide) = (&mut self.finger, &mut self.glide);
        if touching || finger.down {
            // A lift is seen after the movement of the same step.
            if moved != (0, 0) {
                glide.moved(moved.0, moved.1, now);
            } else if touching {
                glide.touched();
            }
        }
        if touching && buttons != 0 {
            finger.dragged = true;
        }
        if finger.down && !touching {
            if finger.dragged {
                glide.touched();
            } else {
                glide.lifted(now);
            }
            finger.dragged = false;
        }
        finger.down = touching;
        if touching {
            (0, 0)
        } else {
            glide.step(slowest, now)
        }
    }

    /// What the fingers mean. Returns the movement to pass on.
    fn update(&mut self, fingers: Fingers, now: Millis) -> Movement {
        if fingers == Fingers::Unclear {
            self.unclear(now);
            return Movement::default();
        }
        self.unclear_since = None;
        self.steering = match fingers {
            Fingers::Lifted | Fingers::Unclear => false,
            Fingers::One { .. } => self.several.is_none(),
            Fingers::Several { .. } => true,
        };
        match fingers {
            Fingers::Lifted => {
                self.lifted(now);
                Movement::default()
            }
            Fingers::Unclear => Movement::default(),
            Fingers::One { x, y } => {
                self.since.get_or_insert(now);
                if let Some(several) = &mut self.several {
                    several.places = [None; MOST_FINGERS];
                    // It does not point, but it moves too far for a tap.
                    several.alone = several.alone.saturating_add(x.abs()).saturating_add(y.abs());
                    several.moving |= several.alone > self.config.tap_travel;
                    return Movement::default();
                }
                let (x, y) = self.tap.touching(x, y, now);
                Movement { x, y, scroll: false }
            }
            Fingers::Several { count, places } => self.scroll(count, places, now),
        }
    }

    fn scroll(&mut self, count: u8, places: Places, now: Millis) -> Movement {
        let since = *self.since.get_or_insert(now);
        if self.tap.is_dragging() {
            // Another finger that brushes the pad does not end the drag.
            return Movement::default();
        }
        let tap = &mut self.tap;
        let several = self.several.get_or_insert_with(|| Several {
            most: 0,
            places: [None; MOST_FINGERS],
            travel: [0; MOST_FINGERS],
            alone: 0,
            // A finger that was moving already does not start a tap.
            moving: !tap.cancel(now),
            held: (0, 0),
        });
        several.most = several.most.max(count);
        let before = core::mem::replace(&mut several.places, places);
        // How far each finger went; none for one that has just landed.
        let steps: [Option<(i32, i32)>; MOST_FINGERS] =
            core::array::from_fn(|at| before[at].zip(places[at]).map(|(was, is)| (is.0 - was.0, is.1 - was.1)));
        for (travel, step) in several.travel.iter_mut().zip(steps) {
            let (x, y) = step.unwrap_or_default();
            *travel = travel.saturating_add(x.abs()).saturating_add(y.abs());
        }
        // Two fingers scroll, wherever in the list they are.
        let mut moved = steps.iter().flatten();
        if let (2, Some(first), Some(second), None) = (count, moved.next(), moved.next(), moved.next()) {
            several.held.0 += first.0 + second.0;
            several.held.1 += first.1 + second.1;
        }
        let far = several.travel.iter().any(|travel| *travel > self.config.tap_travel);
        several.moving |= far || now - since >= self.config.tap_ms;
        if !several.moving {
            return Movement { x: 0, y: 0, scroll: true };
        }
        // As far as the two moved on average; half a count waits.
        let (x, y) = several.held;
        several.held = (x % 2, y % 2);
        Movement { x: x / 2, y: y / 2, scroll: true }
    }

    /// The last finger lifted.
    fn lifted(&mut self, now: Millis) {
        let Some(since) = self.since.take() else { return };
        let Some(several) = self.several.take() else {
            self.tap.lifted(now);
            return;
        };
        if several.moving || now - since >= self.config.tap_ms {
            return;
        }
        match several.most {
            2 => self.tap.click(RIGHT_BUTTON, now),
            3 => self.tap.click(MIDDLE_BUTTON, now),
            _ => {}
        }
    }

    /// See [`Fingers::Unclear`]. Said for [`UNCLEAR_MS`], the touch the chip
    /// last saw is gone: a button it held lets go, and nothing clicks.
    fn unclear(&mut self, now: Millis) {
        let since = *self.unclear_since.get_or_insert(now);
        if now - since >= UNCLEAR_MS {
            self.tap = Tap::new(self.config);
            self.since = None;
            self.several = None;
            self.steering = false;
        }
    }

    /// Whether fingers steer the movement now. Once only one of several is
    /// left they no longer do, so a scroll glides on from there and not from
    /// when the last one lifts.
    pub fn is_steering(&self) -> bool {
        self.steering
    }

    /// The buttons a tap holds now, one bit each as in a mouse report.
    pub fn buttons(&mut self, now: Millis) -> u8 {
        self.tap.buttons(now)
    }
}

#[cfg(test)]
mod tests {
    use jmk_proto::{
        Bus,
        Chip,
        I2cPins,
        PointerSetting,
        PointerWiring,
    };

    use super::*;
    use crate::tap::CLICK_MS;

    /// Where the fingers of a tap are.
    const APART: [(i32, i32); 2] = [(100, 100), (300, 100)];
    const NOTHING: Movement = Movement { x: 0, y: 0, scroll: false };
    /// Fingers that scroll or tap, not moved far enough to tell yet.
    const UNDECIDED: Movement = Movement { x: 0, y: 0, scroll: true };

    /// Gestures that take nothing for a tap, so movement comes at once.
    fn no_taps() -> Gestures {
        Gestures::new(TapConfig { tap_ms: 0, ..TapConfig::DEFAULT }, GlideConfig::DEFAULT)
    }

    fn gestures() -> Gestures {
        Gestures::new(TapConfig::DEFAULT, GlideConfig::DEFAULT)
    }

    /// The chip's list of places, from the first.
    fn listed(places: &[Option<(i32, i32)>]) -> Places {
        core::array::from_fn(|at| places.get(at).copied().flatten())
    }

    fn two(places: [(i32, i32); 2]) -> Fingers {
        Fingers::Several { count: 2, places: listed(&places.map(Some)) }
    }

    /// Three fingers, the third beside the two of a tap.
    const THIRD: (i32, i32) = (500, 100);

    fn three() -> Fingers {
        Fingers::Several { count: 3, places: listed(&[Some(APART[0]), Some(APART[1]), Some(THIRD)]) }
    }

    const ONE: Fingers = Fingers::One { x: 0, y: 0 };

    /// The buttons held in the second from `from`, as the changes: when, and
    /// what is held.
    fn edges(gestures: &mut Gestures, from: Millis) -> std::vec::Vec<(Millis, u8)> {
        let mut edges = std::vec![];
        for now in from..from + 1000 {
            let buttons = gestures.buttons(now);
            if buttons != edges.last().map_or(0, |(_, held)| *held) {
                edges.push((now, buttons));
            }
        }
        edges
    }

    fn scrolled(x: i32, y: i32) -> Movement {
        Movement { x, y, scroll: true }
    }

    /// Whether a button is held at any time in the second from `from`.
    fn clicks(gestures: &mut Gestures, from: Millis) -> bool {
        (from..from + 1000).fold(false, |held, now| held | (gestures.buttons(now) != 0))
    }

    #[test]
    fn only_reports_that_lose_nothing_are_joined() {
        let one = |x, y| Fingers::One { x, y };
        assert_eq!(one(1, 2).joined(one(3, 4)), Some(one(4, 6)));
        assert_eq!(Fingers::Lifted.joined(Fingers::Lifted), Some(Fingers::Lifted));
        // A finger that lands or lifts.
        assert_eq!(Fingers::Lifted.joined(one(0, 0)), None);
        assert_eq!(one(0, 0).joined(Fingers::Lifted), None);
    }

    #[test]
    fn two_fingers_scroll_as_far_as_they_move_on_average() {
        let mut gestures = no_taps();
        // Where they land is no movement.
        assert!(gestures.update(two([(100, 100), (300, 120)]), 1000).is_none());
        assert_eq!(gestures.update(two([(100, 110), (300, 130)]), 1010), scrolled(0, 10));
        // Both ways at once, and one finger alone counts half.
        assert_eq!(gestures.update(two([(104, 106), (304, 126)]), 1020), scrolled(4, -4));
        assert_eq!(gestures.update(two([(104, 116), (304, 126)]), 1030), scrolled(0, 5));
    }

    #[test]
    fn slow_scrolling_loses_no_half_counts() {
        let mut gestures = no_taps();
        let mut total = 0;
        for step in 0..=10 {
            total += gestures.update(two([(0, step), (50, 0)]), 1000 + step as Millis * 10).y;
        }
        assert_eq!(total, 5);
    }

    #[test]
    fn fingers_that_pinch_do_not_scroll() {
        let mut gestures = no_taps();
        gestures.update(two([(100, 100), (300, 100)]), 1000);
        assert!(gestures.update(two([(120, 100), (280, 100)]), 1010).is_none());
    }

    #[test]
    fn a_two_finger_tap_is_the_right_button_and_three_the_middle_one() {
        let mut gestures = gestures();
        // One lands first and lifts last. It clicks at once: no drag can follow.
        for (at, fingers) in [ONE, two(APART), two(APART), ONE, Fingers::Lifted].into_iter().enumerate() {
            assert!(gestures.update(fingers, 1000 + at as Millis * 10).is_none());
        }
        assert_eq!(edges(&mut gestures, 1040), [(1040, RIGHT_BUTTON), (1040 + CLICK_MS, 0)]);
        for (at, fingers) in [ONE, two(APART), three(), two(APART), ONE, Fingers::Lifted].into_iter().enumerate() {
            assert!(gestures.update(fingers, 3000 + at as Millis * 10).is_none());
        }
        assert_eq!(edges(&mut gestures, 3050), [(3050, MIDDLE_BUTTON), (3050 + CLICK_MS, 0)]);
    }

    #[test]
    fn four_fingers_a_long_touch_or_taps_turned_off_do_not_click() {
        let four = Fingers::Several { count: 4, places: listed(&APART.map(Some)) };
        for (mut gestures, fingers, ms) in [
            (gestures(), four, 50),
            (gestures(), two(APART), TapConfig::DEFAULT.tap_ms),
            (no_taps(), two(APART), 50),
            (no_taps(), three(), 50),
        ] {
            gestures.update(fingers, 1000);
            gestures.update(Fingers::Lifted, 1000 + ms);
            assert!(!clicks(&mut gestures, 1000 + ms), "{fingers:?} for {ms} ms");
        }
    }

    #[test]
    fn a_quick_scroll_pinch_or_swipe_does_not_click() {
        let moved = [(100, 120), (300, 120)];
        let pinched = [(120, 100), (280, 100)];
        let swiped = Fingers::Several { count: 3, places: listed(&[Some(moved[0]), Some(moved[1]), Some(THIRD)]) };
        for (first, then) in [(two(APART), two(moved)), (two(APART), two(pinched)), (three(), swiped)] {
            let mut gestures = gestures();
            gestures.update(first, 1000);
            gestures.update(then, 1010);
            gestures.update(Fingers::Lifted, 1020);
            assert!(!clicks(&mut gestures, 1020), "{then:?}");
        }
    }

    #[test]
    fn a_finger_that_was_moving_does_not_become_a_tap() {
        let mut gestures = gestures();
        gestures.update(ONE, 1000);
        gestures.update(Fingers::One { x: 30, y: 0 }, 1010);
        gestures.update(two(APART), 1020);
        gestures.update(Fingers::Lifted, 1050);
        assert!(!clicks(&mut gestures, 1050));
    }

    #[test]
    fn a_two_finger_tap_does_not_scroll_and_a_scroll_loses_nothing() {
        let mut gestures = gestures();
        gestures.update(two(APART), 1000);
        // A wobble, held back; then too far for a tap, and all of it comes.
        assert_eq!(gestures.update(two([(100, 106), (300, 106)]), 1010), UNDECIDED);
        assert_eq!(gestures.update(two([(100, 112), (300, 112)]), 1020), scrolled(0, 12));
        assert_eq!(gestures.update(two([(100, 113), (300, 113)]), 1030), scrolled(0, 1));
    }

    #[test]
    fn the_last_finger_of_a_scroll_does_not_move_the_pointer() {
        let mut gestures = no_taps();
        gestures.update(two([(100, 100), (300, 100)]), 1000);
        assert_eq!(gestures.update(Fingers::One { x: 40, y: 0 }, 1010), NOTHING);
        assert_eq!(gestures.update(Fingers::One { x: 40, y: 0 }, 1500), NOTHING);
        gestures.update(Fingers::Lifted, 1510);
        // The next touch moves it again.
        gestures.update(Fingers::One { x: 0, y: 0 }, 2000);
        assert_eq!(gestures.update(Fingers::One { x: 40, y: 0 }, 2010), Movement { x: 40, y: 0, scroll: false });
    }

    #[test]
    fn a_finger_that_comes_back_does_not_jump() {
        let mut gestures = no_taps();
        gestures.update(two([(100, 100), (300, 100)]), 1000);
        gestures.update(Fingers::One { x: 0, y: 0 }, 1010);
        assert!(gestures.update(two([(100, 100), (300, 400)]), 1020).is_none());
        assert_eq!(gestures.update(two([(100, 110), (300, 410)]), 1030), scrolled(0, 10));
        // Nor one whose place the chip did not say for a moment.
        gestures.update(Fingers::Several { count: 2, places: listed(&[Some((100, 110))]) }, 1040);
        assert!(gestures.update(two([(100, 110), (300, 600)]), 1050).is_none());
    }

    #[test]
    fn steering_ends_when_the_first_of_two_fingers_lifts() {
        let mut gestures = gestures();
        assert!(!gestures.is_steering());
        gestures.update(Fingers::One { x: 0, y: 0 }, 1000);
        assert!(gestures.is_steering());
        gestures.update(two([(100, 100), (300, 100)]), 1010);
        assert!(gestures.is_steering());
        gestures.update(Fingers::One { x: 0, y: 0 }, 1020);
        assert!(!gestures.is_steering());
        gestures.update(three(), 1025);
        assert!(gestures.is_steering());
        gestures.update(Fingers::Lifted, 1030);
        assert!(!gestures.is_steering());
    }

    #[test]
    fn one_finger_still_taps() {
        let mut gestures = gestures();
        gestures.update(Fingers::One { x: 0, y: 0 }, 1000);
        gestures.update(Fingers::Lifted, 1050);
        assert!(clicks(&mut gestures, 1050));
    }

    #[test]
    fn a_tap_just_before_a_scroll_still_clicks_once() {
        let mut gestures = gestures();
        gestures.update(Fingers::One { x: 0, y: 0 }, 1000);
        gestures.update(Fingers::Lifted, 1050);
        gestures.update(Fingers::One { x: 0, y: 0 }, 1100);
        gestures.update(two([(100, 100), (300, 100)]), 1110);
        assert_eq!(gestures.buttons(1110), 1);
        assert_eq!(gestures.buttons(1110 + CLICK_MS), 0);
        assert!(!clicks(&mut gestures, 1110 + CLICK_MS));
    }

    #[test]
    fn a_second_finger_does_not_end_a_drag() {
        let mut gestures = gestures();
        gestures.update(Fingers::One { x: 0, y: 0 }, 1000);
        gestures.update(Fingers::Lifted, 1050);
        gestures.update(Fingers::One { x: 0, y: 0 }, 1100);
        gestures.update(Fingers::One { x: 20, y: 0 }, 1110);
        assert_eq!(gestures.buttons(1110), 1);
        assert_eq!(gestures.update(two([(100, 100), (300, 100)]), 1120), NOTHING);
        assert_eq!(gestures.buttons(1120), 1);
        assert_eq!(gestures.update(Fingers::One { x: 5, y: 0 }, 1130), Movement { x: 5, y: 0, scroll: false });
        gestures.update(Fingers::Lifted, 1140);
        assert_eq!(gestures.buttons(1140), 0);
    }

    /// Fingers keep their places in the chip's list: once one of three
    /// lifts, the two left scroll, whichever lifted.
    #[test]
    fn two_fingers_left_of_three_scroll_whichever_lifted() {
        let [a, b, c] = [(100, 100), (300, 100), (500, 100)];
        let down = |(x, y): (i32, i32)| (x, y + 20);
        for lifted in 0..3 {
            let mut gestures = no_taps();
            gestures.update(Fingers::Several { count: 3, places: listed(&[Some(a), Some(b), Some(c)]) }, 1000);
            let mut left = [Some(a), Some(b), Some(c)];
            left[lifted] = None;
            gestures.update(Fingers::Several { count: 2, places: listed(&left) }, 1010);
            let moved = left.map(|place| place.map(down));
            let scrolled = gestures.update(Fingers::Several { count: 2, places: listed(&moved) }, 1020);
            assert_eq!(scrolled, Movement { x: 0, y: 20, scroll: true }, "finger {lifted} lifted");
        }
    }

    #[test]
    fn a_third_finger_that_moves_does_not_click() {
        let mut gestures = gestures();
        gestures.update(three(), 1000);
        let moved = listed(&[Some(APART[0]), Some(APART[1]), Some((THIRD.0 + 40, THIRD.1))]);
        gestures.update(Fingers::Several { count: 3, places: moved }, 1010);
        gestures.update(Fingers::Lifted, 1020);
        assert!(!clicks(&mut gestures, 1020));
    }

    #[test]
    fn the_last_finger_moving_far_is_no_tap() {
        let mut gestures = gestures();
        gestures.update(two(APART), 1000);
        assert_eq!(gestures.update(Fingers::One { x: 40, y: 0 }, 1010), NOTHING);
        gestures.update(Fingers::Lifted, 1020);
        assert!(!clicks(&mut gestures, 1020));
    }

    #[test]
    fn fingers_that_could_still_tap_say_they_scroll() {
        let mut sum = Movement::default();
        sum.add(UNDECIDED);
        assert_eq!(sum, UNDECIDED);
        // Movement already there counts.
        let mut sum = Movement { x: 3, y: 0, scroll: false };
        sum.add(UNDECIDED);
        assert_eq!(sum, Movement { x: 3, y: 0, scroll: false });
    }

    #[test]
    fn a_chip_that_says_only_nonsense_lets_go_of_a_drag() {
        let mut gestures = gestures();
        gestures.update(ONE, 1000);
        gestures.update(Fingers::Lifted, 1050);
        gestures.update(ONE, 1100);
        gestures.update(Fingers::One { x: 20, y: 0 }, 1110);
        assert_eq!(gestures.buttons(1110), 1);
        // Now and then is not enough.
        gestures.unclear(1120);
        gestures.unclear(1120 + UNCLEAR_MS - 1);
        assert_eq!(gestures.buttons(1120 + UNCLEAR_MS - 1), 1);
        gestures.update(Fingers::One { x: 1, y: 0 }, 1120 + UNCLEAR_MS);
        // Only nonsense for long: the drag ends, and no click follows.
        let from = 1300;
        for now in from..=from + UNCLEAR_MS {
            gestures.unclear(now);
        }
        assert!(!gestures.is_steering());
        assert!(!clicks(&mut gestures, from + UNCLEAR_MS));
    }

    #[test]
    fn movement_adds_up_until_it_changes_between_pointing_and_scrolling() {
        let mut sum = Movement { x: 1, y: 2, scroll: false };
        sum.add(Movement { x: 3, y: 4, scroll: false });
        assert_eq!(sum, Movement { x: 4, y: 6, scroll: false });
        sum.add(scrolled(0, 0));
        assert_eq!(sum, Movement { x: 4, y: 6, scroll: false });
        sum.add(scrolled(0, 7));
        assert_eq!(sum, scrolled(0, 7));
    }

    const ROLES: Roles = Roles { swapped: false, scroll_held: false, smooth: true };

    fn pad() -> Pointer {
        let pins = I2cPins { sda: 2, scl: 3 };
        Pointer::new(PointerWiring::new(Chip::Iqs5xx, Bus::I2c(pins)))
    }

    /// Gestures of `pointer` that glide, and when they started to.
    fn flicked(pointer: &Pointer, roles: Roles) -> (Gestures, Millis) {
        let mut gestures = Gestures::default();
        gestures.configure(pointer);
        for now in [1000, 1010, 1020, 1030, 1040] {
            gestures.add_fingers(Fingers::One { x: 20, y: 0 }, now);
            gestures.step(roles, now);
        }
        gestures.add_fingers(Fingers::Lifted, 1041);
        gestures.step(roles, 1041);
        (gestures, 1041)
    }

    fn glides(gestures: &mut Gestures, roles: Roles, from: Millis) -> bool {
        (from + 1..from + 50).fold(false, |moved, now| moved | !gestures.step(roles, now).is_none())
    }

    #[test]
    fn a_finger_waits_until_it_is_no_tap() {
        let mut gestures = gestures();
        let mut moved = |x, now| {
            gestures.add_fingers(Fingers::One { x, y: 0 }, now);
            gestures.step(ROLES, now).x
        };
        assert_eq!(moved(0, 10), 0);
        assert_eq!(moved(8, 20), 0);
        // Too far for a tap: what was held back comes with it.
        assert_eq!(moved(8, 30), 16);
    }

    #[test]
    fn a_finger_that_lands_and_lifts_between_two_steps_still_taps() {
        let mut gestures = gestures();
        gestures.add_fingers(ONE, 5);
        gestures.add_fingers(Fingers::Lifted, 5);
        gestures.step(ROLES, 5);
        assert!(clicks(&mut gestures, 5));
    }

    #[test]
    fn only_changed_tap_or_glide_settings_stop_a_glide() {
        let same = pad();
        let inverted = Pointer { invert_x: true, ..pad() };
        let mut friction = pad();
        friction.settings.push(PointerSetting::GlideFriction(50)).unwrap();
        let mut tap = pad();
        tap.settings.push(PointerSetting::TapMs(150)).unwrap();
        for (settings, goes_on) in [(same, true), (inverted, true), (friction, false), (tap, false)] {
            let (mut gestures, lifted) = flicked(&pad(), ROLES);
            gestures.configure(&settings);
            assert_eq!(glides(&mut gestures, ROLES, lifted), goes_on, "{settings:?}");
        }
    }

    #[test]
    fn a_glide_stops_only_when_its_role_changes() {
        let held = Roles { scroll_held: true, ..ROLES };
        let swapped = Roles { swapped: true, ..ROLES };
        let scrolls = Pointer { scroll: true, ..pad() };
        for (pointer, roles, goes_on) in
            [(&pad(), held, false), (&pad(), swapped, false), (&scrolls, held, true), (&scrolls, swapped, false)]
        {
            let (mut gestures, lifted) = flicked(pointer, ROLES);
            assert_eq!(glides(&mut gestures, roles, lifted), goes_on, "{roles:?}");
        }
    }

    #[test]
    fn a_reset_lets_go_and_stops_the_glide_but_keeps_the_settings() {
        let mut pointer = pad();
        pointer.settings.push(PointerSetting::TapMs(0)).unwrap();
        let (mut gestures, lifted) = flicked(&pointer, ROLES);
        gestures.reset();
        assert!(!glides(&mut gestures, ROLES, lifted));
        // Taps are still off.
        gestures.add_fingers(ONE, 2000);
        gestures.add_fingers(Fingers::Lifted, 2050);
        assert!(!clicks(&mut gestures, 2050));
    }
}
