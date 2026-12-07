//! Runs every pointing device of the configuration: trackballs and
//! trackpads, each with its own driver, side by side, and the display, which
//! may share an I2C bus with a trackpad.
//!
//! Every kind of pointing device is a [`PointingDevice`]: a struct in a file
//! of its own that holds its bus and settings, and runs by reading the bus
//! and handing what it reads to its [`Report`]. [`Pmw33xx`] is a trackball,
//! [`Cirque`] a trackpad. A new kind gets its file, a place in
//! [`jmk_proto::Chip`], and a line in each `match` below for each bus it
//! talks over.
//!
//! I2C buses are opened when the first device on their two pins needs one,
//! and shared by every other device on the same pins; each transfer takes
//! the bus for itself, so the devices take turns. When the configuration
//! changes, every driver and bus is dropped, which lets their pins go, and
//! all of it is set up again from the new list. The same happens when a
//! driver finds its bus stuck: opening a bus again is what frees it.

use embassy_embedded_hal::shared_bus::asynch::i2c::I2cDevice;
use embassy_futures::select::{
    select,
    select_array,
    Either,
};
use embassy_sync::blocking_mutex::raw::NoopRawMutex;
use embassy_sync::mutex::Mutex;
use embassy_time::Timer;
use embedded_hal_async::i2c::I2c;
use heapless::Vec;
use jmk_device::tap::TapConfig;
use jmk_proto::{
    Bus,
    Chip,
    DisplayConfig,
    I2cPins,
    Pin,
    SpiPins,
    MAX_POINTERS,
};

use crate::cirque::{
    self,
    Cirque,
    OnI2c,
    OnSpi,
};
use crate::iqs5xx::Iqs5xx;
use crate::display::Oled;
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
    Report,
    Wiring,
};

