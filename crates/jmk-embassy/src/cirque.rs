//! A Cirque Pinnacle trackpad (1CA027, as on the GlidePoint modules) on
//! I2C, in relative mode. The chip does tap-to-click itself and reports
//! movement and buttons; this module reads them and hands them to its
//! [`Report`] like a trackball's movement.
//!
//! The port supplies the bus as any `embedded-hal-async` I2C, on the pins the
//! configuration names; other devices may share it. See [`crate::pointers`].
//!
//! Registers and values as in Cirque's application notes and QMK's
//! `cirque_pinnacle` driver. Each register access is one I2C transfer: a
//! command byte (0xA0 | register to read, 0x80 | register to write), then
//! the data.

use core::future::Future;

use embassy_time::{
    with_timeout,
    Duration,
    Instant,
    Ticker,
    Timer,
};
use embedded_hal_async::i2c::I2c;

use crate::pointers::{
    BusStuck,
    PointingDevice,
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
/// `FEED_CONFIG_1`: send packets, in relative mode (bit 1 clear).
const FEED_ENABLE: u8 = 0x01;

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

/// A Cirque trackpad on its I2C bus, which it may share.
pub struct Cirque<B> {
    bus: B,
}

impl<B: I2c> Cirque<B> {
    pub fn new(bus: B) -> Self {
        Self { bus }
    }
}

impl<B: I2c> PointingDevice for Cirque<B> {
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
                    let Err(problem) = read(report, &mut self.bus).await;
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

enum Problem<E> {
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
            Problem::Bus(error) => write!(f, "no answer at 0x{ADDRESS:02x}: {error:?}"),
            Problem::Timeout => write!(f, "a transfer on the bus did not end"),
            Problem::NotPinnacle(id) => write!(f, "0x{ADDRESS:02x} answers with ID 0x{id:02x}, not a Pinnacle"),
            Problem::Stuck(register) => write!(f, "register 0x{register:02x} did not clear in time"),
            Problem::LostSettings(feed) => write!(f, "it lost its settings (feed 0x{feed:02x}), so it restarted"),
        }
    }
}

/// Check the chip is there and switch it to relative packets.
async fn start<B: I2c>(bus: &mut B) -> Result<(), Problem<B::Error>> {
    let id = read_register(bus, FIRMWARE_ID).await?;
    if id != PINNACLE {
        return Err(Problem::NotPinnacle(id));
    }
    // Clear what the chip flagged before we listened.
    write_register(bus, STATUS_1, 0).await?;
    write_register(bus, SYS_CONFIG_1, 0).await?;
    // Taps on, scrolling gestures and glide extend as the chip has them;
    // the 3-byte packet without the wheel byte (IntelliMouse off).
    write_register(bus, FEED_CONFIG_2, 0).await?;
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
    write_register(bus, FEED_CONFIG_1, FEED_ENABLE).await?;
    Ok(())
}

/// Read an extended register.
async fn era_read<B: I2c>(bus: &mut B, address: u16) -> Result<u8, Problem<B::Error>> {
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
async fn era_write<B: I2c>(bus: &mut B, address: u16, value: u8) -> Result<(), Problem<B::Error>> {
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
async fn wait_for<B: I2c>(bus: &mut B, register: u8, bits: u8) -> Result<(), Problem<B::Error>> {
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
async fn read<B: I2c>(report: Report<'_>, bus: &mut B) -> Result<core::convert::Infallible, Problem<B::Error>> {
    let mut ticker = Ticker::every(POLL);
    let mut failed = 0;
    // Packets in the current second, to see how well a finger is seen, and
    // the largest step on either axis, to see how far one packet moves.
    let mut packets = 0u32;
    let mut largest = 0i32;
    let mut second = Instant::now();
    // The last packet, or the last look at the settings while none came.
    let mut heard = Instant::now();
    loop {
        ticker.next().await;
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
            if feed != FEED_ENABLE {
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
                report.set_buttons(packet[0] & BUTTONS);
                let (x, y) = movement(&packet);
                largest = largest.max(x.abs()).max(y.abs());
                report.moved(x, y);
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

/// Byte 0 of a relative packet: the buttons in its low three bits (a tap
/// is the first one), and the sign bits of the movement.
const BUTTONS: u8 = 0b111;
const X_SIGN: u8 = 0b1_0000;
const Y_SIGN: u8 = 0b10_0000;

/// The movement in a relative packet. As in a PS/2 mouse, each axis is 9
/// bits: the low eight in bytes 1 and 2, the sign in byte 0. Read as one
/// signed byte alone, a fast swipe of more than 127 counts in one packet
/// would turn round.
fn movement(packet: &[u8; 3]) -> (i32, i32) {
    let axis = |low: u8, sign: u8| low as i32 - if packet[0] & sign != 0 { 256 } else { 0 };
    (axis(packet[1], X_SIGN), axis(packet[2], Y_SIGN))
}

/// The packet waiting, if there is one.
async fn poll<B: I2c>(bus: &mut B) -> Result<Option<[u8; 3]>, Problem<B::Error>> {
    if read_register(bus, STATUS_1).await? & DATA_READY == 0 {
        return Ok(None);
    }
    let mut packet = [0u8; 3];
    transfer(bus.write_read(ADDRESS, &[READ | PACKET_BYTE_0], &mut packet)).await?;
    write_register(bus, STATUS_1, 0).await?;
    Ok(Some(packet))
}

async fn read_register<B: I2c>(bus: &mut B, register: u8) -> Result<u8, Problem<B::Error>> {
    let mut value = [0u8];
    transfer(bus.write_read(ADDRESS, &[READ | register], &mut value)).await?;
    Ok(value[0])
}

async fn write_register<B: I2c>(bus: &mut B, register: u8, value: u8) -> Result<(), Problem<B::Error>> {
    transfer(bus.write(ADDRESS, &[WRITE | register, value])).await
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
    use super::*;

    #[test]
    fn movement_is_nine_bits_with_the_sign_in_the_first_byte() {
        // Small steps read as before.
        assert_eq!(movement(&[0, 5, 3]), (5, 3));
        assert_eq!(movement(&[X_SIGN | Y_SIGN, 0xFB, 0xFF]), (-5, -1));
        // A fast swipe keeps its direction past 127 counts.
        assert_eq!(movement(&[0, 200, 0]), (200, 0));
        assert_eq!(movement(&[X_SIGN, 56, 0]), (-200, 0));
        // The buttons do not move anything.
        assert_eq!(movement(&[BUTTONS, 0, 0]), (0, 0));
    }
}
