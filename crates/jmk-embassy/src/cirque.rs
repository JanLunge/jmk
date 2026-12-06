//! A Cirque Pinnacle trackpad (1CA027, as on the GlidePoint modules), in
//! absolute mode. The chip reports where the finger is and how
//! firmly it touches, and when it lifts; this module turns positions into
//! movement for its [`Report`], like a trackball's, and taps into clicks
//! ([`jmk_device::tap`]). Knowing when a finger lifts is what inertia
//! needs; relative mode, where the chip taps by itself, does not say.
//!
//! The module talks I2C or SPI, as its R1 resistor sets it; the chip and its
//! registers are the same either way. The driver reaches them through
//! [`Registers`]: [`OnI2c`] for any `embedded-hal-async` I2C, which other
//! devices may share, or [`OnSpi`] for four pins of its own. See
//! [`crate::pointers`].
//!
//! Registers and values as in Cirque's application notes and QMK's
//! `cirque_pinnacle` driver. Each register access starts with a command byte
//! (0xA0 | register to read, 0x80 | register to write): over I2C one transfer
//! with the data, over SPI the data after it, a read after two filler bytes.

use core::future::Future;

use embassy_time::{
    with_timeout,
    Duration,
    Instant,
    Ticker,
    Timer,
};
use embedded_hal_async::i2c::I2c;
use jmk_device::tap::{
    Tap,
    TapConfig,
};

use crate::pointers::{
    BusStuck,
    PointingDevice,
};
use crate::spi::{
    Mode,
    Spi,
};
use crate::wiring::Report;

/// The chip's 7-bit address on I2C.
const ADDRESS: u8 = 0x2A;

const READ: u8 = 0xA0;
const WRITE: u8 = 0x80;

const FIRMWARE_ID: u8 = 0x00;
/// What `FIRMWARE_ID` reads on a Pinnacle.
const PINNACLE: u8 = 0x07;
const STATUS_1: u8 = 0x02;
const SYS_CONFIG_1: u8 = 0x03;
const FEED_CONFIG_1: u8 = 0x04;
const FEED_CONFIG_2: u8 = 0x05;
const CAL_CONFIG_1: u8 = 0x07;
/// How many "no finger" packets the chip sends after a lift.
const Z_IDLE: u8 = 0x0A;
const PACKET_BYTE_0: u8 = 0x12;
/// Extended registers are reached through these: a value, the 16-bit
/// address, and a control register that starts the access and reads 0 once
/// it is done.
const ERA_VALUE: u8 = 0x1B;
const ERA_ADDRESS_HIGH: u8 = 0x1C;
const ERA_ADDRESS_LOW: u8 = 0x1D;
const ERA_CONTROL: u8 = 0x1E;
const ERA_READ: u8 = 0x01;
const ERA_WRITE: u8 = 0x02;

/// Extended register: the ADC's settings. The top two bits are the
/// attenuation: 4X (0xC0, the chip's default) sees a finger least, 1X (0x00)
/// best. Behind a plastic cover 4X barely sees one.
const TRACK_ADC_CONFIG: u16 = 0x0187;
const ATTENUATION_MASK: u8 = 0b1100_0000;
/// 1X, the most sensitive. 2X (0x40) worked behind a cover too, at about 30
/// packets a second.
const ATTENUATION: u8 = 0x00;

/// `CAL_CONFIG_1`: start a calibration; the chip clears it when done.
const CALIBRATE: u8 = 0x01;

/// `STATUS_1`: a new packet is waiting.
const DATA_READY: u8 = 0x04;
/// `FEED_CONFIG_1`: send packets, of where the finger is (absolute mode).
const FEED_ENABLE: u8 = 0x01;
const ABSOLUTE: u8 = 0x02;
const FEED: u8 = FEED_ENABLE | ABSOLUTE;
/// "No finger" packets after a lift: a few, so one lost on the bus does not
/// hide the lift (the chip's default, 30, keeps it busy for nothing). As QMK.
const LIFT_PACKETS: u8 = 5;
/// Absolute units per count of movement. A finger crosses about 1800 units
/// (of 0 to 2047); relative mode gave about 350 counts for the same swipe,
/// so speeds stay as they were.
const UNITS_PER_COUNT: i32 = 5;

