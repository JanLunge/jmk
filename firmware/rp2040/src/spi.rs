//! The four pins of an SPI device (a trackball's sensor), on whichever pins
//! the configuration names. [`jmk_embassy::spi::BitBang`] clocks the bytes
//! on them; the chip drivers are shared too (see [`jmk_embassy::pmw33xx`]).

use embassy_rp::gpio::{
    AnyPin,
    Flex,
    Level,
    Pull,
};
use jmk_embassy::spi::{
    BitBang,
    Mode,
};
use jmk_proto::SensorWiring;

/// Half a clock period in CPU cycles: 0.5 µs at the RP2040's 125 MHz and
/// shorter on the faster RP2350, well within a PMW33xx's 2 MHz.
const HALF_PERIOD: u32 = 64;

/// An SPI device on four pins. Dropping it lets them go.
pub type Bus = BitBang<Pins>;

/// Claim the device's pins, the clock at rest for `mode`.
pub fn open(wiring: SensorWiring, mode: Mode) -> Bus {
    BitBang::new(Pins::new(wiring, mode), mode)
}

pub struct Pins {
    sck: Flex<'static>,
    mosi: Flex<'static>,
    miso: Flex<'static>,
    cs: Flex<'static>,
}

impl Pins {
    fn new(wiring: SensorWiring, mode: Mode) -> Self {
        // SAFETY: the keyboard logic refuses a configuration that uses one of
        // these pins for anything else, and never touches them itself.
        let claim = |pin| Flex::new(unsafe { AnyPin::steal(pin) });
        let (mut sck, mut mosi, mut miso, mut cs) =
            (claim(wiring.sck), claim(wiring.mosi), claim(wiring.miso), claim(wiring.cs));
        // Each output gets its level before it starts driving, so the clock
        // starts at rest and chip select high (nothing selected).
        for (pin, high) in [(&mut sck, mode.idle_high()), (&mut mosi, true), (&mut cs, true)] {
            pin.set_level(level(high));
            pin.set_as_output();
        }
        miso.set_pull(Pull::Up);
        miso.set_as_input();
        Self { sck, mosi, miso, cs }
    }
}

fn level(high: bool) -> Level {
    if high {
        Level::High
    } else {
        Level::Low
    }
}

impl jmk_embassy::spi::Pins for Pins {
    fn set_clock(&mut self, high: bool) {
        self.sck.set_level(level(high));
    }

    fn set_data_out(&mut self, high: bool) {
        self.mosi.set_level(level(high));
    }

    fn data_in(&mut self) -> bool {
        self.miso.is_high()
    }

    fn set_select(&mut self, high: bool) {
        self.cs.set_level(level(high));
    }

    fn half_period(&mut self) {
        cortex_m::asm::delay(HALF_PERIOD);
    }
}
