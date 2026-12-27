//! From what the pointing devices see to movement and clicks.
//!
//! A driver says only what its chip saw: a trackball how far it turned, a
//! trackpad which fingers are where. For each device a [`Sensor`] turns that
//! into movement for the computer:
//! 1. for a trackpad, what the fingers mean, and the glide after a flick
//!    ([`crate::gesture`])
//! 2. the axes as its settings say
//!
//! What comes out ([`Motion`]) goes to the pointer or the wheel, here or on
//! the other half.

use heapless::Vec;
use jmk_core::Millis;
use jmk_proto::{
    Pointer,
    MAX_POINTERS,
};

use crate::gesture::{
    Fingers,
    Gestures,
    Movement,
};
use crate::glide::{
    self,
    GlideConfig,
};
use crate::link::Motion;
use crate::tap::TapConfig;

/// The longest a glide takes for a notch of a wheel that takes whole ones.
const NOTCH_MS: Millis = 100;

/// What decides whether movement scrolls, besides a device's own settings.
#[derive(Clone, Copy)]
pub(crate) struct Roles {
    /// See [`jmk_core::PointingKey::SwapRoles`].
    pub swapped: bool,
    /// A key held makes all of them scroll.
    pub scroll_held: bool,
    /// Scrolling is not bound to whole notches.
    pub smooth: bool,
}

/// This board's pointing devices, by their place in the configuration.
pub(crate) struct Pointing {
    sensors: [Sensor; MAX_POINTERS],
}

impl Pointing {
    pub fn new(pointers: &[Pointer]) -> Self {
        Self { sensors: core::array::from_fn(|index| Sensor::new(pointers.get(index))) }
    }

    /// Start afresh with the pointers `after` in place of `before`: nothing
    /// glides on or stays held. A device that keeps its wiring still answers.
    pub fn reconfigure(&mut self, before: &[Pointer], after: &[Pointer]) {
        let mut new = Self::new(after);
        for (sensor, pointer) in new.sensors.iter_mut().zip(after) {
            let old = before.iter().position(|old| old.wiring == pointer.wiring);
            sensor.found = old.is_some_and(|index| self.found(index));
        }
        *self = new;
    }

    pub fn found(&self, index: usize) -> bool {
        self.sensors.get(index).is_some_and(|sensor| sensor.found)
    }

    pub fn set_found(&mut self, pointers: &[Pointer], found: [bool; MAX_POINTERS]) {
        for (index, (sensor, found)) in self.sensors.iter_mut().zip(found).enumerate() {
            if sensor.found && !found {
                // Nothing stays held while it is away.
                *sensor = Sensor::new(pointers.get(index));
            }
            sensor.found = found;
        }
    }

    pub fn add_movement(&mut self, index: usize, movement: Movement) {
        if let Some(sensor) = self.sensors.get_mut(index) {
            sensor.motion.add(movement);
        }
    }

    /// Fingers become movement, and clicks.
    pub fn add_fingers(&mut self, index: usize, fingers: Fingers, now: Millis) {
        if let Some(sensor) = self.sensors.get_mut(index) {
            sensor.gestures.add_fingers(fingers, now);
        }
    }

    /// The mouse buttons held since the last [`step`](Self::step), such as a
    /// trackpad's tap, one bit each as in a mouse report.
    pub fn buttons(&self) -> u8 {
        self.sensors.iter().fold(0, |buttons, sensor| buttons | sensor.buttons)
    }

    pub fn stop_glides(&mut self) {
        self.sensors.iter_mut().for_each(|sensor| sensor.gestures.stop_glide());
    }

    /// Call every millisecond. Returns what moved since the last call.
    pub fn step(&mut self, pointers: &[Pointer], roles: Roles, now: Millis) -> Vec<Motion, MAX_POINTERS> {
        // `zip` ends at the number of pointers, which fit.
        self.sensors.iter_mut().zip(pointers).filter_map(|(sensor, pointer)| sensor.step(pointer, roles, now)).collect()
    }
}

/// One pointing device.
struct Sensor {
    /// It answers; its driver says so.
    found: bool,
    gestures: Gestures,
    /// Movement of a trackball since the last step, in its own counts and
    /// axes. That of a trackpad is in its gestures.
    motion: Movement,
    buttons: u8,
}

impl Sensor {
    /// `None` for a place in the list that no pointer has.
    fn new(pointer: Option<&Pointer>) -> Self {
        Self {
            found: false,
            gestures: Gestures::new(
                pointer.map(TapConfig::of).unwrap_or_default(),
                pointer.map(GlideConfig::of).unwrap_or_default(),
            ),
            motion: Movement::default(),
            buttons: 0,
        }
    }