/// How often the chip is asked for a packet. It makes about one every 10 ms
/// while a finger moves.
const POLL: Duration = Duration::from_millis(2);
/// How long to wait before trying a chip that did not answer again.
const RETRY: Duration = Duration::from_secs(1);
/// Longest wait for an extended register access or the calibration.
const SLOW_STEP: Duration = Duration::from_millis(500);
/// Longest wait for one transfer on the bus. A register access takes well
/// under a millisecond; one that does not end would stop the driver without
/// a word.
const TRANSFER: Duration = Duration::from_millis(20);
/// How long the pad must be quiet before its settings are read back, and
/// how often after that. A chip that restarts on its own (a dip in power,
/// a static spark) comes back with its feed off and stays quiet for good.
const CHECK: Duration = Duration::from_secs(1);

/// How the driver reaches the chip's registers: the bus the module is set for.
// Only one thread runs the keyboard; see [`PointingDevice`].
#[allow(async_fn_in_trait)]
pub trait Registers {
    type Error: core::fmt::Debug;
    /// Read `into.len()` registers, from `register` on.
    async fn read(&mut self, register: u8, into: &mut [u8]) -> Result<(), Problem<Self::Error>>;
    async fn write(&mut self, register: u8, value: u8) -> Result<(), Problem<Self::Error>>;
}

/// The chip on I2C at its address, on a bus it may share. Each access is
/// one transfer, given up after [`TRANSFER`].
pub struct OnI2c<B>(pub B);

impl<B: I2c> Registers for OnI2c<B> {
    type Error = B::Error;

    async fn read(&mut self, register: u8, into: &mut [u8]) -> Result<(), Problem<B::Error>> {
        transfer(self.0.write_read(ADDRESS, &[READ | register], into)).await
    }

    async fn write(&mut self, register: u8, value: u8) -> Result<(), Problem<B::Error>> {
        transfer(self.0.write(ADDRESS, &[WRITE | register, value])).await
    }
}

/// How the chip's clock runs over SPI.
pub const SPI_MODE: Mode = Mode::One;

/// What is sent while the chip answers a read: two before its first byte,
/// then one for each. 0xFC reads on through the registers.
const FILLER: u8 = 0xFC;

/// The chip on SPI, on four pins of its own. Clocked by hand, an access
/// cannot fail or hang; a missing chip reads as all ones, which is no
/// Pinnacle's ID.
pub struct OnSpi<S>(pub S);

impl<S: Spi> Registers for OnSpi<S> {
    type Error = core::convert::Infallible;

    async fn read(&mut self, register: u8, into: &mut [u8]) -> Result<(), Problem<Self::Error>> {
        self.0.select(true);
        self.0.exchange(READ | register);
        self.0.exchange(FILLER);
        self.0.exchange(FILLER);
        for byte in into.iter_mut() {
            *byte = self.0.exchange(FILLER);
        }
        self.0.select(false);
        Ok(())
    }

    async fn write(&mut self, register: u8, value: u8) -> Result<(), Problem<Self::Error>> {
        self.0.select(true);
        self.0.exchange(WRITE | register);
        self.0.exchange(value);
        self.0.select(false);
        Ok(())
    }
}

/// A Cirque trackpad, on I2C or SPI.
pub struct Cirque<R> {
    bus: R,
    /// What counts as a tap, from the pointer's settings.
    tap: TapConfig,
}

impl<R: Registers> Cirque<R> {
    pub fn new(bus: R, tap: TapConfig) -> Self {
        Self { bus, tap }
    }
}

impl<R: Registers> PointingDevice for Cirque<R> {
    /// A chip that does not answer is tried again every second. Ends only
    /// when a transfer does not end: retrying on that bus would not help.
    async fn run(&mut self, report: Report<'_>) -> BusStuck {
        // The chip needs a moment after power-up before it talks.
        Timer::after_millis(50).await;
        loop {
            let problem = match start(&mut self.bus).await {
                Ok(()) => {
                    log::info!("trackpad found");
                    report.set_found(true);
                    let Err(problem) = read(report, &mut self.bus, self.tap).await;
                    log::warn!("lost the trackpad: {}", Described(&problem));
                    problem
                }
                Err(problem) => {
                    log::warn!("trackpad not set up: {}", Described(&problem));
                    problem
                }
            };
            // Nothing stays held while the chip is away.
            report.set_found(false);
            report.set_buttons(0);
            if let Problem::Timeout = problem {
                return BusStuck;
            }
            Timer::after(RETRY).await;
        }
    }
}

