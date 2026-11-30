//! The four wires to a trackball's sensor, driven by hand on whichever pins
//! the configuration names: the SPI blocks only reach fixed pins, and the
//! sensor needs few bytes a millisecond. The driver itself is shared, see
//! [`jmk_embassy::pmw33xx`].

use embassy_rp::gpio::{
    AnyPin,
    Flex,
    Level,
    Pull,
};
use jmk_embassy::pmw33xx::SensorBus;
use jmk_proto::SensorWiring;

/// Half a clock period in CPU cycles: 0.5 µs at the RP2040's 125 MHz and
/// shorter on the faster RP2350, well within the sensor's 2 MHz.
const HALF_PERIOD: u32 = 64;

pub struct Bus {
    sck: Flex<'static>,
    mosi: Flex<'static>,
    miso: Flex<'static>,
    cs: Flex<'static>,
}

impl Bus {
    /// Claim the sensor's pins. They are let go when the bus is dropped.
    pub fn new(wiring: SensorWiring) -> Self {
        // SAFETY: the keyboard logic refuses a configuration that uses one of
        // these pins for anything else, and never touches them itself.
        let claim = |pin| Flex::new(unsafe { AnyPin::steal(pin) });
        let (mut sck, mut mosi, mut miso, mut cs) =
            (claim(wiring.sck), claim(wiring.mosi), claim(wiring.miso), claim(wiring.cs));
        // The clock idles high in SPI mode 3; chip select is high while idle.
        for (pin, level) in [(&mut sck, Level::High), (&mut mosi, Level::High), (&mut cs, Level::High)] {
            pin.set_level(level);
            pin.set_as_output();
        }
        miso.set_pull(Pull::Up);
        miso.set_as_input();
        Self { sck, mosi, miso, cs }
    }
}

impl SensorBus for Bus {
    fn select(&mut self, on: bool) {
        self.cs.set_level(if on { Level::Low } else { Level::High });
        // The sensor wants 120 ns between chip select and the first clock
        // edge, and as long after the last one; QMK waits a microsecond.
        cortex_m::asm::delay(2 * HALF_PERIOD);
    }

    fn exchange(&mut self, byte: u8) -> u8 {
        let mut got = 0;
        for bit in (0..8).rev() {
            // The sensor shifts on the falling edge and samples on the rising one.
            self.sck.set_low();
            self.mosi.set_level(if byte >> bit & 1 != 0 { Level::High } else { Level::Low });
            cortex_m::asm::delay(HALF_PERIOD);
            self.sck.set_high();
            cortex_m::asm::delay(HALF_PERIOD);
            got = got << 1 | self.miso.is_high() as u8;
        }
        got
    }
}
