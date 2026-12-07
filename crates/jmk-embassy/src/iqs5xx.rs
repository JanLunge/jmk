//! An Azoteq IQS5xx trackpad (IQS550 on the TPS65 module, IQS572 on the
//! TPS43), on I2C. The chip reports how far the finger moved since its last
//! cycle and how many fingers touch; this module hands the movement to its
//! [`Report`], like a trackball's, and turns taps into clicks
//! ([`jmk_device::tap`]), as for a Cirque. The chip's own gestures are off.
//!
//! The chip talks only in a window that opens once a cycle (every 10 ms
//! here) and closes with a write to [`END_COMMS`]. Its RDY pin shows the
//! window; without it, as here, the driver asks every few milliseconds.
//! Outside the window the chip refuses a transfer (it acknowledges its
//! address, then not the register's) or holds the clock until it opens.
//! Either way a later ask gets through, so a refusal only counts once no
//! window has opened for a while.
//!
//! Registers and values as in Azoteq's IQS5xx-B000 datasheet, QMK's
//! `azoteq_iqs5xx` driver and Linux's `iqs5xx`. Register addresses are 16
//! bits and values big-endian.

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
use crate::wiring::Report;

/// The chip's 7-bit address on I2C.
const ADDRESS: u8 = 0x74;

/// Two bytes: which chip it is.
const PRODUCT_NUMBER: u16 = 0x0000;
/// What a cycle found: system info 0 and 1, the number of fingers, then
/// relative X and Y (two bytes each, signed).
const CYCLE: u16 = 0x000F;
const SYSTEM_CONTROL_0: u16 = 0x0431;
const SYSTEM_CONTROL_1: u16 = 0x0432;
/// How often the chip runs a cycle, in ms, two bytes each: while a finger
/// moves (active), while one rests (idle touch), and with none (idle).
const REPORT_RATES: u16 = 0x057A;
/// Seconds without a touch before the chip slows down to its low-power
/// rates; 255 never does.
const IDLE_MODE_TIMEOUT: u16 = 0x0586;
const SYSTEM_CONFIG_0: u16 = 0x058E;
const SYSTEM_CONFIG_1: u16 = 0x058F;
const XY_CONFIG_0: u16 = 0x0669;
/// Two bytes each: the X resolution, then the Y one, in units across the
/// pad. Relative movement counts in these units.
const RESOLUTION: u16 = 0x066E;
/// One byte each: the gestures of one finger, then of two.
const GESTURES: u16 = 0x06B7;
/// Writing anything here closes the window.
const END_COMMS: u16 = 0xEEEE;

/// `SYSTEM_CONTROL_0`: the host has seen that the chip restarted.
const ACK_RESET: u8 = 0b1000_0000;
/// `SYSTEM_CONTROL_1`: restart now.
const RESET: u8 = 0b10;
/// `SYSTEM_CONFIG_0`: adjust to its surroundings again when they change.
const REATI: u8 = 0b100;
/// `SYSTEM_CONFIG_1`: open a window only when something happened. Off: one
/// every cycle, as a driver without RDY needs.
const EVENT_MODE: u8 = 0b1;
/// `XY_CONFIG_0`: ignore a palm.
const PALM_REJECT: u8 = 0b1000;
/// System info 0: the chip restarted since the host last said it saw.
const SHOW_RESET: u8 = 0b1000_0000;

/// What the product number reads on each chip.
const IQS550: u16 = 40;
const IQS572: u16 = 58;

/// Milliseconds a cycle takes, in every mode it uses.
const CYCLE_MS: u8 = 10;
/// Counts of movement per inch, as a Cirque's: about 12 per millimetre, so
/// pads feel the same and taps' travel means the same.
const COUNTS_PER_INCH: u32 = 300;

/// How often the chip is asked for a cycle's findings.
const POLL: Duration = Duration::from_millis(2);
/// How long to wait before trying a chip that did not answer again.
const RETRY: Duration = Duration::from_secs(1);
/// How long the chip takes to restart.
const RESTART: Duration = Duration::from_millis(100);
/// Longest wait for one transfer on the bus. A register access takes well
/// under a millisecond, but the chip holds the clock until its window
/// opens: up to a cycle (measured 11 ms), and once after it is set up,
/// while it calibrates (measured 93 ms). One that does not end would stop
/// the driver without a word.
const TRANSFER: Duration = Duration::from_millis(200);
/// Longest wait for a window, while setting the chip up or reading it. It
/// opens every cycle; one that does not for this long is gone.
const WINDOW: Duration = Duration::from_millis(500);

/// A trackpad module, by the product number of its chip.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Module {
    Tps65,
    Tps43,
}

impl Module {
    fn of(product: u16) -> Option<Self> {
        match product {
            IQS550 => Some(Module::Tps65),
            IQS572 => Some(Module::Tps43),
            _ => None,
        }
    }

