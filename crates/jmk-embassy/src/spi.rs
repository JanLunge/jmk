//! SPI for the pointing devices: the four wires of one device, clocked by
//! hand on whichever pins the configuration names. A chip's SPI blocks only
//! reach fixed pins, and the sensors need few bytes a millisecond.
//!
//! The port supplies the pins as [`Pins`], and [`BitBang`] clocks the bytes
//! in the device's [`Mode`]. Chip drivers ([`crate::pointers::pmw33xx`]) only talk to
//! an [`Spi`], so a port could hand them an SPI block instead where the pins
//! reach one.

/// How the clock runs. Both modes shift data out on the first edge of each
/// clock pulse and read it on the second; they differ in the clock's level
/// at rest.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// The clock is low at rest; data is read as it falls (the Cirque
    /// Pinnacle).
    One,
    /// The clock is high at rest; data is read as it rises (the PixArt
    /// PMW33xx).
    Three,
}

impl Mode {
    /// The clock's level at rest.
    pub const fn idle_high(self) -> bool {
        matches!(self, Mode::Three)
    }
}

/// One device on SPI.
pub trait Spi {
    /// Pull chip select low (`true`) or let it go high.
    fn select(&mut self, on: bool);
    /// Clock one byte out and one in, most significant bit first.
    fn exchange(&mut self, byte: u8) -> u8;
}

/// The four pins of an SPI device, as the port drives them.
pub trait Pins {
    fn set_clock(&mut self, high: bool);
    fn set_data_out(&mut self, high: bool);
    fn data_in(&mut self) -> bool;
    /// Chip select: low selects the device.
    fn set_select(&mut self, high: bool);
    /// Wait half a clock period.
    fn half_period(&mut self);
}

/// SPI clocked by hand on four pins.
pub struct BitBang<P> {
    pins: P,
    mode: Mode,
}

impl<P: Pins> BitBang<P> {
    /// Leaves the clock at rest and the device not selected.
    pub fn new(mut pins: P, mode: Mode) -> Self {
        pins.set_clock(mode.idle_high());
        pins.set_data_out(true);
        pins.set_select(true);
        Self { pins, mode }
    }
}

impl<P: Pins> Spi for BitBang<P> {
    fn select(&mut self, on: bool) {
        self.pins.set_select(!on);
        // The PMW33xx wants 120 ns between chip select and the first clock
        // edge, and as long after the last one; QMK waits a microsecond.
        self.pins.half_period();
        self.pins.half_period();
    }

    fn exchange(&mut self, byte: u8) -> u8 {
        let rest = self.mode.idle_high();
        let mut got = 0;
        for bit in (0..8).rev() {
            // First edge: the device puts out its next bit, and so do we.
            self.pins.set_clock(!rest);
            self.pins.set_data_out(byte >> bit & 1 != 0);
            self.pins.half_period();
            // Second edge: both sides read, at the edge as an SPI block
            // does. Half a period later the Cirque has already begun its
            // next bit, which cost the first bit of every byte it sent.
            self.pins.set_clock(rest);
            got = got << 1 | self.pins.data_in() as u8;
            self.pins.half_period();
        }
        got
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;

    use super::*;

    #[derive(Debug, PartialEq, Eq, Clone, Copy)]
    enum Event {
        Clock(bool),
        Out(bool),
        In,
        Select(bool),
        Wait,
    }
    use Event::*;

    /// Pins that write down what is done to them, and answer with `reply`.
    #[derive(Default)]
    struct Recorder {
        events: Vec<Event>,
        reply: VecDeque<bool>,
    }

    impl Pins for Recorder {
        fn set_clock(&mut self, high: bool) {
            self.events.push(Clock(high));
        }
        fn set_data_out(&mut self, high: bool) {
            self.events.push(Out(high));
        }
        fn data_in(&mut self) -> bool {
            self.events.push(In);
            self.reply.pop_front().unwrap_or(false)
        }
        fn set_select(&mut self, high: bool) {
            self.events.push(Select(high));
        }
        fn half_period(&mut self) {
            self.events.push(Wait);
        }
    }

    fn bits(byte: u8) -> VecDeque<bool> {
        (0..8).rev().map(|bit| byte >> bit & 1 != 0).collect()
    }

    /// One bit as it goes over the wires: first edge and our bit, wait,
    /// second edge and the read, wait.
    fn bit(rest: bool, out: bool) -> [Event; 6] {
        [Clock(!rest), Out(out), Wait, Clock(rest), In, Wait]
    }

    fn exchange(mode: Mode, byte: u8, reply: u8) -> (u8, Vec<Event>) {
        let mut spi = BitBang::new(Recorder::default(), mode);
        spi.pins.events.clear();
        spi.pins.reply = bits(reply);
        let got = spi.exchange(byte);
        (got, spi.pins.events)
    }

    #[test]
    fn a_new_bus_rests_with_nothing_selected() {
        assert_eq!(BitBang::new(Recorder::default(), Mode::Three).pins.events, [Clock(true), Out(true), Select(true)]);
        assert_eq!(BitBang::new(Recorder::default(), Mode::One).pins.events, [Clock(false), Out(true), Select(true)]);
    }

    #[test]
    fn mode_3_puts_bits_out_on_the_low_edge_and_reads_on_the_high() {
        // Clock low and the bit out, then clock high and the read.
        let (got, events) = exchange(Mode::Three, 0b1010_0110, 0b0110_1001);
        assert_eq!(got, 0b0110_1001);
        let expected: Vec<Event> = bits(0b1010_0110).into_iter().flat_map(|out| bit(true, out)).collect();
        assert_eq!(events, expected);
    }

    #[test]
    fn mode_1_is_the_same_with_the_clock_the_other_way_up() {
        let (got, events) = exchange(Mode::One, 0x5C, 0xA3);
        assert_eq!(got, 0xA3);
        let expected: Vec<Event> = bits(0x5C).into_iter().flat_map(|out| bit(false, out)).collect();
        assert_eq!(events, expected);
    }

    #[test]
    fn the_clock_ends_each_byte_at_rest() {
        for mode in [Mode::One, Mode::Three] {
            let (_, events) = exchange(mode, 0xFF, 0);
            let last_clock = events.iter().rev().find_map(|event| match event {
                Clock(level) => Some(*level),
                _ => None,
            });
            assert_eq!(last_clock, Some(mode.idle_high()));
        }
    }

    #[test]
    fn selecting_pulls_chip_select_low_and_waits_a_whole_period() {
        let mut spi = BitBang::new(Recorder::default(), Mode::Three);
        spi.pins.events.clear();
        spi.select(true);
        spi.select(false);
        assert_eq!(spi.pins.events, [Select(false), Wait, Wait, Select(true), Wait, Wait]);
    }
}