/// What went wrong talking to the chip.
pub enum Problem<E> {
    Bus(E),
    /// A transfer on the bus did not end within [`TRANSFER`].
    Timeout,
    /// Something answered, but not a Pinnacle: the firmware ID it read.
    NotPinnacle(u8),
    /// A register the chip clears when a step is done (an extended
    /// register access, the calibration) did not clear in time.
    Stuck(u8),
    /// The chip's feed setting is no longer ours, what it reads now: the
    /// chip restarted by itself.
    LostSettings(u8),
}

/// A [`Problem`] in words, for the log.
struct Described<'a, E>(&'a Problem<E>);

impl<E: core::fmt::Debug> core::fmt::Display for Described<'_, E> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self.0 {
            Problem::Bus(error) => write!(f, "no answer: {error:?}"),
            Problem::Timeout => write!(f, "a transfer on the bus did not end"),
            Problem::NotPinnacle(id) => write!(f, "it reads ID 0x{id:02x}, not a Pinnacle's"),
            Problem::Stuck(register) => write!(f, "register 0x{register:02x} did not clear in time"),
            Problem::LostSettings(feed) => write!(f, "it lost its settings (feed 0x{feed:02x}), so it restarted"),
        }
    }
}

/// Check the chip is there and switch it to absolute packets.
async fn start<R: Registers>(bus: &mut R) -> Result<(), Problem<R::Error>> {
    let id = read_register(bus, FIRMWARE_ID).await?;
    if id != PINNACLE {
        return Err(Problem::NotPinnacle(id));
    }
    // Clear what the chip flagged before we listened.
    write_register(bus, STATUS_1, 0).await?;
    write_register(bus, SYS_CONFIG_1, 0).await?;
    // The chip's own taps, scrolling and glide extend: relative mode only,
    // left at the chip's defaults.
    write_register(bus, FEED_CONFIG_2, 0).await?;
    write_register(bus, Z_IDLE, LIFT_PACKETS).await?;
    // The feed must be off while extended registers are used. It may still
    // be on from before: the chip keeps power across a restart of the
    // driver or the firmware.
    write_register(bus, FEED_CONFIG_1, 0).await?;
    write_register(bus, STATUS_1, 0).await?;
    let adc = era_read(bus, TRACK_ADC_CONFIG).await?;
    era_write(bus, TRACK_ADC_CONFIG, adc & !ATTENUATION_MASK | ATTENUATION).await?;
    log::info!("ADC config 0x{adc:02x} -> 0x{:02x}", era_read(bus, TRACK_ADC_CONFIG).await?);
    // A changed attenuation needs a new calibration. Keep fingers off meanwhile.
    let calibration = read_register(bus, CAL_CONFIG_1).await?;
    write_register(bus, CAL_CONFIG_1, calibration | CALIBRATE).await?;
    wait_for(bus, CAL_CONFIG_1, CALIBRATE).await?;
    write_register(bus, STATUS_1, 0).await?;
    write_register(bus, FEED_CONFIG_1, FEED).await?;
    Ok(())
}

/// Read an extended register.
async fn era_read<R: Registers>(bus: &mut R, address: u16) -> Result<u8, Problem<R::Error>> {
    let [high, low] = address.to_be_bytes();
    write_register(bus, ERA_ADDRESS_HIGH, high).await?;
    write_register(bus, ERA_ADDRESS_LOW, low).await?;
    write_register(bus, ERA_CONTROL, ERA_READ).await?;
    wait_for(bus, ERA_CONTROL, 0xFF).await?;
    let value = read_register(bus, ERA_VALUE).await?;
    write_register(bus, STATUS_1, 0).await?;
    Ok(value)
}

