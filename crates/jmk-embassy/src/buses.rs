//! The buses the attached devices talk over. A device asks for the pins it
//! is wired to: an SPI device gets four of its own, and an I2C bus is shared
//! by every device on its two pins. See [`crate::attached`].
//!
//! A device can be stopped in the middle of a transfer, which may leave its
//! I2C bus stuck. The bus is then opened again before the next transfer, so
//! the other devices on it do not notice.

use core::cell::{
    Cell,
    RefCell,
};
use core::fmt;

use embassy_sync::blocking_mutex::raw::NoopRawMutex;
use embassy_sync::mutex::Mutex;
use embedded_hal_async::i2c::{
    Error,
    ErrorKind,
    ErrorType,
    I2c,
    Operation,
};
use jmk_proto::{
    Pin,
    SpiPins,
    MAX_POINTERS,
};

use crate::pointers::PointerPort;
use crate::spi::{
    Mode,
    Spi,
};

/// Every pointing device and the display on a bus of its own.
const MAX_BUSES: usize = MAX_POINTERS + 1;

pub struct Buses<P: PointerPort> {
    port: RefCell<P>,
    i2c: [I2cBus<P::I2c>; MAX_BUSES],
}

/// Room for one I2C bus.
struct I2cBus<B> {
    /// Its data and clock pin; `None` while no bus is open here.
    pins: Cell<Option<(Pin, Pin)>>,
    /// How many devices have it.
    users: Cell<usize>,
    /// Whether a transfer began and did not end. The next one sees this only
    /// if it was cut off: until then the bus is locked.
    unfinished: Cell<bool>,
    /// Locked during each transfer, so that the devices take turns.
    bus: Mutex<NoopRawMutex, Option<B>>,
}

impl<B> I2cBus<B> {
    fn new() -> Self {
        Self { pins: Cell::new(None), users: Cell::new(0), unfinished: Cell::new(false), bus: Mutex::new(None) }
    }
}

impl<P: PointerPort> Buses<P> {
    pub fn new(port: P) -> Self {
        Self { port: RefCell::new(port), i2c: core::array::from_fn(|_| I2cBus::new()) }
    }

    /// The four wires of an SPI device. Dropping it lets the pins go.
    pub fn spi(&self, pins: SpiPins, mode: Mode) -> OwnSpi<P> {
        OwnSpi(self.port.borrow_mut().open_spi(pins, mode))
    }

    /// The I2C bus on these two pins, opened if no device has it yet.
    pub fn i2c(&self, sda: Pin, scl: Pin) -> Result<SharedI2c<'_, P>, NoBus> {
        let pins = Some((sda, scl));
        if let Some(open) = self.i2c.iter().find(|bus| bus.pins.get() == pins) {
            return Ok(SharedI2c::new(self, open));
        }
        let no_bus = NoBus { sda, scl };
        let room = self.i2c.iter().find(|bus| bus.pins.get().is_none()).ok_or(no_bus)?;
        // Nobody has a bus that is not open.
        let mut bus = room.bus.try_lock().map_err(|_| no_bus)?;
        *bus = Some(self.port.borrow_mut().open_i2c(sda, scl).ok_or(no_bus)?);
        room.pins.set(pins);
        Ok(SharedI2c::new(self, room))
    }

    /// Close the I2C buses that no device has any more, which lets their
    /// pins go.
    pub fn close_unused(&self) {
        for bus in self.i2c.iter().filter(|bus| bus.users.get() == 0) {
            if let Ok(mut open) = bus.bus.try_lock() {
                *open = None;
                bus.pins.set(None);
                bus.unfinished.set(false);
            }
        }
    }
}

/// The chip has no I2C block left that reaches both pins.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NoBus {
    pub sda: Pin,
    pub scl: Pin,
}

impl fmt::Display for NoBus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "no I2C block reaches SDA {} and SCL {}", self.sda, self.scl)
    }
}

/// SPI on four pins that only one device uses. SPI devices could share all
/// but their chip select, which the firmware does not support yet.
pub struct OwnSpi<P: PointerPort>(P::SpiDevice);

impl<P: PointerPort> Spi for OwnSpi<P> {
    fn select(&mut self, on: bool) {
        self.0.select(on);
    }

    fn exchange(&mut self, byte: u8) -> u8 {
        self.0.exchange(byte)
    }
}

/// One device's share of an I2C bus.
pub struct SharedI2c<'a, P: PointerPort> {
    buses: &'a Buses<P>,
    shared: &'a I2cBus<P::I2c>,
}

impl<'a, P: PointerPort> SharedI2c<'a, P> {
    fn new(buses: &'a Buses<P>, shared: &'a I2cBus<P::I2c>) -> Self {
        shared.users.set(shared.users.get() + 1);
        Self { buses, shared }
    }

    /// Close the bus and open it again, which frees it if it is stuck.
    fn reopen(&self, bus: &mut Option<P::I2c>) {
        // Closed first: the pins and the I2C block can be taken only once.
        *bus = None;
        if let Some((sda, scl)) = self.shared.pins.get() {
            *bus = self.buses.port.borrow_mut().open_i2c(sda, scl);
        }
    }
}

impl<P: PointerPort> Drop for SharedI2c<'_, P> {
    fn drop(&mut self) {
        self.shared.users.set(self.shared.users.get() - 1);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SharedError<E> {
    Bus(E),
    /// The bus could not be opened again.
    Closed,
}

impl<E: Error> Error for SharedError<E> {
    fn kind(&self) -> ErrorKind {
        match self {
            SharedError::Bus(error) => error.kind(),
            SharedError::Closed => ErrorKind::Other,
        }
    }
}

impl<P: PointerPort> ErrorType for SharedI2c<'_, P> {
    type Error = SharedError<<P::I2c as ErrorType>::Error>;
}

impl<P: PointerPort> I2c for SharedI2c<'_, P> {
    async fn transaction(&mut self, address: u8, operations: &mut [Operation<'_>]) -> Result<(), Self::Error> {
        let mut bus = self.shared.bus.lock().await;
        if self.shared.unfinished.get() {
            self.reopen(&mut bus);
        }
        let bus = bus.as_mut().ok_or(SharedError::Closed)?;
        self.shared.unfinished.set(true);
        let result = bus.transaction(address, operations).await;
        // Not reached if the transfer is cut off.
        self.shared.unfinished.set(false);
        result.map_err(SharedError::Bus)
    }
}
