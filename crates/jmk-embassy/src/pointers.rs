//! The pointing devices of the configuration: trackballs and trackpads.
//!
//! Each kind has a driver in a file of its own:
//! - trackballs
//!   - [`Pmw33xx`]
//! - trackpads
//!   - [`Cirque`]
//!   - [`Iqs5xx`]
//!
//! A new kind gets:
//! - its file
//! - a place in [`jmk_proto::Chip`]
//! - a line in [`Driver`], and in `create` and `run` of [`PointerAttachment`]
//!
//! What a device sees goes into its [`MovementChannel`], where the main loop
//! finds it: that of a trackball directly, the fingers on a trackpad through
//! its [`GestureChannel`].
//! `docs/internals.md` has a diagram, under "Attachments".

pub mod cirque;
pub mod iqs5xx;
pub mod pmw33xx;

use core::cell::{
    Cell,
    RefCell,
};
use core::future::Future;

use cirque::{
    Cirque,
    OnI2c,
    OnSpi,
};
use embassy_futures::select::{
    select,
    Either,
};
use embassy_time::{
    Instant,
    Timer,
};
use embedded_hal_async::i2c::I2c;
use embedded_storage::nor_flash::NorFlash;
use heapless::Deque;
use iqs5xx::Iqs5xx;
use jmk_core::Millis;
use jmk_device::gesture::{
    Fingers,
    Gestures,
    Movement,
};
use jmk_device::pointing::Roles;
use jmk_device::{
    Device,
    Pins,
};
use jmk_proto::{
    Bus,
    Chip,
    I2cPins,
    Pin,
    Pointer,
    PointerWiring,
    SpiPins,
    MAX_POINTERS,
};
use pmw33xx::Pmw33xx;

use crate::attachment::{
    Attachment,
    Category,
    Created,
};
use crate::buses::{
    Buses,
    OwnSpi,
    SharedI2c,
};
use crate::spi::{
    Mode,
    Spi,
};

/// A pointing device and how it is wired.
pub struct PointerAttachment<'a, P: PointerPort> {
    wiring: PointerWiring,
    driver: Driver<'a, P>,
}

/// Every kind of pointing device, and the bus it is on. A trackpad has the
/// gestures of its fingers beside it.
enum Driver<'a, P: PointerPort> {
    TrackballOnSpi(Pmw33xx<OwnSpi<P>>),
    CirqueOnSpi(Cirque<OnSpi<OwnSpi<P>>>, GestureChannel),
    CirqueOnI2c(Cirque<OnI2c<SharedI2c<'a, P>>>, GestureChannel),
    AzoteqOnI2c(Iqs5xx<SharedI2c<'a, P>>, GestureChannel),
    // NOTE: new driver added here (1 of 4)
}

// NOTE: it would be nice if we could simplify drivers so that they were each an Attachment
impl<'a, P: PointerPort> Attachment<'a, P> for PointerAttachment<'a, P> {
    type Settings = Pointer;
    type Channel = MovementChannel;

    fn create(pointer: &Pointer, buses: &'a Buses<P>) -> Created<Self> {
        let driver = match (pointer.wiring.chip, pointer.wiring.bus) {
            (Chip::Pmw33xx, Bus::Spi(pins)) => {
                Driver::TrackballOnSpi(Pmw33xx::new(buses.spi(pins, pmw33xx::MODE), pointer.cpi))
            }
            (Chip::Cirque, Bus::Spi(pins)) => {
                Driver::CirqueOnSpi(Cirque::new(OnSpi(buses.spi(pins, cirque::SPI_MODE))), GestureChannel::new(pointer))
            }
            (Chip::Cirque, Bus::I2c(I2cPins { sda, scl })) => match buses.i2c(sda, scl) {
                Ok(bus) => Driver::CirqueOnI2c(Cirque::new(OnI2c(bus)), GestureChannel::new(pointer)),
                Err(why) => return Created::Failed(why),
            },
            (Chip::Iqs5xx, Bus::I2c(I2cPins { sda, scl })) => match buses.i2c(sda, scl) {
                Ok(bus) => Driver::AzoteqOnI2c(Iqs5xx::new(bus), GestureChannel::new(pointer)),
                Err(why) => return Created::Failed(why),
            },
            // These chips do not talk these buses.
            (Chip::Pmw33xx, Bus::I2c(_)) | (Chip::Iqs5xx, Bus::Spi(_)) => return Created::NotMine,
            // NOTE: new driver added here (2 of 4)
        };
        Created::Device(Self { wiring: pointer.wiring, driver })
    }

    fn matches(&self, pointer: &Pointer) -> bool {
        self.wiring == pointer.wiring
    }

    fn configure(&self, pointer: &Pointer) {
        match &self.driver {
            Driver::TrackballOnSpi(trackball) => trackball.set_cpi(pointer.cpi),
            Driver::CirqueOnSpi(_, gestures) => gestures.configure(pointer),
            Driver::CirqueOnI2c(_, gestures) => gestures.configure(pointer),
            Driver::AzoteqOnI2c(_, gestures) => gestures.configure(pointer),
            // NOTE: new driver added here (3 of 4)
        }
    }

    async fn run(&self, channel: &MovementChannel) -> BusStuck {
        match &self.driver {
            Driver::TrackballOnSpi(trackball) => trackball.run(channel).await,
            Driver::CirqueOnSpi(trackpad, gestures) => gestures.run(trackpad.run(gestures), channel).await,
            Driver::CirqueOnI2c(trackpad, gestures) => gestures.run(trackpad.run(gestures), channel).await,
            Driver::AzoteqOnI2c(trackpad, gestures) => gestures.run(trackpad.run(gestures), channel).await,
            // NOTE: new driver added here (4 of 4)
        }
    }
}

