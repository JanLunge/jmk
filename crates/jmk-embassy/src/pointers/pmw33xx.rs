//! The PixArt PMW3360 and PMW3389 motion sensors, as in most trackballs.
//!
//! The port supplies the four wires as an [`Spi`] in [`MODE`]; this module does
//! the rest: it wakes the sensor, tells the two models apart by what they
//! report, sets the sensitivity and reads the movement once a millisecond.
//! A sensor that does not answer is tried again every second. See
//! [`crate::attachment`] for how it is set up.
//!
//! The sensors take a firmware upload ("SROM") at power-up for their best
//! tracking, but work without it, which is how QMK drives them too. None is
//! uploaded here.

use core::cell::{
    Cell,
    RefCell,
};

use embassy_time::{
    Duration,
    Instant,
    Ticker,
    Timer,
};
use jmk_device::channels::MovementChannel;
use jmk_proto::SensorModel;

use crate::pointers::BusStuck;
use crate::spi::{
    Mode,
    Spi,
};

/// How the sensor's clock runs. It takes at most 2 MHz.
pub const MODE: Mode = Mode::Three;

const PRODUCT_ID: u8 = 0x00;
const MOTION: u8 = 0x02;
const DELTA_X_L: u8 = 0x03;
const DELTA_Y_H: u8 = 0x06;
const RESOLUTION_L: u8 = 0x0E;
/// The PMW3389's upper resolution byte, and the PMW3360's only one
/// ("Config1").
const RESOLUTION_H: u8 = 0x0F;
const CONFIG2: u8 = 0x10;
const POWER_UP_RESET: u8 = 0x3A;
const INVERSE_PRODUCT_ID: u8 = 0x3F;
const MOTION_BURST: u8 = 0x50;

/// A trackball's sensor on its four wires.
pub struct Pmw33xx<B> {
    /// Used by `run` alone.
    bus: RefCell<B>,
    /// Counts per inch, from the pointer's settings. `run` has the bus, and
    /// passes it on to the sensor.
    wanted_cpi: Cell<u16>,
}

impl<B: Spi> Pmw33xx<B> {
    pub fn new(bus: B, cpi: u16) -> Self {
        Self { bus: RefCell::new(bus), wanted_cpi: Cell::new(cpi) }
    }

    pub fn set_cpi(&self, cpi: u16) {
        self.wanted_cpi.set(cpi);
    }

    /// Never ends: the sensor's bus is driven pin by pin and cannot get stuck.
    #[allow(clippy::await_holding_refcell_ref)]
    pub async fn run(&self, channel: &MovementChannel) -> BusStuck {
        let bus = &mut *self.bus.borrow_mut();
        loop {
            let model = start(bus).await;
            channel.set_found(model.is_some());
            if let Some(model) = model {
                follow(bus, channel, model, &self.wanted_cpi).await;
            }
            Timer::after_secs(1).await;
        }
    }
}

/// Wake the sensor. Returns which one answered. [`follow`] sets its
/// sensitivity.
async fn start(bus: &mut impl Spi) -> Option<SensorModel> {
    // Chip select high, then low, resets the sensor's serial port.
    bus.select(false);
    Timer::after_micros(40).await;
    bus.select(true);
    Timer::after_micros(40).await;
    bus.select(false);
    Timer::after_micros(40).await;
    write(bus, POWER_UP_RESET, 0x5A).await;
    Timer::after_millis(50).await;
    // Reading the motion registers once clears them.
    for register in MOTION..=DELTA_Y_H {
        read(bus, register).await;
    }
    let model = model(read(bus, PRODUCT_ID).await, read(bus, INVERSE_PRODUCT_ID).await)?;
    // No rest mode: it would add a delay when the ball starts moving.
    write(bus, CONFIG2, 0x00).await;
    Some(model)
}

async fn set_resolution(bus: &mut impl Spi, model: SensorModel, cpi: u16) {
    let (registers, count) = resolution(model, cpi);
    for (register, value) in &registers[..count] {
        write(bus, *register, *value).await;
    }
}

