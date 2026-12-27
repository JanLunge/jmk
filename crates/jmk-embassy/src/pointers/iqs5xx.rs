//! An Azoteq IQS5xx trackpad (IQS550 on the TPS65 module, IQS572 on the
//! TPS43), on I2C. The chip reports how far the finger moved since its last
//! cycle, how many fingers touch and where they are;
//! [`jmk_device::gesture`] turns that into pointing, scrolling and clicks for
//! its [`GestureChannel`]. The chip's own gestures are off.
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

use core::cell::RefCell;
use core::future::Future;

use embassy_time::{
    with_timeout,
    Duration,
    Instant,
    Ticker,
    Timer,
};
use embedded_hal_async::i2c::I2c;
use jmk_device::channels::GestureChannel;
use jmk_device::gesture::{
    Fingers,
    Places,
    MOST_FINGERS,
};

use crate::pointers::BusStuck;

/// The chip's 7-bit address on I2C.
const ADDRESS: u8 = 0x74;

/// Two bytes: which chip it is.
const PRODUCT_NUMBER: u16 = 0x0000;
/// What a cycle found: system info 0 and 1, the number of fingers, then
/// relative X and Y (two bytes each, signed), then the five places for
/// fingers, [`FINGER_LEN`] bytes each: X, Y and strength (two bytes each),
/// and area. A finger keeps its place among them until it lifts, also when
/// one before it lifts.
const CYCLE: u16 = 0x000F;
const FINGER_LEN: usize = 7;
/// The X or Y of no place on the pad.
const NOWHERE: u16 = 0xFFFF;
const CYCLE_LEN: usize = 7 + MOST_FINGERS * FINGER_LEN;
const SYSTEM_CONTROL_0: u16 = 0x0431;
const SYSTEM_CONTROL_1: u16 = 0x0432;
/// How often the chip runs a cycle, in ms, two bytes each: while a finger
/// moves (active), while one rests (idle touch), with none (idle), and in the
/// two low-power modes that follow.
const REPORT_RATES: u16 = 0x057A;
/// Seconds without a touch before the chip goes to its low-power modes; 255
/// never does. A finger wakes it.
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
/// Seconds without a touch until the chip goes to its low-power modes.
const IDLE_SECONDS: u8 = 5;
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
    /// Used by `run` alone.
    bus: RefCell<B>,
}

impl<B: I2c> Iqs5xx<B> {
    pub fn new(bus: B) -> Self {
        Self { bus: RefCell::new(bus) }
    }

