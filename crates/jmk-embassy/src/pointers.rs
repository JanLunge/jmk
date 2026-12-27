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
//! What an attachment sees goes into its [`MovementChannel`], where the main loop
//! finds it: that of a trackball directly, the fingers on a trackpad through
//! its [`GestureChannel`].
//! `docs/internals.md` has a diagram, under "Attachments".

pub mod cirque;
pub mod iqs5xx;
pub mod pmw33xx;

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
use iqs5xx::Iqs5xx;
use jmk_device::channels::{
    GestureChannel,
    MovementChannel,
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
                Driver::CirqueOnSpi(Cirque::new(OnSpi(buses.spi(pins, cirque::SPI_MODE))), GestureChannel::default())
            }
            (Chip::Cirque, Bus::I2c(I2cPins { sda, scl })) => match buses.i2c(sda, scl) {
                Ok(bus) => Driver::CirqueOnI2c(Cirque::new(OnI2c(bus)), GestureChannel::default()),
                Err(why) => return Created::Failed(why),
            },
            (Chip::Iqs5xx, Bus::I2c(I2cPins { sda, scl })) => match buses.i2c(sda, scl) {
                Ok(bus) => Driver::AzoteqOnI2c(Iqs5xx::new(bus), GestureChannel::default()),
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

    fn configure(&self, pointer: &Pointer, channel: &MovementChannel) {
        channel.configure(pointer);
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
            Driver::CirqueOnSpi(trackpad, gestures) => run_gestures(trackpad.run(gestures), gestures, channel).await,
            Driver::CirqueOnI2c(trackpad, gestures) => run_gestures(trackpad.run(gestures), gestures, channel).await,
            Driver::AzoteqOnI2c(trackpad, gestures) => run_gestures(trackpad.run(gestures), gestures, channel).await,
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

/// Run a trackpad's `driver`, which reports the fingers to `gestures`, and put
/// what they mean into `movement`, for as long as the driver runs.
async fn run_gestures(
    driver: impl Future<Output = BusStuck>,
    gestures: &GestureChannel,
    movement: &MovementChannel,
) -> BusStuck {
    let running = async {
        loop {
            gestures.step(Instant::now().as_millis(), movement);
            Timer::after_millis(1).await;
        }
    };
    match select(driver, running).await {
        Either::First(stuck) => stuck,
        Either::Second(never) => never,
    }
}
