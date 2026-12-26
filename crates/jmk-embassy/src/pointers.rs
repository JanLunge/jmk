//! The pointing devices of the configuration, trackballs and trackpads, and
//! the task that runs them, along with the display, which may share an I2C
//! bus with a trackpad.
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
//! - a line in [`Driver`], and in `create` and `run` of [`PointingDevice`]
//!
//! What a device sees goes into its [`Report`], where the main loop finds it:
//! see [`Reports`]. `docs/internals.md` has a diagram, under "Trackballs and
//! trackpads".

use core::cell::{
    Cell,
    Ref,
    RefCell,
};

use embassy_futures::select::{
    select,
    select3,
    Either,
    Either3,
};
use embassy_sync::blocking_mutex::raw::NoopRawMutex;
use embassy_sync::signal::Signal;
use embassy_time::Timer;
use embedded_hal_async::i2c::I2c;
use embedded_storage::nor_flash::NorFlash;
use heapless::Deque;
use jmk_core::Millis;
use jmk_device::gesture::{
    Fingers,
    Movement,
};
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

use crate::attached::{
    AttachedDevice,
    Category,
    Created,
};
use crate::buses::{
    Buses,
    OwnSpi,
    SharedI2c,
};
use crate::cirque::{
    self,
    Cirque,
    OnI2c,
    OnSpi,
};
use crate::display::Oled;
use crate::iqs5xx::Iqs5xx;
use crate::pmw33xx::{
    self,
    Pmw33xx,
};
use crate::spi::{
    Mode,
    Spi,
};
use crate::wiring::{
    Parts,
    Wiring,
};

/// A pointing device and how it is wired.
pub struct PointingDevice<'a, P: PointerPort> {
    wiring: PointerWiring,
    driver: Driver<'a, P>,
}

/// Every kind of pointing device, and the bus it is on.
enum Driver<'a, P: PointerPort> {
    TrackballOnSpi(Pmw33xx<OwnSpi<P>>),
    CirqueOnSpi(Cirque<OnSpi<OwnSpi<P>>>),
    CirqueOnI2c(Cirque<OnI2c<SharedI2c<'a, P>>>),
    AzoteqOnI2c(Iqs5xx<SharedI2c<'a, P>>),
    // NOTE: new driver added here (1 of 4)
}

impl<'a, P: PointerPort> AttachedDevice<'a, P> for PointingDevice<'a, P> {
    type Settings = Pointer;
    type Channel = Report;

    fn create(pointer: &Pointer, buses: &'a Buses<P>) -> Created<Self> {
        let driver = match (pointer.wiring.chip, pointer.wiring.bus) {
            (Chip::Pmw33xx, Bus::Spi(pins)) => {
                Driver::TrackballOnSpi(Pmw33xx::new(buses.spi(pins, pmw33xx::MODE), pointer.cpi))
            }
            (Chip::Cirque, Bus::Spi(pins)) => {
                Driver::CirqueOnSpi(Cirque::new(OnSpi(buses.spi(pins, cirque::SPI_MODE))))
            }
            (Chip::Cirque, Bus::I2c(I2cPins { sda, scl })) => match buses.i2c(sda, scl) {
                Ok(bus) => Driver::CirqueOnI2c(Cirque::new(OnI2c(bus))),
                Err(why) => return Created::Failed(why),
            },
            (Chip::Iqs5xx, Bus::I2c(I2cPins { sda, scl })) => match buses.i2c(sda, scl) {
                Ok(bus) => Driver::AzoteqOnI2c(Iqs5xx::new(bus)),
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
        // Only a trackball's chip has settings of its own.
        if let Driver::TrackballOnSpi(trackball) = &self.driver {
            trackball.set_cpi(pointer.cpi);
        }
        // NOTE: new driver added here (3 of 4)
    }

    async fn run(&self, report: &Report) -> BusStuck {
        match &self.driver {
            Driver::TrackballOnSpi(trackball) => trackball.run(&report.movement).await,
            Driver::CirqueOnSpi(trackpad) => trackpad.run(&report.gestures).await,
            Driver::CirqueOnI2c(trackpad) => trackpad.run(&report.gestures).await,
            Driver::AzoteqOnI2c(trackpad) => trackpad.run(&report.gestures).await,
            // NOTE: new driver added here (4 of 4)
        }
    }
}

/// The pointing devices that run.
pub type PointingDevices<'a, P> = Category<'a, P, PointingDevice<'a, P>, MAX_POINTERS>;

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

/// What a pointing device has for the main loop. It uses one of the two, and
/// the other stays empty.
// FIXME: Collapse gestures down, see `Gesture management is collapsed`
#[derive(Default)]
pub struct Report {
    movement: MovementReport,
    gestures: GestureReport,
}

impl Report {
    /// Whether the device answers on its pins.
    pub(crate) fn found(&self) -> bool {
        self.movement.found() || self.gestures.found()
    }

    /// Hand over what came since the last time, from the pointing device at
    /// `index` of the keyboard's list.
    pub(crate) fn hand_over<P: Pins, F: NorFlash>(&self, keyboard: &mut Device<'_, P, F>, index: usize, now: Millis) {
        keyboard.add_movement(index, self.movement.take());
        while let Some(fingers) = self.gestures.next() {
            keyboard.add_fingers(index, fingers, now);
        }
    }
}

/// How far a device moved that knows no fingers, such as a trackball.
#[derive(Default)]
pub struct MovementReport {
    found: Cell<bool>,
    movement: Cell<Movement>,
}

impl MovementReport {
    pub fn set_found(&self, found: bool) {
        self.found.set(found);
    }

    /// It moved this far, in its own counts and axes.
    pub fn moved(&self, x: i32, y: i32) {
        let mut movement = self.movement.get();
        movement.add(Movement { x, y, scroll: false });
        self.movement.set(movement);
    }

    fn found(&self) -> bool {
        self.found.get()
    }

    /// The movement since the last time.
    fn take(&self) -> Movement {
        self.movement.take()
    }
}

/// Reports of fingers that wait for the main loop. It takes them every
/// millisecond, and a chip has one about every ten, so this is plenty.
const WAITING: usize = 8;

/// The fingers a trackpad saw. What they mean is worked out by the keyboard:
/// see [`jmk_device::gesture`].
#[derive(Default)]
pub struct GestureReport {
    found: Cell<bool>,
    /// Oldest first: a finger that lands and lifts before the main loop
    /// looks is a tap.
    fingers: RefCell<Deque<Fingers, WAITING>>,
}

impl GestureReport {
    pub fn set_found(&self, found: bool) {
        self.found.set(found);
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

    /// The oldest that the main loop has not taken yet.
    pub(crate) fn next(&self) -> Option<Fingers> {
        self.fingers.borrow_mut().pop_front()
    }

    pub(crate) fn found(&self) -> bool {
        self.found.get()
    }
}

/// Where the main loop finds the reports of the pointing devices. A port that
/// runs none gives it `()`.
pub trait Reports {
    /// The report of the device this pointer is, if it runs.
    fn report_for(&self, pointer: &Pointer) -> Option<Ref<'_, Report>>;
}

impl<P: PointerPort> Reports for PointingDevices<'_, P> {
    fn report_for(&self, pointer: &Pointer) -> Option<Ref<'_, Report>> {
        self.channel_for(pointer)
    }
}

impl Reports for () {
    fn report_for(&self, _: &Pointer) -> Option<Ref<'_, Report>> {
        None
    }
}