/// Read the movement once a millisecond and hand it to the main loop, with
/// the sensor set to the `wanted_cpi`, also when that changes. Returns if the
/// sensor stops answering sensibly.
async fn follow(bus: &mut impl Spi, channel: &MovementChannel, model: SensorModel, wanted_cpi: &Cell<u16>) {
    // What the sensor is set to.
    let mut set_to = None;
    let mut ticker = Ticker::every(Duration::from_millis(1));
    let mut in_burst = false;
    let mut odd = 0u16;
    let mut last = Instant::now();
    loop {
        ticker.next().await;
        let since = last.elapsed().as_millis() as i32;
        last = Instant::now();
        let cpi = wanted_cpi.get();
        if set_to != Some(cpi) {
            set_resolution(bus, model, cpi).await;
            set_to = Some(cpi);
            in_burst = false;
        }
        if !in_burst {
            // Any value starts burst mode; it lasts until another register
            // is written.
            write(bus, MOTION_BURST, 0x00).await;
            in_burst = true;
        }
        let mut burst = [0u8; 6];
        bus.select(true);
        bus.exchange(MOTION_BURST);
        Timer::after_micros(35).await;
        for byte in &mut burst {
            *byte = bus.exchange(0);
        }
        bus.select(false);
        Timer::after_micros(1).await;
        match read_burst(&burst) {
            Burst::Moved(x, y) if plausible(x, y, cpi, since) => channel.moved(x, y),
            // A misread burst: one bad byte makes a leap, often the wrong way.
            Burst::Moved(..) => {
                in_burst = false;
                continue;
            }
            Burst::Still => {}
            Burst::Odd => {
                // Burst mode sometimes goes wrong; it is started again. A
                // sensor that only ever answers this way is gone.
                in_burst = false;
                odd += 1;
                if odd >= 1000 {
                    return;
                }
                continue;
            }
        }
        odd = 0;
    }
}

async fn read(bus: &mut impl Spi, register: u8) -> u8 {
    bus.select(true);
    bus.exchange(register & 0x7F);
    Timer::after_micros(160).await;
    let value = bus.exchange(0);
    Timer::after_micros(1).await;
    bus.select(false);
    Timer::after_micros(19).await;
    value
}

async fn write(bus: &mut impl Spi, register: u8, value: u8) {
    bus.select(true);
    bus.exchange(register | 0x80);
    bus.exchange(value);
    Timer::after_micros(35).await;
    bus.select(false);
    Timer::after_micros(145).await;
}

/// Which sensor answers with this product ID and its inverse.
fn model(id: u8, inverse: u8) -> Option<SensorModel> {
    match (id, inverse) {
        (0x42, 0xBD) => Some(SensorModel::Pmw3360),
        (0x47, 0xB8) => Some(SensorModel::Pmw3389),
        _ => None,
    }
}