/// Write an extended register.
async fn era_write<R: Registers>(bus: &mut R, address: u16, value: u8) -> Result<(), Problem<R::Error>> {
    let [high, low] = address.to_be_bytes();
    write_register(bus, ERA_VALUE, value).await?;
    write_register(bus, ERA_ADDRESS_HIGH, high).await?;
    write_register(bus, ERA_ADDRESS_LOW, low).await?;
    write_register(bus, ERA_CONTROL, ERA_WRITE).await?;
    wait_for(bus, ERA_CONTROL, 0xFF).await?;
    write_register(bus, STATUS_1, 0).await
}

/// Wait until the `bits` of `register` read 0. After `SLOW_STEP` the step
/// counts as failed: going on would read or keep a value the chip has not
/// finished with.
async fn wait_for<R: Registers>(bus: &mut R, register: u8, bits: u8) -> Result<(), Problem<R::Error>> {
    let deadline = embassy_time::Instant::now() + SLOW_STEP;
    while read_register(bus, register).await? & bits != 0 {
        if embassy_time::Instant::now() >= deadline {
            return Err(Problem::Stuck(register));
        }
        Timer::after_millis(1).await;
    }
    Ok(())
}

/// Failed polls in a row after which the chip counts as gone. A single one
/// is retried on the next poll: the chip now and then does not acknowledge.
const GIVE_UP: u32 = 10;

/// Hand every packet to `report` until something goes wrong.
async fn read<R: Registers>(
    report: Report<'_>,
    bus: &mut R,
    tap: TapConfig,
) -> Result<core::convert::Infallible, Problem<R::Error>> {
    let mut ticker = Ticker::every(POLL);
    let mut failed = 0;
    // Packets in the current second, to see how well a finger is seen, and
    // the largest step on either axis, to see how far one packet moves.
    let mut packets = 0u32;
    let mut largest = 0i32;
    let mut second = Instant::now();
    // The last packet, or the last look at the settings while none came.
    let mut heard = Instant::now();
    // Where the finger was, while it is on the pad, and movement too small
    // for a whole count yet.
    let mut finger: Option<(i32, i32)> = None;
    let mut rest = (0i32, 0i32);
    let mut tap = Tap::new(tap);
    loop {
        ticker.next().await;
        report.set_buttons(tap.buttons(Instant::now().as_millis()));
        if second.elapsed() >= Duration::from_secs(1) {
            if packets > 0 {
                log::debug!("{packets} packets a second, largest step {largest}");
            }
            packets = 0;
            largest = 0;
            second = Instant::now();
        }
        if heard.elapsed() >= CHECK {
            let feed = read_register(bus, FEED_CONFIG_1).await?;
            if feed != FEED {
                return Err(Problem::LostSettings(feed));
            }
            heard = Instant::now();
        }
        match poll(bus).await {
            Ok(None) => failed = 0,
            Ok(Some(packet)) => {
                failed = 0;
                packets += 1;
                heard = Instant::now();
                let now = heard.as_millis();
                let Some(at) = position(&packet) else {
                    // A "no finger" packet: the finger lifted.
                    report.set_touching(false);
                    if finger.take().is_some() {
                        tap.lifted(now);
                    }
                    rest = (0, 0);
                    continue;
                };
                report.set_touching(true);
                let Some(was) = finger.replace(at) else {
                    tap.touching(0, 0, now);
                    continue;
                };
                // Y grows downwards on the pad. Relative mode, which this
                // driver used before, counted it upwards: kept so, for the
                // invert settings people already have.
                let (units_x, units_y) = (at.0 - was.0 + rest.0, was.1 - at.1 + rest.1);
                let (x, y) = (units_x / UNITS_PER_COUNT, units_y / UNITS_PER_COUNT);
                rest = (units_x % UNITS_PER_COUNT, units_y % UNITS_PER_COUNT);
                largest = largest.max(x.abs()).max(y.abs());
                // Held back while it could be a tap, so a tap does not nudge.
                let (x, y) = tap.touching(x, y, now);
                if (x, y) != (0, 0) {
                    report.moved(x, y);
                }
            }
            Err(problem) => {
                failed += 1;
                if failed == 1 {
                    log::debug!("trying again: {}", Described(&problem));
                }
                if failed >= GIVE_UP {
                    return Err(problem);
                }
            }
        }
    }
}

