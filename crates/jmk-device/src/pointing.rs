//! From what the pointing devices see to movement and clicks.
//!
//! A trackball says how far it turned. What the fingers on a trackpad mean,
//! and its glide, is worked out before ([`crate::gesture`]), so both bring
//! movement and buttons. For each device a [`Sensor`] turns the axes as its
//! settings say.
//!
//! What comes out ([`Motion`]) goes to the pointer or the wheel, here or on
//! the other half.

use heapless::Vec;
use jmk_proto::{
    Pointer,
    MAX_POINTERS,
};

use crate::gesture::Movement;
use crate::link::Motion;

/// What decides whether movement scrolls, besides a device's own settings.
#[derive(Clone, Copy, Debug, Default)]
pub struct Roles {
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
    pub fn new() -> Self {
        Self { sensors: core::array::from_fn(|_| Sensor::default()) }
    }

    /// Start afresh with the pointers `after` in place of `before`: nothing
    /// stays held. A device that keeps its wiring still answers.
    pub fn reconfigure(&mut self, before: &[Pointer], after: &[Pointer]) {
        let mut new = Self::new();
        for (sensor, pointer) in new.sensors.iter_mut().zip(after) {
            let old = before.iter().position(|old| old.wiring == pointer.wiring);
            sensor.found = old.is_some_and(|index| self.found(index));
        }
        *self = new;
    }

    pub fn found(&self, index: usize) -> bool {
        self.sensors.get(index).is_some_and(|sensor| sensor.found)
    }

    pub fn set_found(&mut self, found: [bool; MAX_POINTERS]) {
        for (sensor, found) in self.sensors.iter_mut().zip(found) {
            if sensor.found && !found {
                // Nothing stays held while it is away.
                *sensor = Sensor::default();
            }
            sensor.found = found;
        }
    }

    /// Movement of the device at `index`, and the mouse buttons it holds now,
    /// such as a trackpad's tap, one bit each as in a mouse report.
    pub fn add_movement(&mut self, index: usize, movement: Movement, buttons: u8) {
        if let Some(sensor) = self.sensors.get_mut(index) {
            sensor.motion.add(movement);
            sensor.buttons = buttons;
        }
    }

    /// The mouse buttons held on any device, one bit each as in a mouse report.
    pub fn buttons(&self) -> u8 {
        self.sensors.iter().fold(0, |buttons, sensor| buttons | sensor.buttons)
    }

    /// Call every millisecond. Returns what moved since the last call.
    pub fn step(&mut self, pointers: &[Pointer]) -> Vec<Motion, MAX_POINTERS> {
        // `zip` ends at the number of pointers, which fit.
        self.sensors.iter_mut().zip(pointers).filter_map(|(sensor, pointer)| sensor.step(pointer)).collect()
    }
}

/// One pointing device.
#[derive(Default)]
struct Sensor {
    /// It answers; its driver says so.
    found: bool,
    /// Movement since the last step, in the device's own counts and axes.
    motion: Movement,
    buttons: u8,
}

impl Sensor {
    fn step(&mut self, pointer: &Pointer) -> Option<Motion> {
        let motion = core::mem::take(&mut self.motion);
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
            fingers: motion.scroll,
            counts: pointer.scroll_counts,
        })
    }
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

    fn pad(sda: u8) -> Pointer {
        Pointer::new(PointerWiring::new(Chip::Iqs5xx, Bus::I2c(I2cPins { sda, scl: sda + 1 })))
    }

    #[test]
    fn a_device_that_stops_answering_holds_nothing() {
        let mut pointing = Pointing::new();
        let mut found = [false; MAX_POINTERS];
        found[0] = true;
        pointing.set_found(found);
        pointing.add_movement(0, Movement::default(), 0b001);
        assert_eq!(pointing.buttons(), 0b001);
        pointing.set_found([false; MAX_POINTERS]);
        assert_eq!(pointing.buttons(), 0);
    }

    #[test]
    fn a_device_that_keeps_its_wiring_still_answers_in_another_place() {
        let (first, second) = (pad(2), pad(4));
        let before = [first, second.clone()];
        let mut pointing = Pointing::new();
        let mut found = [false; MAX_POINTERS];
        found[1] = true;
        pointing.set_found(found);
        pointing.reconfigure(&before, &[second]);
        assert!(pointing.found(0) && !pointing.found(1));
    }
}
