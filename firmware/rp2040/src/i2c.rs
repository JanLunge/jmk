//! I2C buses for the pointing devices, on whichever pins the configuration
//! names, and the port's side of [`jmk_embassy::pointers`].
//!
//! The chip has two I2C blocks, and each reaches its own pins: I2C0 has its
//! data line (SDA) on GPIO 0, 4, 8 … and its clock (SCL) on 1, 5, 9 …; I2C1
//! has SDA on 2, 6, 10 … and SCL on 3, 7, 11 …. Two pins are a bus when
//! one block reaches both, and each block runs one bus at a time.

use core::sync::atomic::{
    AtomicBool,
    Ordering,
};

use embassy_rp::gpio::{
    AnyPin,
    Flex,
    Pull,
};
use embassy_rp::i2c::{
    self,
    Async,
    Config,
    I2c,
};
use embassy_rp::peripherals::{
    self,
    I2C0,
    I2C1,
};
use embassy_rp::Peri;
use embedded_hal_async::i2c::{
    ErrorType,
    Operation,
};
use jmk_embassy::pointers::PointerPort;
use jmk_embassy::spi::Mode;
use jmk_proto::{
    Pin,
    SensorWiring,
};

use crate::Irqs;

/// What the pointing devices get from this chip.
pub struct Pointers;

impl PointerPort for Pointers {
    type SpiDevice = crate::spi::Bus;
    type I2c = Bus;

    fn open_spi(&mut self, wiring: SensorWiring, mode: Mode) -> crate::spi::Bus {
        crate::spi::open(wiring, mode)
    }

    fn open_i2c(&mut self, sda: Pin, scl: Pin) -> Option<Bus> {
        Bus::open(sda, scl)
    }
}

/// Whether each block runs a bus now.
static IN_USE: [AtomicBool; 2] = [AtomicBool::new(false), AtomicBool::new(false)];

/// An I2C bus on two pins. Dropping it lets the block and the pins go.
pub struct Bus {
    block: Block,
    sda: Pin,
    scl: Pin,
}