/// Where the finger is in an absolute packet, or `None` in a "no finger"
/// one, which the chip sends after a lift. X and Y are 12 bits each: the
/// low eight in bytes 2 and 3, the high four of both in byte 4. (0, 0) is
/// not a place a finger reaches (about 127 to 1919 across, 63 to 1471 down).
fn position(packet: &[u8; 6]) -> Option<(i32, i32)> {
    let x = packet[2] as i32 | (packet[4] as i32 & 0x0F) << 8;
    let y = packet[3] as i32 | (packet[4] as i32 & 0xF0) << 4;
    (x != 0 || y != 0).then_some((x, y))
}

/// The packet waiting, if there is one.
async fn poll<R: Registers>(bus: &mut R) -> Result<Option<[u8; 6]>, Problem<R::Error>> {
    if read_register(bus, STATUS_1).await? & DATA_READY == 0 {
        return Ok(None);
    }
    let mut packet = [0u8; 6];
    bus.read(PACKET_BYTE_0, &mut packet).await?;
    write_register(bus, STATUS_1, 0).await?;
    Ok(Some(packet))
}

async fn read_register<R: Registers>(bus: &mut R, register: u8) -> Result<u8, Problem<R::Error>> {
    let mut value = [0u8];
    bus.read(register, &mut value).await?;
    Ok(value[0])
}

async fn write_register<R: Registers>(bus: &mut R, register: u8, value: u8) -> Result<(), Problem<R::Error>> {
    bus.write(register, value).await
}

/// One transfer on the bus, given up after [`TRANSFER`].
async fn transfer<E>(bus: impl Future<Output = Result<(), E>>) -> Result<(), Problem<E>> {
    match with_timeout(TRANSFER, bus).await {
        Ok(done) => done.map_err(Problem::Bus),
        Err(_) => Err(Problem::Timeout),
    }
}

#[cfg(test)]
mod tests {
    use embassy_futures::block_on;

    use super::*;

    #[derive(Debug, PartialEq, Eq)]
    enum Wire {
        Select(bool),
        Byte(u8),
    }

    /// An SPI device that writes down what is sent, and answers `reply`.
    #[derive(Default)]
    struct Recorder {
        sent: std::vec::Vec<Wire>,
        reply: std::collections::VecDeque<u8>,
    }

    impl Spi for Recorder {
        fn select(&mut self, on: bool) {
            self.sent.push(Wire::Select(on));
        }
        fn exchange(&mut self, byte: u8) -> u8 {
            self.sent.push(Wire::Byte(byte));
            self.reply.pop_front().unwrap_or(0xFF)
        }
    }

    #[test]
    fn over_spi_a_read_is_the_command_two_fillers_and_a_filler_per_byte() {
        // The chip answers from the third filler on.
        let mut bus = OnSpi(Recorder { reply: [0, 0, 0, 0x81, 5, 3].into(), ..Default::default() });
        let mut packet = [0u8; 3];
        assert!(block_on(bus.read(PACKET_BYTE_0, &mut packet)).is_ok());
        assert_eq!(packet, [0x81, 5, 3]);
        use Wire::*;
        assert_eq!(
            bus.0.sent,
            [Select(true), Byte(0xB2), Byte(0xFC), Byte(0xFC), Byte(0xFC), Byte(0xFC), Byte(0xFC), Select(false)]
        );
    }

    #[test]
    fn over_spi_a_write_is_the_command_and_the_value() {
        let mut bus = OnSpi(Recorder::default());
        assert!(block_on(bus.write(FEED_CONFIG_1, FEED)).is_ok());
        use Wire::*;
        assert_eq!(bus.0.sent, [Select(true), Byte(0x84), Byte(FEED), Select(false)]);
    }

    #[test]
    fn a_position_is_twelve_bits_with_the_high_nibbles_shared() {
        assert_eq!(position(&[0, 0, 0x34, 0x78, 0x56, 20]), Some((0x634, 0x578)));
        assert_eq!(position(&[0, 0, 127, 63, 0, 9]), Some((127, 63)));
        // After a lift: no finger, whatever else the packet holds.
        assert_eq!(position(&[0, 0, 0, 0, 0, 0]), None);
    }
}