    /// A chip that does not answer is tried again every second. Ends only
    /// when a transfer does not end: retrying on that bus would not help.
    #[allow(clippy::await_holding_refcell_ref)]
    pub async fn run(&self, channel: &GestureChannel) -> BusStuck {
        let bus = &mut *self.bus.borrow_mut();
        loop {
            let problem = match start(bus).await {
                Ok(module) => {
                    log::info!("trackpad found: {module:?}");
                    channel.set_found(true);
                    let Err(problem) = track(channel, bus).await;
                    log::warn!("lost the trackpad: {}", Described(&problem));
                    problem
                }
                Err(problem) => {
                    log::warn!("trackpad not set up: {}", Described(&problem));
                    problem
                }
            };
            channel.set_found(false);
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
    // As fast in the low-power modes, so the first touch is not late.
    write(bus, REPORT_RATES, &[0, CYCLE_MS, 0, CYCLE_MS, 0, CYCLE_MS, 0, CYCLE_MS, 0, CYCLE_MS]).await?;
    // Only in its low-power modes does the chip learn anew what the pad reads
    // with no finger on it. Kept out of them, as QMK does, that drifts until
    // the pad misses fingers or feels some that are not there.
    write(bus, IDLE_MODE_TIMEOUT, &[IDLE_SECONDS]).await?;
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
    /// Upwards counts positive, as on the other trackpads, for the invert
    /// settings to mean the same; the chip's Y grows downwards. Unclear when
    /// what the chip says cannot be: in its low-power modes it now and then
    /// reports three fingers that are nowhere.
    fingers: Fingers,
}

impl Cycle {
    fn from(bytes: &[u8; CYCLE_LEN]) -> Self {
        let [info_0, _info_1, count, x_high, x_low, y_high, y_low, list @ ..] = bytes;
        let (list, _) = list.as_chunks::<FINGER_LEN>();
        let places: Places = core::array::from_fn(|at| list.get(at).and_then(|finger| position(finger)));
        let fingers = match count {
            0 => Fingers::Lifted,
            1 => Fingers::One {
                x: i16::from_be_bytes([*x_high, *x_low]) as i32,
                y: -(i16::from_be_bytes([*y_high, *y_low]) as i32),
            },
            count => Fingers::Several { count: *count, places },
        };
        let nowhere = list.iter().any(|finger| is_nowhere(finger));
        Self { restarted: info_0 & SHOW_RESET != 0, fingers: if nowhere { Fingers::Unclear } else { fingers } }
    }
}

/// Where the finger in one place of the chip's list is; `None` without one
/// there, which has no strength.
fn position(finger: &[u8]) -> Option<(i32, i32)> {
    let &[x_high, x_low, y_high, y_low, strength_high, strength_low, _area] = finger else { return None };
    let x = u16::from_be_bytes([x_high, x_low]) as i32;
    let y = u16::from_be_bytes([y_high, y_low]) as i32;
    ((strength_high, strength_low) != (0, 0)).then_some((x, -y))
}

/// Whether the chip feels a finger in this place of its list, but at no place
/// on the pad.
fn is_nowhere(finger: &[u8]) -> bool {
    position(finger).is_some_and(|(x, y)| x == NOWHERE as i32 || -y == NOWHERE as i32)
}

/// Hand every cycle's fingers to `channel` until something goes wrong.
async fn track<B: I2c>(channel: &GestureChannel, bus: &mut B) -> Result<core::convert::Infallible, Problem<B::Error>> {
    let mut ticker = Ticker::every(POLL);
    let mut heard = Instant::now();
    loop {
        ticker.next().await;
        let now = Instant::now();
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
        channel.fingers(cycle.fingers);
    }
}

/// What the last cycle found, or `None` outside a window (or with no chip
/// there).
async fn poll<B: I2c>(bus: &mut B) -> Result<Option<Cycle>, Problem<B::Error>> {
    let mut bytes = [0u8; CYCLE_LEN];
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

/// Write `values`, at most ten, from `register` on.
async fn write<B: I2c>(bus: &mut B, register: u16, values: &[u8]) -> Result<(), Problem<B::Error>> {
    let mut bytes = [0u8; 12];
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
    use core::cell::Cell;

    use embassy_futures::block_on;
    use embassy_futures::select::select;
    use embedded_hal_async::i2c::{
        ErrorKind,
        ErrorType,
        Operation,
    };
    use jmk_device::channels::MovementChannel;
    use jmk_proto::{
        Bus,
        Chip,
        I2cPins,
        Pin,
        Pointer,
        PointerSetting,
        PointerWiring,
        SpiPins,
    };

    use super::*;
    use crate::attachment::{
        Attachment,
        Created,
    };
    use crate::buses::Buses;
    use crate::pointers::{
        PointerAttachment,
        PointerPort,
    };
    use crate::spi::{
        Mode,
        Spi,
    };

    /// A TPS65 on the only bus: how many fingers are on it.
    #[derive(Clone, Copy)]
    struct Tps65<'a>(&'a Cell<u8>);

    impl ErrorType for Tps65<'_> {
        type Error = ErrorKind;
    }

    impl I2c for Tps65<'_> {
        async fn transaction(&mut self, _: u8, operations: &mut [Operation<'_>]) -> Result<(), ErrorKind> {
            if let [Operation::Write(register), Operation::Read(into)] = operations {
                into.fill(0);
                if **register == PRODUCT_NUMBER.to_be_bytes() {
                    into.copy_from_slice(&IQS550.to_be_bytes());
                }
                if **register == CYCLE.to_be_bytes() {
                    into[2] = self.0.get();
                }
            }
            Ok(())
        }
    }

    struct NoSpi;

    impl Spi for NoSpi {
        fn select(&mut self, _: bool) {}
        fn exchange(&mut self, _: u8) -> u8 {
            0
        }
    }

    impl PointerPort for Tps65<'_> {
        type SpiDevice = NoSpi;
        type I2c = Self;
        fn open_spi(&mut self, _: SpiPins, _: Mode) -> NoSpi {
            unreachable!("it is on I2C")
        }
        fn open_i2c(&mut self, _: Pin, _: Pin) -> Option<Self> {
            Some(*self)
        }
    }

