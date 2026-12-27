//! The buses the attachments talk over. A device asks for the pins it
//! is wired to: an SPI device gets four of its own, and an I2C bus is shared
//! by every device on its two pins. See [`crate::attachment`].
//!
//! A device can be stopped in the middle of a transfer, which may leave its
//! I2C bus stuck. The bus is then opened again before the next transfer, so
//! the other devices on it do not notice.

use core::cell::{
    Cell,
    RefCell,
};
use core::fmt;

use embassy_futures::yield_now;
use embassy_sync::blocking_mutex::raw::NoopRawMutex;
use embassy_sync::mutex::Mutex;
use embassy_time::{
    with_timeout,
    Duration,
    Timer,
};
use embedded_hal_async::i2c::{
    Error,
    ErrorKind,
    ErrorType,
    I2c,
    Operation,
};
use heapless::Vec;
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

/// An Azoteq trackpad now and then does not answer although it is there, so
/// an address is asked this many times, with a pause between.
const ASK_TRIES: usize = 5;
const ASK_PAUSE: Duration = Duration::from_millis(3);
/// Longest wait for one answer, the turns of the other attachments included.
const ASK_TIMEOUT: Duration = Duration::from_millis(100);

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

    /// The data and clock pins of the I2C buses that attachments have.
    pub fn i2c_in_use(&self) -> Vec<(Pin, Pin), MAX_BUSES> {
        self.i2c.iter().filter(|bus| bus.users.get() != 0).filter_map(|bus| bus.pins.get()).collect()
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

    /// Whether an attachment answers at this address.
    pub async fn answers(&mut self, address: u8) -> bool {
        for _ in 0..ASK_TRIES {
            let mut byte = [0u8];
            if let Ok(Ok(())) = with_timeout(ASK_TIMEOUT, self.read(address, &mut byte)).await {
                return true;
            }
            Timer::after(ASK_PAUSE).await;
        }
        false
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
        let mut shared = self.shared.bus.lock().await;
        if self.shared.unfinished.get() {
            self.reopen(&mut shared);
        }
        let bus = shared.as_mut().ok_or(SharedError::Closed)?;
        self.shared.unfinished.set(true);
        let result = bus.transaction(address, operations).await;
        // Not reached if the transfer is cut off.
        self.shared.unfinished.set(false);
        // Whoever waits for the bus goes next, however soon this device wants
        // it again.
        drop(shared);
        yield_now().await;
        result.map_err(SharedError::Bus)
    }
}

#[cfg(test)]
mod tests {
    use embassy_futures::block_on;
    use embassy_futures::select::select3;
    use embassy_time::Timer;

    use super::*;

    /// Opens I2C buses on which every transfer takes a while.
    struct Slow;

    struct NoSpi;

    impl Spi for NoSpi {
        fn select(&mut self, _: bool) {}
        fn exchange(&mut self, _: u8) -> u8 {
            0
        }
    }

    impl ErrorType for Slow {
        type Error = ErrorKind;
    }

    impl I2c for Slow {
        async fn transaction(&mut self, _: u8, _: &mut [Operation<'_>]) -> Result<(), ErrorKind> {
            Timer::after_millis(1).await;
            Ok(())
        }
    }

    impl PointerPort for Slow {
        type SpiDevice = NoSpi;
        type I2c = Slow;
        fn open_spi(&mut self, _: SpiPins, _: Mode) -> NoSpi {
            unreachable!("only I2C is shared")
        }
        fn open_i2c(&mut self, _: Pin, _: Pin) -> Option<Slow> {
            Some(Slow)
        }
    }

    async fn keep_busy(mut bus: SharedI2c<'_, Slow>, turns: &Cell<u32>) {
        loop {
            bus.write(0x3C, &[0]).await.unwrap();
            turns.set(turns.get() + 1);
        }
    }

    /// A trackpad that is always behind and a display that sends a picture
    /// used to keep the bus to themselves.
    #[test]
    fn two_busy_devices_on_a_bus_take_turns() {
        let buses = Buses::new(Slow);
        let (Ok(first), Ok(second)) = (buses.i2c(2, 3), buses.i2c(2, 3)) else { panic!("no bus") };
        let turns = [Cell::new(0), Cell::new(0)];
        block_on(select3(keep_busy(first, &turns[0]), keep_busy(second, &turns[1]), Timer::after_millis(50)));
        let [first, second] = turns.map(|turns| turns.get());
        assert!(first > 5 && first.abs_diff(second) <= 1, "{first} and {second} turns");
    }
}