    fn step(&mut self, pointer: &Pointer, roles: Roles, now: Millis) -> Option<Motion> {
        self.buttons = self.gestures.buttons(now);
        // A pointer that scrolls glides as scrolling. Two fingers always
        // scroll; the roles swap only what the settings say.
        let fingers_scroll = self.gestures.is_scrolling();
        let scrolls = fingers_scroll || pointer.scroll != roles.swapped || roles.scroll_held;
        let slowest = if scrolls && !roles.smooth { slowest_in_notches(pointer.scroll_counts) } else { glide::SLOWEST };
        let mut motion = core::mem::take(&mut self.motion);
        motion.add(self.gestures.step(slowest, now));
        // The axes as the user sees them.
        let (x, y) = if pointer.swap_xy { (motion.y, motion.x) } else { (motion.x, motion.y) };
        let x = if pointer.invert_x { -x } else { x };
        let y = if pointer.invert_y { -y } else { y };
        if (x, y) == (0, 0) {
            return None;
        }
        let clamp = |value: i32| value.clamp(i16::MIN as i32, i16::MAX as i32) as i16;
        Some(Motion {
            x: clamp(x),
            y: clamp(y),
            scroll: pointer.scroll,
            fingers: fingers_scroll,
            counts: pointer.scroll_counts,
        })
    }
}

/// The slowest a glide may turn a wheel that takes whole notches, one per
/// `counts` of movement: slower, its last notches would come as single jumps.
/// In 1/256 counts per step, as [`Glide::step`] takes it.
fn slowest_in_notches(counts: u8) -> u16 {
    (counts.max(1) as Millis * 256 * glide::STEP_MS / NOTCH_MS) as u16
}

#[cfg(test)]
mod tests {
    use jmk_proto::{
        Bus,
        Chip,
        I2cPins,
        PointerWiring,
    };

    use super::*;

    const ROLES: Roles = Roles { swapped: false, scroll_held: false, smooth: true };

    fn pad(sda: u8) -> Pointer {
        Pointer::new(PointerWiring::new(Chip::Iqs5xx, Bus::I2c(I2cPins { sda, scl: sda + 1 })))
    }

    fn one(x: i32, y: i32) -> Fingers {
        Fingers::One { x, y }
    }

    /// Whether a button is held at any time in the second from `from`.
    fn clicks(pointing: &mut Pointing, pointers: &[Pointer], from: Millis) -> bool {
        (from..from + 1000).any(|now| {
            pointing.step(pointers, ROLES, now);
            pointing.buttons() != 0
        })
    }

    #[test]
    fn a_trackball_passes_through_and_a_finger_waits_until_it_is_no_tap() {
        let pointers = [pad(2)];
        let mut pointing = Pointing::new(&pointers);
        let stepped = |pointing: &mut Pointing, now| {
            pointing.step(&pointers, ROLES, now).first().map(|motion| (motion.x, motion.y))
        };
        pointing.add_movement(0, Movement { x: 3, y: 0, scroll: false });
        assert_eq!(stepped(&mut pointing, 0), Some((3, 0)));
        let mut moved = |fingers, now| {
            pointing.add_fingers(0, fingers, now);
            stepped(&mut pointing, now)
        };
        assert_eq!(moved(one(0, 0), 10), None);
        assert_eq!(moved(one(8, 0), 20), None);
        // Too far for a tap: what was held back comes with it.
        assert_eq!(moved(one(8, 0), 30), Some((16, 0)));
    }

    #[test]
    fn a_finger_that_lands_and_lifts_between_two_steps_still_taps() {
        let pointers = [pad(2)];
        let mut pointing = Pointing::new(&pointers);
        pointing.add_fingers(0, one(0, 0), 5);
        pointing.add_fingers(0, Fingers::Lifted, 5);
        assert!(clicks(&mut pointing, &pointers, 5));
    }

    #[test]
    fn a_trackpad_that_stops_answering_holds_nothing() {
        let pointers = [pad(2)];
        let mut pointing = Pointing::new(&pointers);
        let mut found = [false; MAX_POINTERS];
        found[0] = true;
        pointing.set_found(&pointers, found);
        // Tap, then touch and stay: the button holds.
        for (now, fingers) in [(0, one(0, 0)), (50, Fingers::Lifted), (100, one(0, 0)), (400, one(0, 0))] {
            pointing.add_fingers(0, fingers, now);
            pointing.step(&pointers, ROLES, now);
        }
        assert_ne!(pointing.buttons(), 0);
        pointing.set_found(&pointers, [false; MAX_POINTERS]);
        assert!(!clicks(&mut pointing, &pointers, 401));
    }

    #[test]
    fn a_device_that_keeps_its_wiring_still_answers_in_another_place() {
        let (first, second) = (pad(2), pad(4));
        let before = [first, second.clone()];
        let mut pointing = Pointing::new(&before);
        let mut found = [false; MAX_POINTERS];
        found[1] = true;
        pointing.set_found(&before, found);
        pointing.reconfigure(&before, &[second]);
        assert!(pointing.found(0) && !pointing.found(1));
    }
}