enum Block {
    Zero(I2c<'static, I2C0, Async>),
    One(I2c<'static, I2C1, Async>),
}

impl Bus {
    /// A bus on these pins, if a block reaches both and is free.
    fn open(sda: Pin, scl: Pin) -> Option<Self> {
        let number = match (sda % 4, scl % 4) {
            (0, 1) => 0,
            (2, 3) => 1,
            _ => return None,
        };
        // Only the pointing devices' task opens buses, so nothing comes in
        // between (and the RP2040 has no atomic swap).
        if IN_USE[number].load(Ordering::Relaxed) {
            return None;
        }
        IN_USE[number].store(true, Ordering::Relaxed);
        free_the_lines(sda, scl);
        // SAFETY: a block is only taken while IN_USE says it is free, and the
        // keyboard logic refuses a configuration that uses a pointing
        // device's pins for anything else.
        let block = match number {
            0 => i2c0(unsafe { I2C0::steal() }, sda, scl).map(Block::Zero),
            _ => i2c1(unsafe { I2C1::steal() }, sda, scl).map(Block::One),
        };
        let Some(block) = block else {
            IN_USE[number].store(false, Ordering::Relaxed);
            return None;
        };
        Some(Bus { block, sda, scl })
    }
}

impl Drop for Bus {
    fn drop(&mut self) {
        let number = match self.block {
            Block::Zero(_) => 0,
            Block::One(_) => 1,
        };
        // Embassy's I2C leaves its pins on the block: hand them back to
        // plain GPIO, which a dropped `Flex` leaves disconnected.
        for pin in [self.sda, self.scl] {
            // SAFETY: these pins were this bus's, and nothing else uses them
            // until the main loop hands them on.
            drop(Flex::new(unsafe { AnyPin::steal(pin) }));
        }
        IN_USE[number].store(false, Ordering::Relaxed);
    }
}

impl ErrorType for Bus {
    type Error = i2c::Error;
}

impl embedded_hal_async::i2c::I2c for Bus {
    async fn transaction(&mut self, address: u8, operations: &mut [Operation<'_>]) -> Result<(), i2c::Error> {
        match &mut self.block {
            Block::Zero(bus) => bus.transaction(address, operations).await,
            Block::One(bus) => bus.transaction(address, operations).await,
        }
    }
}

/// Clock the bus until no device holds the data line low any more, then end
/// with a stop: the usual way to free an I2C bus. A device cut off in the
/// middle of a byte (a loose wire, a restart of ours) waits for the rest of
/// its clock pulses and holds SDA low until it gets them; then nothing on
/// the bus can talk. A line is driven low or let go, never driven high.
fn free_the_lines(sda: Pin, scl: Pin) {
    // SAFETY: as for the block, in `Bus::open`; both are dropped before the
    // block takes the pins.
    let mut sda = Flex::new(unsafe { AnyPin::steal(sda) });
    let mut scl = Flex::new(unsafe { AnyPin::steal(scl) });
    let release = |pin: &mut Flex| {
        pin.set_pull(Pull::Up);
        pin.set_as_input();
    };
    let pull_low = |pin: &mut Flex| {
        pin.set_low();
        pin.set_as_output();
    };
    // About 60 kHz on the 125 MHz RP2040, slow enough for the chip's weak
    // pull-ups alone.
    let wait = || cortex_m::asm::delay(1_000);
    release(&mut sda);
    release(&mut scl);
    wait();
    // A byte and its acknowledgement are nine clock pulses.
    for _ in 0..9 {
        if sda.is_high() {
            break;
        }
        pull_low(&mut scl);
        wait();
        release(&mut scl);
        wait();
    }
    // A stop: SDA rises while SCL is high.
    pull_low(&mut scl);
    wait();
    pull_low(&mut sda);
    wait();
    release(&mut scl);
    wait();
    release(&mut sda);
    wait();
}

fn config() -> Config {
    let mut config = Config::default();
    // Standard speed, and the chip's own weak pull-ups in case the module
    // has none.
    config.frequency = 100_000;
    config.sda_pullup = true;
    config.scl_pullup = true;
    config
}

/// The drivers want pin types where the configuration has numbers: one
/// function per block turns the two numbers into its pins.
macro_rules! block {
    ($name:ident, $block:ident, [$($sda:literal $sda_pin:ident),*], [$($scl:literal $scl_pin:ident),*]) => {
        fn $name(block: Peri<'static, $block>, sda: Pin, scl: Pin) -> Option<I2c<'static, $block, Async>> {
            fn with_sda(block: Peri<'static, $block>, sda: Peri<'static, impl i2c::SdaPin<$block>>, scl: Pin) -> Option<I2c<'static, $block, Async>> {
                // SAFETY: as for the block, in `Bus::open`.
                match scl {
                    $($scl => Some(I2c::new_async(block, unsafe { peripherals::$scl_pin::steal() }, sda, Irqs, config())),)*
                    _ => None,
                }
            }
            match sda {
                $($sda => with_sda(block, unsafe { peripherals::$sda_pin::steal() }, scl),)*
                _ => None,
            }
        }
    };
}

block!(i2c0, I2C0,
    [0 PIN_0, 4 PIN_4, 8 PIN_8, 12 PIN_12, 16 PIN_16, 20 PIN_20, 24 PIN_24, 28 PIN_28],
    [1 PIN_1, 5 PIN_5, 9 PIN_9, 13 PIN_13, 17 PIN_17, 21 PIN_21, 25 PIN_25, 29 PIN_29]);
block!(i2c1, I2C1,
    [2 PIN_2, 6 PIN_6, 10 PIN_10, 14 PIN_14, 18 PIN_18, 22 PIN_22, 26 PIN_26],
    [3 PIN_3, 7 PIN_7, 11 PIN_11, 15 PIN_15, 19 PIN_19, 23 PIN_23, 27 PIN_27]);