/// Run the pointing devices and the display of the configuration, forever.
pub async fn run<'a, P: PointerPort>(wiring: &Wiring, buses: &'a Buses<P>, devices: &PointingDevices<'a, P>) -> ! {
    let stuck = Signal::new();
    let opened_again = Signal::new();
    let driving = drive(devices, &stuck, &opened_again);
    match select(driving, follow(wiring, buses, devices, &stuck, &opened_again)).await {
        Either::First(never) | Either::Second(never) => never,
    }
}

type Told = Signal<NoopRawMutex, ()>;

/// Run the pointing devices. After a stuck bus they wait until the buses
/// were opened again.
async fn drive<'a, P: PointerPort>(devices: &PointingDevices<'a, P>, stuck: &Told, opened_again: &Told) -> ! {
    loop {
        let BusStuck = devices.run().await;
        opened_again.reset();
        stuck.signal(());
        opened_again.wait().await;
    }
}

/// Keep what runs the same as what is configured.
async fn follow<'a, P: PointerPort>(
    wiring: &Wiring,
    buses: &'a Buses<P>,
    devices: &PointingDevices<'a, P>,
    stuck: &Told,
    opened_again: &Told,
) -> ! {
    let mut parts = wiring.parts().await;
    loop {
        devices.clear_removed(&parts.pointers).await;
        buses.close_unused();
        wiring.set_pins_freed();
        devices.ensure_configured(&parts.pointers);
        // The display is set up afresh each time. It is dropped, and its bus
        // let go, before the next time.
        match select3(run_display(&parts, buses, wiring), stuck.wait(), wiring.parts()).await {
            Either3::First(BusStuck) | Either3::Second(()) => {
                log::warn!("a bus is stuck: opening the buses again");
                devices.clear_removed(&[]).await;
                buses.close_unused();
                // A new list meanwhile waits in `wiring` until it is asked for.
                Timer::after_secs(1).await;
                stuck.reset();
                opened_again.signal(());
            }
            Either3::Third(new) => parts = new,
        }
    }
}

/// Run the display, or nothing without one or when its bus could not be
/// opened.
async fn run_display<P: PointerPort>(parts: &Parts, buses: &Buses<P>, wiring: &Wiring) -> BusStuck {
    wiring.set_display_found(false);
    if let Some((display, (sda, scl))) = parts.display.as_ref().and_then(|display| Some((display, display.i2c()?))) {
        match buses.i2c(sda, scl) {
            Ok(bus) => return Oled::new(bus, display).run(wiring).await,
            Err(why) => log::warn!("display: {why}"),
        }
    }
    core::future::pending().await
}