/// The registers that set the sensitivity, high byte first, and how many
/// of the two there are, with `cpi` rounded down to a step the sensor can do.
fn resolution(model: SensorModel, cpi: u16) -> ([(u8, u8); 2], usize) {
    let (min, max, step) = model.cpi_range();
    let value = cpi.clamp(min, max) / step - 1;
    match model {
        SensorModel::Pmw3360 => ([(RESOLUTION_H, value as u8), (0, 0)], 1),
        SensorModel::Pmw3389 => ([(RESOLUTION_H, (value >> 8) as u8), (RESOLUTION_L, value as u8)], 2),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Burst {
    Moved(i32, i32),
    Still,
    /// Not a valid burst.
    Odd,
}

/// The first six bytes of a motion burst: motion flags, observation, then
/// X and Y as little-endian counts.
fn read_burst(burst: &[u8; 6]) -> Burst {
    let flags = burst[0];
    if flags & 0b111 != 0 {
        return Burst::Odd;
    }
    let moved = flags & 0x80 != 0;
    let lifted = flags & 0x08 != 0;
    if !moved || lifted {
        return Burst::Still;
    }
    let x = i16::from_le_bytes([burst[2], burst[3]]);
    let y = i16::from_le_bytes([burst[4], burst[5]]);
    Burst::Moved(x as i32, y as i32)
}

/// Whether a ball could have moved this far in `ms` milliseconds: at most
/// about 6 m/s of its surface, which no hand reaches.
fn plausible(x: i32, y: i32, cpi: u16, ms: i32) -> bool {
    // 6 m/s is 236 inches a second, about a quarter of the CPI per ms.
    let limit = (cpi as i32 / 4).max(64) * ms.max(1);
    x.abs() <= limit && y.abs() <= limit
}

const _: () = assert!(DELTA_X_L == MOTION + 1);

#[cfg(test)]
mod tests {
    use embassy_futures::block_on;
    use embassy_futures::select::select;

    use super::*;

    /// A sensor on which the ball lies still. It keeps what is written.
    #[derive(Default)]
    struct Still {
        bytes: Vec<u8>,
        written: Vec<(u8, u8)>,
    }

    impl Spi for Still {
        fn select(&mut self, _: bool) {
            if let [register, value] = self.bytes[..] {
                self.written.push((register, value));
            }
            self.bytes.clear();
        }
        fn exchange(&mut self, byte: u8) -> u8 {
            self.bytes.push(byte);
            0
        }
    }

    #[test]
    fn the_sensitivity_reaches_the_sensor_at_the_start_and_when_it_changes() {
        let (mut bus, channel, wanted_cpi) = (Still::default(), MovementChannel::default(), Cell::new(800));
        block_on(select(follow(&mut bus, &channel, SensorModel::Pmw3360, &wanted_cpi), async {
            Timer::after_millis(5).await;
            wanted_cpi.set(1600);
            Timer::after_millis(20).await;
        }));
        // Each once, and burst mode again after it.
        let burst = (MOTION_BURST | 0x80, 0);
        let sensitivity = |value| (RESOLUTION_H | 0x80, value);
        assert_eq!(bus.written, [sensitivity(7), burst, sensitivity(15), burst]);
    }

    #[test]
    fn the_two_models_are_told_apart_and_nothing_else_counts() {
        assert_eq!(model(0x42, 0xBD), Some(SensorModel::Pmw3360));
        assert_eq!(model(0x47, 0xB8), Some(SensorModel::Pmw3389));
        // A missing sensor reads all ones or all zeros.
        assert_eq!(model(0xFF, 0xFF), None);
        assert_eq!(model(0x00, 0x00), None);
    }

    #[test]
    fn sensitivity_is_rounded_to_a_step_and_kept_in_range() {
        let set = |model, cpi| {
            let (registers, count) = resolution(model, cpi);
            registers[..count].to_vec()
        };
        assert_eq!(set(SensorModel::Pmw3389, 800), [(RESOLUTION_H, 0), (RESOLUTION_L, 15)]);
        assert_eq!(set(SensorModel::Pmw3389, 16_000), [(RESOLUTION_H, 1), (RESOLUTION_L, 63)]);
        assert_eq!(set(SensorModel::Pmw3389, 10), [(RESOLUTION_H, 0), (RESOLUTION_L, 0)]);
        assert_eq!(set(SensorModel::Pmw3360, 850), [(RESOLUTION_H, 7)]);
        assert_eq!(set(SensorModel::Pmw3360, 20_000), [(RESOLUTION_H, 119)]);
    }

    #[test]
    fn a_leap_no_hand_makes_is_not_believed() {
        assert!(plausible(150, -150, 800, 1));
        assert!(!plausible(0, -300, 800, 1));
        // After a pause the sensor has added up more.
        assert!(plausible(0, -300, 800, 2));
        assert!(!plausible(-20_000, 0, 16_000, 1));
    }

    #[test]
    fn a_burst_reads_as_movement_only_while_the_ball_moves_and_sits_in_place() {
        assert_eq!(read_burst(&[0x80, 0, 0xFE, 0xFF, 3, 0]), Burst::Moved(-2, 3));
        assert_eq!(read_burst(&[0x00, 0, 5, 0, 5, 0]), Burst::Still);
        // Lifted off: whatever it saw does not count.
        assert_eq!(read_burst(&[0x88, 0, 5, 0, 5, 0]), Burst::Still);
        assert_eq!(read_burst(&[0x81, 0, 5, 0, 5, 0]), Burst::Odd);
    }
}
