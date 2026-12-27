//! What trackballs and trackpads have for the main loop. A trackball's driver
//! fills its [`MovementChannel`] directly. A trackpad's says which fingers are
//! where, and its [`GestureChannel`] makes movement and buttons of them:
//!
//! ```text
//! fingers ──► GestureChannel ──► MovementChannel ──► Device
//! ball ────────────────────────►
//! ```

use core::cell::{
    Cell,
    RefCell,
};

use embedded_storage::nor_flash::NorFlash;
use heapless::Deque;
use jmk_core::Millis;
use jmk_proto::Pointer;

use crate::device::Device;
use crate::gesture::{
    Fingers,
    Gestures,
    Movement,
};
use crate::link::Motion;
use crate::pins::Pins;

/// How a pointing device and the main loop exchange data: how far it moved and
/// which mouse buttons it holds. A trackball's driver fills it, or the
/// [`GestureChannel`] of a trackpad.
#[derive(Default)]
pub struct MovementChannel {
    found: Cell<bool>,
    movement: Cell<Movement>,
    /// One bit each as in a mouse report.
    buttons: Cell<u8>,
    /// From the main loop, for a trackpad's glide: whether movement scrolls
    /// now, and whether scrolling is not bound to whole notches.
    scrolls: Cell<bool>,
    smooth: Cell<bool>,
    /// Whose settings it goes by. `None` until it is configured.
    pointer: RefCell<Option<Pointer>>,
}

impl MovementChannel {
    /// Take on the settings of `pointer`: its axes, and how it scrolls.
    pub fn configure(&self, pointer: &Pointer) {
        *self.pointer.borrow_mut() = Some(pointer.clone());
    }

    /// Hand over what came since the last time.
    pub fn hand_over<P: Pins, F: NorFlash>(&self, device: &mut Device<'_, P, F>) {
        if let Some(pointer) = self.pointer.borrow().as_ref() {
            self.scrolls.set(device.scrolls(pointer.scroll));
        }
        self.smooth.set(device.scrolls_smoothly());
        device.add_movement(self.motion(), self.buttons());
    }

    /// The movement since the last time, as the settings say.
    fn motion(&self) -> Option<Motion> {
        let movement = self.take();
        let pointer = self.pointer.borrow();
        motion_of(pointer.as_ref()?, movement)
    }

    pub fn set_found(&self, found: bool) {
        self.found.set(found);
    }

    /// It moved this far, in its own counts and axes.
    pub fn moved(&self, x: i32, y: i32) {
        self.add(Movement { x, y, scroll: false });
    }

    fn add(&self, later: Movement) {
        let mut movement = self.movement.get();
        movement.add(later);
        self.movement.set(movement);
    }

    fn set_buttons(&self, buttons: u8) {
        self.buttons.set(buttons);
    }

    /// Whether the attachment answers on its pins.
    pub fn found(&self) -> bool {
        self.found.get()
    }

    /// The movement since the last time.
    fn take(&self) -> Movement {
        self.movement.take()
    }

    /// The mouse buttons held now, one bit each as in a mouse report.
    pub fn buttons(&self) -> u8 {
        self.buttons.get()
    }
}

/// Reports of fingers that wait for [`GestureChannel::step`]. It takes them
/// every millisecond, and a chip has one about every ten, so this is plenty.
const WAITING: usize = 8;

/// The fingers a trackpad saw, and what they mean: see
/// [`crate::gesture`]. The movement and buttons go into its
/// [`MovementChannel`].
#[derive(Default)]
pub struct GestureChannel {
    found: Cell<bool>,
    /// Oldest first: a finger that lands and lifts within a millisecond is a
    /// tap.
    fingers: RefCell<Deque<Fingers, WAITING>>,
    gestures: RefCell<Gestures>,
}

impl GestureChannel {
    pub fn set_found(&self, found: bool) {
        if self.found.replace(found) && !found {
            // Nothing stays held while it is away.
            self.fingers.borrow_mut().clear();
            self.gestures.borrow_mut().reset();
        }
    }