    /// Width and height of the touch area, in mm.
    fn size_mm(self) -> (u32, u32) {
        match self {
            Module::Tps65 => (65, 49),
            Module::Tps43 => (43, 40),
        }
    }

    /// The resolution, X then Y, that gives [`COUNTS_PER_INCH`].
    fn resolution(self) -> (u16, u16) {
        let (width, height) = self.size_mm();
        let units = |mm: u32| (mm * COUNTS_PER_INCH * 10 / 254) as u16;
        (units(width), units(height))
    }
}

/// An Azoteq trackpad on an I2C bus it may share.
pub struct Iqs5xx<B> {
    bus: B,
    /// What counts as a tap, from the pointer's settings.
    tap: TapConfig,
}

impl<B: I2c> Iqs5xx<B> {
    pub fn new(bus: B, tap: TapConfig) -> Self {
        Self { bus, tap }
    }
}

impl<B: I2c> PointingDevice for Iqs5xx<B> {
    /// A chip that does not answer is tried again every second. Ends only
    /// when a transfer does not end: retrying on that bus would not help.
    async fn run(&mut self, report: Report<'_>) -> BusStuck {
        loop {
            let problem = match start(&mut self.bus).await {
                Ok(module) => {
                    log::info!("trackpad found: {module:?}");
                    report.set_found(true);
                    let Err(problem) = track(report, &mut self.bus, self.tap).await;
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
enum Problem<E> {
    Bus(E),
    /// A transfer on the bus did not end in time.
    Timeout,
    /// No window opened in time: nothing answers.
    NoWindow,
    /// Something answered, but not a chip of a module we know: the product
    /// number it read.
    Unknown(u16),
    /// The chip restarted by itself and lost its settings.
    Restarted,
}

/// A [`Problem`] in words, for the log.
struct Described<'a, E>(&'a Problem<E>);

impl<E: core::fmt::Debug> core::fmt::Display for Described<'_, E> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self.0 {
            Problem::Bus(error) => write!(f, "no answer: {error:?}"),
            Problem::Timeout => write!(f, "a transfer on the bus did not end"),
            Problem::NoWindow => write!(f, "no answer at 0x{ADDRESS:02x}"),
            Problem::Unknown(product) => write!(f, "it reads product number {product}, not a TPS43's or TPS65's"),
            Problem::Restarted => write!(f, "it restarted, so it lost its settings"),
        }
    }
}

/// Check the chip is there, restart it, and set it up. Returns the module.
async fn start<B: I2c>(bus: &mut B) -> Result<Module, Problem<B::Error>> {
    let module = identify(bus).await?;
    // From a known state: the chip keeps power, and what an earlier run set,
    // across a restart of the driver or the firmware. It does not answer
    // this write once it starts restarting.
    let _ = write(bus, SYSTEM_CONTROL_1, &[RESET]).await;
    Timer::after(RESTART).await;
    identify(bus).await?;
    write(bus, SYSTEM_CONTROL_0, &[ACK_RESET]).await?;
    write(bus, REPORT_RATES, &[0, CYCLE_MS, 0, CYCLE_MS, 0, CYCLE_MS]).await?;
    write(bus, IDLE_MODE_TIMEOUT, &[255]).await?;
    let config = read_byte(bus, SYSTEM_CONFIG_0).await?;
    write(bus, SYSTEM_CONFIG_0, &[config | REATI]).await?;
    let config = read_byte(bus, SYSTEM_CONFIG_1).await?;
    write(bus, SYSTEM_CONFIG_1, &[config & !EVENT_MODE]).await?;
    let config = read_byte(bus, XY_CONFIG_0).await?;
    write(bus, XY_CONFIG_0, &[config | PALM_REJECT]).await?;
    // Taps are ours, as on every trackpad.
    write(bus, GESTURES, &[0, 0]).await?;
    let ([x_high, x_low], [y_high, y_low]) = {
        let (x, y) = module.resolution();
        (x.to_be_bytes(), y.to_be_bytes())
    };
    write(bus, RESOLUTION, &[x_high, x_low, y_high, y_low]).await?;
    write(bus, END_COMMS, &[0]).await?;
    Ok(module)
}

/// Wait for a window and read which module it is.
async fn identify<B: I2c>(bus: &mut B) -> Result<Module, Problem<B::Error>> {
    let deadline = Instant::now() + WINDOW;
    let mut product = [0u8; 2];
    loop {
        match read(bus, PRODUCT_NUMBER, &mut product).await {
            Ok(()) => break,
            Err(Problem::Bus(_)) => {
                if Instant::now() >= deadline {
                    return Err(Problem::NoWindow);
                }
                Timer::after_millis(1).await;
            }
            Err(problem) => return Err(problem),
        }
    }
    let product = u16::from_be_bytes(product);
    Module::of(product).ok_or(Problem::Unknown(product))
}

/// What one cycle found.
#[derive(Debug, PartialEq, Eq)]
struct Cycle {
    restarted: bool,
    fingers: u8,
    /// Movement since the cycle before; Y grows downwards.
    moved: (i32, i32),
}

impl Cycle {
    fn from(bytes: &[u8; 7]) -> Self {
        let [info_0, _info_1, fingers, x_high, x_low, y_high, y_low] = *bytes;
        let x = i16::from_be_bytes([x_high, x_low]) as i32;
        let y = i16::from_be_bytes([y_high, y_low]) as i32;
        Self { restarted: info_0 & SHOW_RESET != 0, fingers, moved: (x, y) }
    }
}

/// Hand every cycle's movement to `report` until something goes wrong.
async fn track<B: I2c>(
    report: Report<'_>,
    bus: &mut B,
    tap: TapConfig,
) -> Result<core::convert::Infallible, Problem<B::Error>> {
    let mut ticker = Ticker::every(POLL);
    let mut heard = Instant::now();
    let mut touching = false;
    let mut tap = Tap::new(tap);
    loop {
        ticker.next().await;
        let now = Instant::now();
        report.set_buttons(tap.buttons(now.as_millis()));
        let Some(cycle) = poll(bus).await? else {
            if heard.elapsed() >= WINDOW {
                return Err(Problem::NoWindow);
            }
            continue;
        };
        heard = now;
        if cycle.restarted {
            return Err(Problem::Restarted);
        }
        let now = now.as_millis();
        if cycle.fingers == 0 {
            report.set_touching(false);
            if touching {
                tap.lifted(now);
            }
            touching = false;
            continue;
        }
        report.set_touching(true);
        touching = true;
        // Only one finger moves the pointer; two or more hold still.
        let (x, y) = if cycle.fingers == 1 { cycle.moved } else { (0, 0) };
        // Upwards counts positive, as on the other trackpads, for the invert
        // settings to mean the same.
        let (x, y) = tap.touching(x, -y, now);
        if (x, y) != (0, 0) {
            report.moved(x, y);
        }
    }
}

/// What the last cycle found, or `None` outside a window (or with no chip
/// there).
async fn poll<B: I2c>(bus: &mut B) -> Result<Option<Cycle>, Problem<B::Error>> {
    let mut bytes = [0u8; 7];
    match read(bus, CYCLE, &mut bytes).await {
        Ok(()) => {}
        Err(Problem::Bus(_)) => return Ok(None),
        Err(problem) => return Err(problem),
    }
    write(bus, END_COMMS, &[0]).await?;
    Ok(Some(Cycle::from(&bytes)))
}

async fn read_byte<B: I2c>(bus: &mut B, register: u16) -> Result<u8, Problem<B::Error>> {
    let mut value = [0u8];
    read(bus, register, &mut value).await?;
    Ok(value[0])
}

/// Read `into.len()` bytes, from `register` on.
async fn read<B: I2c>(bus: &mut B, register: u16, into: &mut [u8]) -> Result<(), Problem<B::Error>> {
    transfer(bus.write_read(ADDRESS, &register.to_be_bytes(), into)).await
}

/// Write `values`, at most six, from `register` on.
async fn write<B: I2c>(bus: &mut B, register: u16, values: &[u8]) -> Result<(), Problem<B::Error>> {
    let mut bytes = [0u8; 8];
    let [high, low] = register.to_be_bytes();
    bytes[0] = high;
    bytes[1] = low;
    bytes[2..2 + values.len()].copy_from_slice(values);
    transfer(bus.write(ADDRESS, &bytes[..2 + values.len()])).await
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
    fn a_cycle_is_the_restart_flag_the_fingers_and_signed_movement() {
        let cycle = Cycle::from(&[0b1000_0000, 0, 1, 0xFF, 0xFE, 0, 3]);
        assert_eq!(cycle, Cycle { restarted: true, fingers: 1, moved: (-2, 3) });
        let cycle = Cycle::from(&[0b0000_0001, 0b1, 0, 0, 0, 0, 0]);
        assert_eq!(cycle, Cycle { restarted: false, fingers: 0, moved: (0, 0) });
    }

    #[test]
    fn a_module_is_known_by_its_product_number() {
        assert_eq!(Module::of(40), Some(Module::Tps65));
        assert_eq!(Module::of(58), Some(Module::Tps43));
        assert_eq!(Module::of(52), None);
    }

    #[test]
    fn the_resolution_gives_about_twelve_counts_a_millimetre() {
        assert_eq!(Module::Tps65.resolution(), (767, 578));
        assert_eq!(Module::Tps43.resolution(), (507, 472));
    }
}