/// The pointing devices that run.
pub type PointerAttachments<'a, P> = Category<'a, P, PointerAttachment<'a, P>, MAX_POINTERS>;

/// A device's bus stopped working in a way only opening it again fixes: a
/// transfer that never ends.
pub struct BusStuck;

/// What the port opens for the pointing devices. Dropping what it returns
/// lets the pins go again.
pub trait PointerPort {
    type SpiDevice: Spi;
    type I2c: I2c;
    /// The four wires of an SPI device, its clock run in `mode`.
    fn open_spi(&mut self, pins: SpiPins, mode: Mode) -> Self::SpiDevice;
    /// An I2C bus on these two pins, or none if the chip has no I2C block
    /// left that reaches both.
    fn open_i2c(&mut self, sda: Pin, scl: Pin) -> Option<Self::I2c>;
}

/// How a pointing device and the main loop exchange data: how far it moved and
/// which mouse buttons it holds. A trackball's driver fills it, or the
/// [`GestureChannel`] of a trackpad.
#[derive(Default)]
pub struct MovementChannel {
    found: Cell<bool>,
    movement: Cell<Movement>,
    /// One bit each as in a mouse report.
    buttons: Cell<u8>,
    /// From the main loop, for a trackpad's glide.
    roles: Cell<Roles>,
}

impl MovementChannel {
    /// Hand over what came since the last time, from the pointing device at
    /// `index` of the keyboard's list.
    pub(crate) fn hand_over<P: Pins, F: NorFlash>(&self, device: &mut Device<'_, P, F>, index: usize) {
        self.roles.set(device.roles());
        device.add_movement(index, self.take(), self.buttons());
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

    /// Whether the device answers on its pins.
    pub(crate) fn found(&self) -> bool {
        self.found.get()
    }

    /// The movement since the last time.
    fn take(&self) -> Movement {
        self.movement.take()
    }

    /// The mouse buttons held now.
    fn buttons(&self) -> u8 {
        self.buttons.get()
    }
}

/// Reports of fingers that wait for [`GestureChannel::run`]. It takes them every
/// millisecond, and a chip has one about every ten, so this is plenty.
const WAITING: usize = 8;

/// The fingers a trackpad saw, and what they mean: see
/// [`jmk_device::gesture`]. The movement and buttons go into its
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
    fn new(pointer: &Pointer) -> Self {
        let channel = Self::default();
        channel.configure(pointer);
        channel
    }

    /// Run the trackpad's `driver`, which reports the fingers here, and put
    /// what they mean into `movement`, for as long as the driver runs.
    async fn run(&self, driver: impl Future<Output = BusStuck>, movement: &MovementChannel) -> BusStuck {
        let gestures = async {
            loop {
                self.step(Instant::now().as_millis(), movement);
                Timer::after_millis(1).await;
            }
        };
        match select(driver, gestures).await {
            Either::First(stuck) => stuck,
            Either::Second(never) => never,
        }
    }

    pub fn set_found(&self, found: bool) {
        if self.found.replace(found) && !found {
            // Nothing stays held while it is away.
            self.fingers.borrow_mut().clear();
            self.gestures.borrow_mut().reset();
        }
    }

    fn configure(&self, pointer: &Pointer) {
        self.gestures.borrow_mut().configure(pointer);
    }

    /// Call every millisecond. Puts into `movement` what the fingers did since
    /// the last call, or the glide after them, and the buttons they hold.
    fn step(&self, now: Millis, movement: &MovementChannel) {
        let mut gestures = self.gestures.borrow_mut();
        while let Some(fingers) = self.next() {
            gestures.add_fingers(fingers, now);
        }
        movement.set_found(self.found());
        movement.add(gestures.step(movement.roles.get(), now));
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
    pub(crate) fn next(&self) -> Option<Fingers> {
        self.fingers.borrow_mut().pop_front()
    }

    pub(crate) fn found(&self) -> bool {
        self.found.get()
    }
}

#[cfg(test)]
mod tests {
    use jmk_proto::PointerSetting;

    use super::*;

    #[test]
    fn a_trackpads_gestures_come_out_as_movement_and_buttons() {
        let pins = I2cPins { sda: 2, scl: 3 };
        let mut pointer = Pointer::new(PointerWiring::new(Chip::Iqs5xx, Bus::I2c(pins)));
        // A tap clicks at once, if the settings arrive.
        pointer.settings.push(PointerSetting::TapDragMs(0)).unwrap();
        let (gestures, movement) = (GestureChannel::new(&pointer), MovementChannel::default());
        gestures.set_found(true);

        gestures.fingers(Fingers::One { x: 0, y: 0 });
        gestures.fingers(Fingers::Lifted);
        gestures.step(1000, &movement);
        assert_eq!(movement.buttons(), 0b001);
        assert!(movement.found());

        // A trackpad that stops answering holds nothing.
        gestures.set_found(false);
        gestures.step(1001, &movement);
        assert_eq!(movement.buttons(), 0);
        assert!(!movement.found());

        gestures.fingers(Fingers::One { x: 30, y: 0 });
        gestures.step(2000, &movement);
        assert_eq!(movement.take(), Movement { x: 30, y: 0, scroll: false });
    }
}