    pub fn configure(&self, pointer: &Pointer) {
        self.gestures.borrow_mut().configure(pointer);
    }

    /// Call every millisecond. Puts into `movement` what the fingers did since
    /// the last call, or the glide after them, and the buttons they hold.
    pub fn step(&self, now: Millis, movement: &MovementChannel) {
        let mut gestures = self.gestures.borrow_mut();
        while let Some(fingers) = self.next() {
            gestures.add_fingers(fingers, now);
        }
        movement.set_found(self.found());
        movement.add(gestures.step(movement.scrolls.get(), movement.smooth.get(), now));
        movement.set_buttons(gestures.buttons(now));
    }

    /// The fingers on it now.
    pub fn fingers(&self, now: Fingers) {
        let mut fingers = self.fingers.borrow_mut();
        if let Some(last) = fingers.back_mut() {
            if let Some(joined) = last.joined(now) {
                *last = joined;
                return;
            }
        }
        if fingers.is_full() {
            fingers.pop_front();
        }
        let _ = fingers.push_back(now);
    }

    /// The oldest that was not taken yet.
    pub fn next(&self) -> Option<Fingers> {
        self.fingers.borrow_mut().pop_front()
    }

    pub fn found(&self) -> bool {
        self.found.get()
    }
}

/// What `movement` of a pointing device means with the settings of its
/// `pointer`. `None` if it did not move.
fn motion_of(pointer: &Pointer, movement: Movement) -> Option<Motion> {
    // The axes as the user sees them.
    let (x, y) = if pointer.swap_xy { (movement.y, movement.x) } else { (movement.x, movement.y) };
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
        fingers: movement.scroll,
        counts: pointer.scroll_counts,
    })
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

    #[test]
    fn a_trackpads_gestures_come_out_as_movement_and_buttons() {
        let pins = I2cPins { sda: 2, scl: 3 };
        let mut pointer = Pointer::new(PointerWiring::new(Chip::Iqs5xx, Bus::I2c(pins)));
        // A tap lets go of the button soon, if the settings arrive.
        pointer.settings.push(PointerSetting::TapDragMs(0)).unwrap();
        let (gestures, movement) = (GestureChannel::default(), MovementChannel::default());
        gestures.configure(&pointer);
        gestures.set_found(true);

        gestures.fingers(Fingers::One { x: 0, y: 0 });
        gestures.fingers(Fingers::Lifted);
        gestures.step(1000, &movement);
        assert_eq!(movement.buttons(), 0b001);
        assert!(movement.found());
        gestures.step(1100, &movement);
        assert_eq!(movement.buttons(), 0);

        // A trackpad that stops answering holds nothing.
        gestures.fingers(Fingers::One { x: 0, y: 0 });
        gestures.fingers(Fingers::Lifted);
        gestures.step(1200, &movement);
        assert_eq!(movement.buttons(), 0b001);
        gestures.set_found(false);
        gestures.step(1201, &movement);
        assert_eq!(movement.buttons(), 0);
        assert!(!movement.found());

        gestures.fingers(Fingers::One { x: 30, y: 0 });
        gestures.step(2000, &movement);
        assert_eq!(movement.take(), Movement { x: 30, y: 0, scroll: false });
    }

    #[test]
    fn movement_comes_out_as_the_settings_say() {
        let pins = I2cPins { sda: 2, scl: 3 };
        let wiring = PointerWiring::new(Chip::Cirque, Bus::I2c(pins));
        let channel = MovementChannel::default();
        channel.configure(&Pointer {
            swap_xy: true,
            invert_x: true,
            scroll: true,
            scroll_counts: 7,
            ..Pointer::new(wiring)
        });
        channel.moved(3, 5);
        let motion = Motion { x: -5, y: 3, scroll: true, fingers: false, counts: 7 };
        assert_eq!(channel.motion(), Some(motion));
        assert_eq!(channel.motion(), None);
    }
}