/// What every pointing device does: read its bus, and hand what it reads
/// to `report`, for as long as the bus works.
// Only one thread runs the keyboard, so `run` need not promise its future
// can move between threads (`Send`), which the lint asks a public trait to
// say.
#[allow(async_fn_in_trait)]
pub trait PointingDevice {
    async fn run(&mut self, report: Report<'_>) -> BusStuck;
}

/// A driver's bus stopped working in a way only opening it again fixes: a
/// transfer that never ends.
pub struct BusStuck;

/// One pointing device of any kind, with `S` an SPI device and `B` an I2C
/// bus.
///
/// Without a heap there is no list of "any `PointingDevice`" as in other
/// languages: each kind is listed here, and the `match` in `run` hands over
/// to it.
enum Driver<S, B> {
    Pmw33xx(Pmw33xx<S>),
    CirqueI2c(Cirque<OnI2c<B>>),
    CirqueSpi(Cirque<OnSpi<S>>),
    Iqs5xx(Iqs5xx<B>),
}

impl<S: Spi, B: I2c> PointingDevice for Driver<S, B> {
    async fn run(&mut self, report: Report<'_>) -> BusStuck {
        match self {
            Driver::Pmw33xx(ball) => ball.run(report).await,
            Driver::CirqueI2c(pad) => pad.run(report).await,
            Driver::CirqueSpi(pad) => pad.run(report).await,
            Driver::Iqs5xx(pad) => pad.run(report).await,
        }
    }
}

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

/// Run the pointing devices and the display of the configuration, forever.
pub async fn run(wiring: &Wiring, port: &mut impl PointerPort) -> ! {
    let mut parts = wiring.parts().await;
    loop {
        // Ends with a new list, or with a stuck bus. Dropping the drivers and
        // buses lets the old pins go at once.
        match select(drive_all(wiring, port, &parts), wiring.parts()).await {
            Either::First(BusStuck) => {
                log::warn!("a bus is stuck: opening the buses again");
                // A new list meanwhile waits in `wiring` until it is asked for.
                Timer::after_secs(1).await;
            }
            Either::Second(new) => parts = new,
        }
    }
}

/// One I2C bus and the two pins it is on.
type I2cBus<P> = ((Pin, Pin), Mutex<NoopRawMutex, <P as PointerPort>::I2c>);

/// Ends when a driver finds its bus stuck.
async fn drive_all<P: PointerPort>(wiring: &Wiring, port: &mut P, parts: &Parts) -> BusStuck {
    let pointers = &parts.pointers;
    wiring.forget_reports();
    wiring.set_display_found(false);
    // The I2C buses first: the devices on them borrow them.
    let mut buses: Vec<I2cBus<P>, { MAX_POINTERS + 1 }> = Vec::new();
    let display_bus = parts.display.as_ref().and_then(DisplayConfig::i2c);
    for (sda, scl) in pointers.iter().filter_map(|pointer| pointer.wiring.i2c()).chain(display_bus) {
        if buses.iter().any(|(pins, _)| *pins == (sda, scl)) {
            continue;
        }
        match port.open_i2c(sda, scl) {
            Some(bus) => {
                let _ = buses.push(((sda, scl), Mutex::new(bus)));
            }
            None => log::warn!("no I2C block reaches SDA {sda} and SCL {scl}"),
        }
    }
    let shared =
        |sda: Pin, scl: Pin| buses.iter().find(|(pins, _)| *pins == (sda, scl)).map(|(_, bus)| I2cDevice::new(bus));
    let mut drivers: [Option<Driver<P::SpiDevice, _>>; MAX_POINTERS] = core::array::from_fn(|index| {
        let pointer = pointers.get(index)?;
        // A chip on a bus it does not talk over was refused with the configuration.
        match (pointer.wiring.chip, pointer.wiring.bus) {
            (Chip::Pmw33xx, Bus::Spi(pins)) => {
                Some(Driver::Pmw33xx(Pmw33xx::new(port.open_spi(pins, pmw33xx::MODE), pointer.cpi)))
            }
            (Chip::Cirque, Bus::I2c(I2cPins { sda, scl })) => {
                Some(Driver::CirqueI2c(Cirque::new(OnI2c(shared(sda, scl)?), TapConfig::of(pointer))))
            }
            (Chip::Cirque, Bus::Spi(pins)) => {
                let spi = OnSpi(port.open_spi(pins, cirque::SPI_MODE));
                Some(Driver::CirqueSpi(Cirque::new(spi, TapConfig::of(pointer))))
            }
            (Chip::Iqs5xx, Bus::I2c(I2cPins { sda, scl })) => {
                Some(Driver::Iqs5xx(Iqs5xx::new(shared(sda, scl)?, TapConfig::of(pointer))))
            }
            (Chip::Pmw33xx, Bus::I2c(_)) | (Chip::Iqs5xx, Bus::Spi(_)) => None,
        }
    });
    let runs: [_; MAX_POINTERS] = core::array::from_fn(|index| run_one(drivers[index].take(), wiring.report(index)));
    let display =
        parts.display.as_ref().and_then(|display| {
        let (sda, scl) = display.i2c()?;
        Some(Oled::new(shared(sda, scl)?, display))
    });
    match select(select_array(runs), run_display(display, wiring)).await {
        Either::First((stuck, _)) | Either::Second(stuck) => stuck,
    }
}

/// Run the display, or nothing without one or when its bus could not be
/// opened.
async fn run_display(display: Option<Oled<impl I2c>>, wiring: &Wiring) -> BusStuck {
    match display {
        Some(mut display) => display.run(wiring).await,
        None => core::future::pending().await,
    }
}

/// Run one pointing device, or nothing for an empty place in the list or a
/// device whose bus could not be opened.
async fn run_one(driver: Option<impl PointingDevice>, report: Report<'_>) -> BusStuck {
    match driver {
        Some(mut driver) => driver.run(report).await,
        None => core::future::pending().await,
    }
}