    #[test]
    fn a_finger_that_lands_and_lifts_is_reported_in_that_order() {
        let count = Cell::new(0);
        let buses = Buses::new(Tps65(&count));
        let trackpad = Iqs5xx::new(buses.i2c(2, 3).unwrap());
        let channel = GestureChannel::default();
        block_on(select(trackpad.run(&channel), async {
            while !channel.found() {
                Timer::after_millis(1).await;
            }
            for fingers in [0, 1, 0] {
                count.set(fingers);
                Timer::after_millis(10).await;
            }
        }));
        let (none, one) = (Fingers::Lifted, Fingers::One { x: 0, y: 0 });
        assert_eq!([(); 4].map(|()| channel.next()), [Some(none), Some(one), Some(none), None]);
    }

    #[test]
    fn a_tap_on_the_chip_arrives_as_a_click_without_the_main_loop() {
        let count = Cell::new(0);
        let buses = Buses::new(Tps65(&count));
        let mut pointer = Pointer::new(PointerWiring::new(Chip::Iqs5xx, Bus::I2c(I2cPins { sda: 2, scl: 3 })));
        // The button lets go soon, and is not held in case of a drag.
        pointer.settings.push(PointerSetting::TapDragMs(0)).unwrap();
        let Created::Device(trackpad) = PointerAttachment::create(&pointer, &buses) else { panic!("not created") };
        let channel = MovementChannel::default();
        trackpad.configure(&pointer, &channel);
        block_on(select(trackpad.run(&channel), async {
            while !channel.found() {
                Timer::after_millis(1).await;
            }
            count.set(1);
            Timer::after_millis(30).await;
            count.set(0);
            let click = async {
                while channel.buttons() != 0b001 {
                    Timer::after_millis(1).await;
                }
            };
            assert!(with_timeout(Duration::from_millis(500), click).await.is_ok());
            Timer::after_millis(100).await;
            assert_eq!(channel.buttons(), 0);
        }));
    }

    #[test]
    fn a_cycle_is_the_restart_flag_and_one_fingers_signed_movement() {
        let cycle = |start: [u8; 7]| {
            let mut bytes = [0u8; CYCLE_LEN];
            bytes[..7].copy_from_slice(&start);
            Cycle::from(&bytes)
        };
        let moved = cycle([0b1000_0000, 0, 1, 0xFF, 0xFE, 0, 3]);
        assert_eq!(moved, Cycle { restarted: true, fingers: Fingers::One { x: -2, y: -3 } });
        let empty = cycle([0b0000_0001, 0b1, 0, 0, 0, 0, 0]);
        assert_eq!(empty, Cycle { restarted: false, fingers: Fingers::Lifted });
    }

    #[test]
    fn fingers_are_where_the_chip_lists_them() {
        let first = [1, 0x2C, 0, 100, 0, 9, 4];
        let second = [0, 50, 2, 0, 1, 0, 4];
        let nobody = [0xFF, 0xFF, 0xFF, 0xFF, 0, 0, 0];
        let cycle = |count: u8, list: [[u8; FINGER_LEN]; MOST_FINGERS]| {
            let mut bytes = [0u8; CYCLE_LEN];
            bytes[2] = count;
            bytes[7..].copy_from_slice(list.as_flattened());
            Cycle::from(&bytes).fingers
        };
        let (a, b) = (Some((300, -100)), Some((50, -512)));
        let both = [a, b, None, None, None];
        let list = [first, second, nobody, nobody, nobody];
        assert_eq!(cycle(2, list), Fingers::Several { count: 2, places: both });
        // Of three, the first lifted: the two left keep their places.
        let list = [nobody, second, first, nobody, nobody];
        assert_eq!(cycle(2, list), Fingers::Several { count: 2, places: [None, b, a, None, None] });
        // As read from a TPS65 in low power, with nothing on it.
        let nowhere = [0, 0, 0xFF, 0xFF, 0xFF, 0xFF, 0];
        assert_eq!(cycle(3, [nowhere, nowhere, nobody, nobody, nobody]), Fingers::Unclear);
        assert_eq!(cycle(3, [first, second, nowhere, nobody, nobody]), Fingers::Unclear);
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
