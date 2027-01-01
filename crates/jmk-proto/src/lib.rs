//! Data model and wire protocol shared by the firmware and the configurator.
//!
//! Messages are serialised with postcard and split into fixed-size HID
//! reports by [`frame`].
#![cfg_attr(not(test), no_std)]
// A panic stops the keys until the watchdog restarts the chip, so code that
// runs on a keyboard has no unwrap or expect; tests may.
#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used))]

pub mod frame;

pub use heapless::{
    String,
    Vec,
};
use jmk_core::{
    Action,
    Combo,
    ComboOptions,
    HoldTapProfile,
    MacroStep,
    TapDance,
    Wireless,
};
use serde::{
    Deserialize,
    Serialize,
};

/// 2 added the layer events and [`Request::HoldLow`]; 3 added lighting; 4 layer colours;
/// 11 combo options, more groups of switches and [`Request::SetDoubles`]; from 12 the
/// halves of a split share what their lights show; 13 lights that show a state;
/// 14 layers that are on while others are; 15 [`Request::SetScan`]; 16 [`Request::Peer`];
/// 17 mouse keys; 18 [`Request::SetPointing`]; 19 [`Request::HostScroll`]; 20 keys made
/// of two rectangles, [`Request::SetKeyParts`]; 21 [`Request::WatchLog`]; 22 [`LinkConfig::Ble`]
/// with a main half; 23 [`jmk_core::Basic::Wireless`], [`Request::SetPower`] and
/// [`Request::GetBattery`]; 24 [`Effect::Ripple`] and [`Request::SetLightPower`];
/// 25 [`Shows::TopLayer`], [`Request::SetIndicatorLevels`] and 16 indicators;
/// 26 [`Request::FindSensors`]; 27 a list of pointers,
/// [`Request::SetPointers`], which replaced [`Request::GetPointing`] and
/// [`Request::SetPointing`]; those still work on the first trackball;
/// 28 [`Request::GetWireless`] and [`Request::Wireless`];
/// 29 where the keys go, in [`WirelessStatus`];
/// 30 lights that show Bluetooth, [`Shows::Profile`] and after, and
/// [`Request::ForgetOtherHalf`]; 31 a pointer is a chip on a bus, with a
/// ready pin ([`PointerWiring`]), in [`Request::SetPointers`] and
/// [`Response::Pointers`]. An app for 27 to 30 sends the shape before, which
/// this firmware does not read: it must not set pointers;
/// 32 [`jmk_core::Basic::OneShotKey`], [`jmk_core::Basic::OneShotLayer`]
/// and an OLED display, [`Request::SetDisplay`]; 33 how the display looks
/// and when it dims and goes dark, [`Request::SetDisplayLook`], and a
/// picture for it, [`Request::SetDisplayPicture`]; 34 tap dances,
/// [`jmk_core::Action::TapDance`] and [`Request::SetTapDance`]; 35 encoders in
/// the matrix, [`Request::SetEncoders`]; 36 [`jmk_core::Basic::StepLayer`];
/// 37 lights that differ by layer, [`Request::SetLayerLights`]; 38 keys for the
/// lights, [`jmk_core::Basic::Lighting`], and [`LayerLight::Keys`].
pub const PROTOCOL_VERSION: u16 = 38;

/// Hosts a keyboard with a radio stays paired with, one per profile; see
/// [`jmk_core::Wireless`].
pub const BLUETOOTH_PROFILES: u8 = 4;

/// What runs on the keyboard, as the app compares it with the firmware it
/// carries to offer an update. Count it up with every change to the firmware
/// that a keyboard should get, also one that leaves the protocol alone.
pub const FIRMWARE_VERSION: (u8, u8, u8) = (0, 20, 0);

pub const MAX_KEYS: usize = 128;
pub const MAX_LAYERS: usize = 8;
pub const MAX_COMBOS: usize = 16;
pub const MAX_HOLD_TAP_PROFILES: usize = 4;
/// Tap dances a keymap holds; see [`jmk_core::TapDance`].
pub const MAX_TAP_DANCES: usize = 16;
pub const MAX_MATRIX_ROWS: usize = 16;
pub const MAX_MATRIX_COLS: usize = 24;
/// Bytes of text in one [`Event::Log`]; longer messages are cut short.
pub const MAX_LOG_TEXT: usize = 120;
pub const MAX_DIRECT_PINS: usize = 64;
/// Groups of switches a board can have besides its first one.
pub const MAX_MORE_WIRING: usize = 7;
/// Positions a board can have that read a switch a second time.
pub const MAX_DOUBLES: usize = 16;
pub const MAX_RESERVED_PINS: usize = 32;
pub const MAX_PROBE_PINS: usize = 48;
pub const MAX_CONTACTS: usize = 16;
pub const MAX_ENCODERS: usize = 4;
pub const MAX_MACROS: usize = 16;
/// Steps shared by all macros.
pub const MAX_MACRO_STEPS: usize = 512;
pub const MACRO_STEPS_PER_CHUNK: usize = 32;
/// Bytes of UTF-8 in the name of a macro.
pub const MAX_MACRO_NAME: usize = 16;
/// Keys in one row of letters.
pub const LETTER_ROW_KEYS: usize = 10;
/// The key positions of the top, home and bottom row of letters, left to
/// right. Empty rows when the user never said where the letters are.
pub type LetterRows = [Vec<u8, LETTER_ROW_KEYS>; 3];
pub const LAYOUT_KEYS_PER_CHUNK: usize = 16;
/// Keys that can have a second rectangle, like an ISO Enter. A keyboard has
/// a handful at most; all of them fit in one message.
pub const MAX_KEY_PARTS: usize = 16;
pub const MAX_NAME: usize = 32;
/// Lights on one chain.
pub const MAX_LEDS: usize = 120;
/// Lights that show a state.
pub const MAX_INDICATORS: usize = 16;
/// Actions per keymap read/write message.
pub const ACTIONS_PER_CHUNK: usize = 16;
/// Largest serialised message in either direction.
pub const MAX_MESSAGE: usize = 512;
/// Largest message for the other half of a split that fits into
/// [`Request::Peer`], and from it into [`Event::Peer`].
pub const MAX_PEER_MESSAGE: usize = MAX_MESSAGE - 8;

/// A GPIO number in the microcontroller's own numbering
/// (RP2040: GPIO n; nRF52840: P0.n = n, P1.n = 32 + n).
pub type Pin = u8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DiodeDirection {
    /// Rows are driven low one at a time, columns are read.
    Col2Row,
    /// Columns are driven low one at a time, rows are read.
    Row2Col,
    /// Two switches per crossing, their diodes pointing opposite ways (a
    /// "duplex" matrix). Scanned once in each direction.
    Both,
}

/// How the switches are wired. Key positions are numbered in the order given
/// in each variant's documentation.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum MatrixConfig {
    #[default]
    None,
    /// One pin per switch. Position = index into `pins`.
    Direct {
        pins: Vec<Pin, MAX_DIRECT_PINS>,
        /// Switches connect the pin to supply instead of ground.
        active_high: bool,
    },
    /// Row/column matrix. Position = row * cols.len() + col. With diodes
    /// both ways the switches found by driving the rows come first, then
    /// as many again for those found by driving the columns.
    Matrix { rows: Vec<Pin, MAX_MATRIX_ROWS>, cols: Vec<Pin, MAX_MATRIX_COLS>, diodes: DiodeDirection },
}

impl MatrixConfig {
    pub fn key_count(&self) -> usize {
        match self {
            MatrixConfig::None => 0,
            MatrixConfig::Direct { pins, .. } => pins.len(),
            MatrixConfig::Matrix { rows, cols, diodes } => {
                rows.len() * cols.len() * if *diodes == DiodeDirection::Both { 2 } else { 1 }
            }
        }
    }

    pub fn pins(&self) -> impl Iterator<Item = Pin> + '_ {
        let (a, b): (&[Pin], &[Pin]) = match self {
            MatrixConfig::None => (&[], &[]),
            MatrixConfig::Direct { pins, .. } => (pins, &[]),
            MatrixConfig::Matrix { rows, cols, .. } => (rows, cols),
        };
        a.iter().chain(b).copied()
    }
}

/// An encoder on two pins of its own, as [`HardwareConfig`] carries it; see [`Encoder`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EncoderConfig {
    pub a: Pin,
    pub b: Pin,
    /// Signal changes per click, usually 4 (sometimes 2).
    pub steps_per_detent: u8,
}

/// A rotary encoder. Each one adds two positions after the switches:
/// counter-clockwise, then clockwise. A detent acts as a tap on that position.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Encoder {
    /// What the contact connects, as wiring detection reports it: a pin of its
    /// own to ground, or a crossing of the matrix, as on the Cheapino v2.
    pub a: Contact,
    pub b: Contact,
    /// Signal changes per click, usually 4 (sometimes 2).
    pub steps_per_detent: u8,
}

impl Encoder {
    /// The pins that only this encoder uses.
    pub fn own_pins(&self) -> impl Iterator<Item = Pin> {
        [self.a, self.b].into_iter().filter_map(|contact| match contact {
            Contact::Ground(pin) => Some(pin),
            _ => None,
        })
    }
}

impl From<EncoderConfig> for Encoder {
    fn from(EncoderConfig { a, b, steps_per_detent }: EncoderConfig) -> Self {
        Encoder { a: Contact::Ground(a), b: Contact::Ground(b), steps_per_detent }
    }
}

/// The board's encoders. Kept apart from [`HardwareConfig`] like
/// [`MoreWiring`], so that older saves still read.
pub type Encoders = Vec<Encoder, MAX_ENCODERS>;

/// How two halves talk to each other.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum LinkConfig {
    /// Serial cable, each side's `tx` wired to the other's `rx`.
    Uart { tx: Pin, rx: Pin },
    /// Bluetooth between the halves (chips with a radio only). The main half
    /// is the one computers connect to over Bluetooth, and it connects to
    /// the other half; exactly one of the two has `main` set. Which half
    /// holds the first positions has nothing to do with it.
    ///
    /// Up to protocol 21 this kind carried nothing. No firmware accepted it
    /// then and no configurator sent it, so nothing stored or sent before
    /// can hold the old form.
    Ble { main: bool },
    /// Serial over a single wire that joins the same kind of pin on both
    /// halves. The halves take turns: nobody holds the wire high, so two
    /// talking at once cannot harm each other.
    Wire { pin: Pin },
}

/// Whether this board is one half of a split keyboard.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum SplitConfig {
    /// A keyboard in one piece.
    #[default]
    None,
    /// One half. Both halves hold the whole keymap, and the one a computer
    /// is listening to does the typing for both. `offset` is where this
    /// half's positions start in the keymap: 0 for the first half, the
    /// first half's number of positions for the second.
    Half { link: LinkConfig, offset: u16 },
}

impl SplitConfig {
    pub fn link(&self) -> Option<LinkConfig> {
        match self {
            SplitConfig::None => None,
            SplitConfig::Half { link, .. } => Some(*link),
        }
    }

    /// Where this board's positions start in the keymap.
    pub fn offset(&self) -> usize {
        match self {
            SplitConfig::None => 0,
            SplitConfig::Half { offset, .. } => *offset as usize,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HardwareConfig {
    pub matrix: MatrixConfig,
    /// Pins wired to displays, LEDs, power circuits and the like. Scanning
    /// and wiring detection never touch them.
    pub reserved_pins: Vec<Pin, MAX_RESERVED_PINS>,
    pub debounce_ms: u8,
    /// Encoders on pins of their own, as saves up to protocol 34 hold them and
    /// configurators may still send them. The firmware moves them to
    /// [`Encoders`] and leaves this empty.
    pub encoders: Vec<EncoderConfig, MAX_ENCODERS>,
    pub split: SplitConfig,
}

/// Further groups of switches on the same board, for one that mixes wiring
/// styles: a matrix with a few keys on pins of their own, say. Their
/// positions follow those of [`HardwareConfig::matrix`], group after group.
/// Kept apart from [`HardwareConfig`] so that older firmware and saves still
/// read.
pub type MoreWiring = Vec<MatrixConfig, MAX_MORE_WIRING>;

/// Positions the board never reports, counted like its own switches (before
/// [`SplitConfig::Half::offset`]). A switch without a diode in a matrix read
/// in both directions closes both positions of its crossing; the second of
/// them is listed here, so the switch is one key.
pub type Doubles = Vec<u16, MAX_DOUBLES>;
/// How this board's own switches are read, beyond which pins they use. Kept
/// apart from [`HardwareConfig`] like [`MoreWiring`], so that older firmware
/// and saves still read.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanConfig {
    /// Positions of this board's own switches (counted from 0 on each half)
    /// that read closed at rest and open while pressed: light-beam and other
    /// sensor keys whose output works the other way round, like the centre
    /// key of a Svalboard finger cluster. Ascending, each at most once.
    pub inverted: Vec<u8, MAX_KEYS>,
    /// Microseconds to wait after pulling a matrix line low before reading
    /// it, which is also the time the line before has to go quiet; 0 for the
    /// usual few. Keys whose sensors get their power through the line need
    /// longer. Every line waits this long on every scan, once a millisecond.
    pub settle_us: u16,
    /// Hold the matrix lines that are not being read high, instead of
    /// leaving them to the weak pull-ups. For lines that switch power to
    /// sensors through a transistor (the Svalboard's rows): a pull-up is too
    /// weak to switch them off, and every cluster then shows every key. The
    /// firmware drives a pin high only for this, and only on the lines it
    /// pulls low to read, so nothing else may drive them. Not for a matrix
    /// read in both directions.
    pub drive_idle_high: bool,
}

impl ScanConfig {
    /// The longest wait between lines the firmware accepts.
    pub const MAX_SETTLE_US: u16 = 200;
}

/// The four pins of an SPI device, such as a trackball's sensor. Called
/// `SensorWiring` up to protocol 30; the same bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpiPins {
    /// Clock, data to the sensor, data from it, and chip select.
    pub sck: Pin,
    pub mosi: Pin,
    pub miso: Pin,
    pub cs: Pin,
}

impl SpiPins {
    pub fn pins(&self) -> [Pin; 4] {
        [self.sck, self.mosi, self.miso, self.cs]
    }
}

/// The sensors the firmware knows, as found on the board.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SensorModel {
    Pmw3360,
    Pmw3389,
}

impl SensorModel {
    /// The sensitivity it can be set to, in counts per inch, and the step.
    pub const fn cpi_range(self) -> (u16, u16, u16) {
        match self {
            SensorModel::Pmw3360 => (100, 12_000, 100),
            SensorModel::Pmw3389 => (50, 16_000, 50),
        }
    }
}

/// A device that answered on I2C, and the pins it answered on; see
/// [`Request::FindSensors`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FoundSensor {
    /// Its 7-bit address, which says what it is (0x2A a Cirque Pinnacle,
    /// 0x74 an Azoteq IQS5xx).
    pub address: u8,
    pub sda: Pin,
    pub scl: Pin,
}

/// Devices a [`Response::Sensors`] lists at most.
pub const MAX_FOUND_SENSORS: usize = 16;

/// The one trackball of a board, as firmware before the list of pointers
/// kept it. Still read from old saves (each becomes a [`Pointer`]) and
/// still in [`Request::SetPointing`], which older apps send.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PointingConfig {
    /// `None` for a board without one.
    pub sensor: Option<SpiPins>,
    /// Counts per inch the sensor reports; rounded to what it can do.
    pub cpi: u16,
    /// How the sensor sits: its axes are swapped first, then turned round.
    /// Right and down are positive afterwards.
    pub swap_xy: bool,
    pub invert_x: bool,
    pub invert_y: bool,
    /// The ball turns the wheel instead of moving the pointer. A key can
    /// swap the roles of the two balls of a split; see
    /// [`jmk_core::PointingKey::SwapRoles`].
    pub scroll: bool,
    /// Sensor counts per step of the wheel while scrolling.
    pub scroll_counts: u8,
}

impl PointingConfig {
    pub const DEFAULT_CPI: u16 = 800;
    pub const DEFAULT_SCROLL_COUNTS: u8 = 40;
    pub const NONE: PointingConfig = PointingConfig {
        sensor: None,
        cpi: Self::DEFAULT_CPI,
        swap_xy: false,
        invert_x: false,
        invert_y: false,
        scroll: false,
        scroll_counts: Self::DEFAULT_SCROLL_COUNTS,
    };
}

impl Default for PointingConfig {
    fn default() -> Self {
        Self::NONE
    }
}

/// [`Response::Pointing`]: the configuration and the sensor found with it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PointingStatus {
    pub config: PointingConfig,
    /// `None` while no sensor answers on the configured pins.
    pub found: Option<SensorModel>,
}

impl PointingConfig {
    /// The trackball as the first entry of a list of pointers, if there is one.
    pub fn pointer(&self) -> Option<Pointer> {
        let Self { sensor, cpi, swap_xy, invert_x, invert_y, scroll, scroll_counts } = self.clone();
        Some(Pointer {
            wiring: PointerWiring::new(Chip::Pmw33xx, Bus::Spi(sensor?)),
            cpi,
            swap_xy,
            invert_x,
            invert_y,
            scroll,
            scroll_counts,
            settings: Vec::new(),
        })
    }
}

/// Pointing devices a board (each half of a split) holds at most.
pub const MAX_POINTERS: usize = 4;

/// The chip of a pointing device.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Chip {
    /// A PixArt PMW3360 or PMW3389 trackball sensor, on SPI. The firmware
    /// tells the two apart by what they report.
    Pmw33xx,
    /// A Cirque Pinnacle trackpad, on I2C (at its address 0x2A) or on SPI,
    /// as the module is set.
    Cirque,
    /// An Azoteq IQS5xx trackpad (TPS43, TPS65), on I2C at its address 0x74.
    Iqs5xx,
}

impl Chip {
    pub const ALL: [Chip; 3] = [Chip::Pmw33xx, Chip::Cirque, Chip::Iqs5xx];

    /// Whether the chip talks over this bus.
    pub fn takes(self, bus: &Bus) -> bool {
        match (self, bus) {
            (Chip::Pmw33xx, Bus::Spi(_)) | (Chip::Cirque, _) | (Chip::Iqs5xx, Bus::I2c(_)) => true,
            (Chip::Pmw33xx, Bus::I2c(_)) | (Chip::Iqs5xx, Bus::Spi(_)) => false,
        }
    }

    /// Where it answers on I2C, for a chip that talks I2C.
    pub fn address(self) -> Option<u8> {
        match self {
            Chip::Pmw33xx => None,
            Chip::Cirque => Some(0x2A),
            Chip::Iqs5xx => Some(0x74),
        }
    }

    /// Whether the firmware tells several fingers on it apart: two scroll,
    /// and taps with two or three are the other mouse buttons.
    pub fn sees_several_fingers(self) -> bool {
        match self {
            Chip::Pmw33xx | Chip::Cirque => false,
            Chip::Iqs5xx => true,
        }
    }
}

/// The two pins of an I2C bus.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct I2cPins {
    pub sda: Pin,
    pub scl: Pin,
}

/// The wires a pointing device talks over.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Bus {
    /// Two pins, which other I2C devices may share at other addresses.
    I2c(I2cPins),
    /// Four pins of its own.
    Spi(SpiPins),
}

impl Bus {
    /// Its pins: SDA and SCL, or the four of SPI.
    pub fn pins(&self) -> Vec<Pin, 4> {
        match *self {
            Bus::I2c(I2cPins { sda, scl }) => Vec::from_slice(&[sda, scl]).unwrap_or_default(),
            Bus::Spi(wiring) => Vec::from_slice(&wiring.pins()).unwrap_or_default(),
        }
    }
}

/// What a pointing device is, and how it is wired.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PointerWiring {
    pub chip: Chip,
    pub bus: Bus,
    /// The chip's "data waiting" output (a PMW's MOTION, a Cirque's DR), if
    /// it is wired. It counts as a used pin; the drivers do not read it yet.
    pub ready: Option<Pin>,
}

impl PointerWiring {
    /// A device without a ready pin.
    pub const fn new(chip: Chip, bus: Bus) -> Self {
        Self { chip, bus, ready: None }
    }

    /// Whether the chip talks over its bus. A wiring that does not is
    /// refused.
    pub fn fits(&self) -> bool {
        self.chip.takes(&self.bus)
    }

    /// The I2C bus it sits on, as (SDA, SCL), if it is an I2C device.
    pub fn i2c(&self) -> Option<(Pin, Pin)> {
        match self.bus {
            Bus::I2c(I2cPins { sda, scl }) => Some((sda, scl)),
            Bus::Spi(_) => None,
        }
    }

    /// Its I2C address, if it is an I2C device. Two devices on one bus need
    /// different ones.
    pub fn address(&self) -> Option<u8> {
        self.i2c().and(self.chip.address())
    }

    /// The pins of its bus.
    pub fn bus_pins(&self) -> Vec<Pin, 4> {
        self.bus.pins()
    }

    /// Every pin it uses: its bus's and its ready pin.
    pub fn pins(&self) -> Vec<Pin, 5> {
        let mut pins: Vec<Pin, 5> = self.bus_pins().into_iter().collect();
        if let Some(pin) = self.ready {
            let _ = pins.push(pin);
        }
        pins
    }
}

/// Settings a pointer holds at most.
pub const MAX_POINTER_SETTINGS: usize = 16;

/// A setting of a pointing device beyond [`Pointer`]'s fields. A pointer
/// lists only the settings it changes from their defaults, each at most once.
///
/// The list grows without changing the format: a new setting goes at the end.
/// A payload never changes; a setting whose meaning or range must change gets
/// a new variant, and the old one is still read (from saves and older apps).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum PointerSetting {
    /// How quickly a glide slows down: the share of its speed lost per 10 ms
    /// step, in 1/32 percent. Default 102. 0 never slows: the movement
    /// cruises on until a finger touches again.
    GlideFriction(u16),
    /// The speed a finger must have when it lifts for the movement to glide
    /// on: counts per 10 ms, over the last 50 ms. Default 10. `u16::MAX`:
    /// never glides.
    GlideSpeedThreshold(u16),
    /// A tap is a touch shorter than this, in ms. Default 200. 0: no taps.
    TapMs(u16),
    /// Counts a finger may move during a tap. Default 10.
    TapTravel(u16),
    /// How long after a tap a touch that moves drags (the button held until
    /// it lifts), in ms. A tap holds the button this long, or until the next
    /// tap. Default 200. 0: no drags, and a tap only clicks.
    TapDragMs(u16),
    /// Not used yet: the movement turned clockwise by this much, in tenths
    /// of a degree (-1800 to 1800), after `swap_xy` and the inverts; for a
    /// trackpad mounted at an angle.
    Rotation(i16),
}

impl PointerSetting {
    /// Whether its value is one the firmware takes.
    pub fn fits(&self) -> bool {
        match *self {
            PointerSetting::Rotation(tenths) => (-1800..=1800).contains(&tenths),
            PointerSetting::GlideFriction(_)
            | PointerSetting::GlideSpeedThreshold(_)
            | PointerSetting::TapMs(_)
            | PointerSetting::TapTravel(_)
            | PointerSetting::TapDragMs(_) => true,
        }
    }

    /// Whether the two are the same setting, whatever their values.
    pub fn same_kind(&self, other: &Self) -> bool {
        core::mem::discriminant(self) == core::mem::discriminant(other)
    }
}

/// A pointing device of this board: a trackball, a trackpad. Each half of a
/// split has its own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pointer {
    pub wiring: PointerWiring,
    /// Counts per inch a trackball's sensor reports; rounded to what it can
    /// do. A trackpad has its own fixed resolution.
    pub cpi: u16,
    /// How it sits: its axes are swapped first, then turned round. Right and
    /// down are positive afterwards.
    pub swap_xy: bool,
    pub invert_x: bool,
    pub invert_y: bool,
    /// It turns the wheel instead of moving the pointer. A key can swap the
    /// roles; see [`jmk_core::PointingKey::SwapRoles`].
    pub scroll: bool,
    /// Counts per step of the wheel while scrolling.
    pub scroll_counts: u8,
    /// Its other settings, those changed from their defaults; see
    /// [`PointerSetting`].
    pub settings: Vec<PointerSetting, MAX_POINTER_SETTINGS>,
}

impl Pointer {
    /// A pointer with the usual settings.
    pub const fn new(wiring: PointerWiring) -> Self {
        Pointer {
            wiring,
            cpi: PointingConfig::DEFAULT_CPI,
            swap_xy: false,
            invert_x: false,
            invert_y: false,
            scroll: false,
            scroll_counts: PointingConfig::DEFAULT_SCROLL_COUNTS,
            settings: Vec::new(),
        }
    }

    /// Whether its settings are ones the firmware takes: each in range, and
    /// none twice.
    pub fn settings_fit(&self) -> bool {
        let settings = &self.settings;
        settings
            .iter()
            .enumerate()
            .all(|(at, setting)| setting.fits() && !settings[..at].iter().any(|before| before.same_kind(setting)))
    }

    /// A trackball as firmware before the list of pointers kept its one;
    /// `None` for a pointing device that is not a trackball.
    pub fn pointing(&self) -> Option<PointingConfig> {
        let Self { wiring, cpi, swap_xy, invert_x, invert_y, scroll, scroll_counts, .. } = *self;
        let PointerWiring { chip: Chip::Pmw33xx, bus: Bus::Spi(sensor), ready: None } = wiring else { return None };
        Some(PointingConfig { sensor: Some(sensor), cpi, swap_xy, invert_x, invert_y, scroll, scroll_counts })
    }
}

/// A pointing device as [`Response::Pointers`] lists it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PointerStatus {
    pub pointer: Pointer,
    /// It answers on its pins.
    pub found: bool,
}

/// The chip behind a small OLED display. Both take the same commands, but
/// the SH1106 keeps 132 columns of which the screen shows the middle 128.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DisplayController {
    Ssd1306,
    Sh1106,
}

impl DisplayController {
    /// Whether the firmware drives it over this bus. Both chips also have an
    /// SPI mode, which no driver takes yet.
    pub fn takes(self, bus: &Bus) -> bool {
        matches!(bus, Bus::I2c(_))
    }
}

/// Characters of a layer's name a display has room for.
pub const MAX_DISPLAY_NAME: usize = 10;

/// An OLED display, 128 pixels wide. Like a pointing device
/// ([`PointerWiring`]) it is a chip on a bus; the firmware drives it on I2C,
/// where other devices (a trackpad) may share its two pins. The app chooses
/// what it shows from a few widgets; the firmware draws them. Each half of a
/// split has its own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisplayConfig {
    pub bus: Bus,
    /// Its 7-bit I2C address: 0x3C, or 0x3D when the module is set to it.
    pub address: u8,
    pub controller: DisplayController,
    /// 32 or 64 pixels.
    pub height: u8,
    /// Turned round by 180 degrees.
    pub flip: bool,
    /// What it shows, one bit each: [`DisplayConfig::LAYER`] and the others.
    pub widgets: u8,
    /// What to call each layer, by its number; a layer without a name shows
    /// as "Layer 2". Printable ASCII; other characters show as "?".
    pub layer_names: Vec<String<MAX_DISPLAY_NAME>, MAX_LAYERS>,
}

impl DisplayConfig {
    /// The active layer, by its name.
    pub const LAYER: u8 = 1;
    /// The modifiers held.
    pub const MODS: u8 = 2;
    /// Whether Caps Lock is on.
    pub const CAPS: u8 = 4;
    /// On a split: which half this is, and whether the other one is there.
    pub const HALF: u8 = 8;
    pub const ALL_WIDGETS: u8 = 15;
    pub const ADDRESSES: [u8; 2] = [0x3C, 0x3D];

    /// The usual display: an SSD1306 of 128 by 32 at 0x3C on the I2C bus of
    /// these two pins, showing everything.
    pub fn new(sda: Pin, scl: Pin) -> Self {
        DisplayConfig {
            bus: Bus::I2c(I2cPins { sda, scl }),
            address: 0x3C,
            controller: DisplayController::Ssd1306,
            height: 32,
            flip: false,
            widgets: Self::ALL_WIDGETS,
            layer_names: Vec::new(),
        }
    }

    /// Whether the firmware can drive it as set.
    pub fn fits(&self) -> bool {
        let pins = self.bus.pins();
        self.controller.takes(&self.bus)
            && Self::ADDRESSES.contains(&self.address)
            && matches!(self.height, 32 | 64)
            && self.widgets & !Self::ALL_WIDGETS == 0
            && pins.iter().enumerate().all(|(index, pin)| !pins[..index].contains(pin))
    }

    /// The I2C bus it sits on, as (SDA, SCL), if it is on I2C.
    pub fn i2c(&self) -> Option<(Pin, Pin)> {
        match self.bus {
            Bus::I2c(I2cPins { sda, scl }) => Some((sda, scl)),
            Bus::Spi(_) => None,
        }
    }
}

/// How the display looks and when it rests: kept apart from
/// [`DisplayConfig`], which firmware for protocol 32 saves in its shape. Each
/// half of a split has its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisplayLook {
    /// How bright lit pixels are, 0 to 255: the controller's contrast. Even
    /// 0 still shows.
    pub brightness: u8,
    /// How many times the font's size the layer's name is drawn, 1 to 3. A
    /// name too wide for it is drawn at the largest size it fits.
    pub text_size: u8,
    /// Dim to a quarter of the brightness after this many seconds without a
    /// key; 0 never.
    pub dim_after_s: u16,
    /// Go dark after this many seconds without a key; 0 only when the board
    /// sleeps ([`PowerConfig::sleep_after_min`]) or the computer does.
    pub off_after_s: u16,
    /// Drawn a quarter turn round, for a display mounted upright: the
    /// widgets stack in a column as wide as the display is high. With
    /// [`DisplayConfig::flip`] it is the other quarter turn.
    pub portrait: bool,
    /// When the picture ([`DisplayPicture`]) shows in place of the widgets:
    /// `None` never, `Some(0)` always, otherwise after this many seconds
    /// without a key, until the next key.
    pub picture_after_s: Option<u16>,
}

impl Default for DisplayLook {
    fn default() -> Self {
        Self::DEFAULT
    }
}

impl DisplayLook {
    /// As firmware for protocol 32 drew it.
    pub const DEFAULT: Self =
        Self { brightness: 0x8F, text_size: 2, dim_after_s: 0, off_after_s: 0, portrait: false, picture_after_s: None };
    /// The longest wait that can be set: an hour. The board's sleep time
    /// covers longer ones.
    pub const MAX_AFTER_S: u16 = 3600;

    /// Whether the firmware takes it.
    pub fn fits(&self) -> bool {
        (1..=3).contains(&self.text_size)
            && self.dim_after_s <= Self::MAX_AFTER_S
            && self.off_after_s <= Self::MAX_AFTER_S
            && self.picture_after_s.is_none_or(|after| after <= Self::MAX_AFTER_S)
    }
}

/// Bytes of a [`DisplayPicture`] in one request or answer.
pub const PICTURE_CHUNK: usize = 256;
/// Bytes of the largest picture: 128 by 64 pixels.
pub const MAX_PICTURE: usize = 1024;

/// A picture of one bit per pixel the display can show in place of its
/// widgets ([`DisplayLook::picture_after_s`]), as wide and high as the
/// display drawn upright or not when it was made; a picture of another size
/// is drawn centred. Row after row from the top, each row
/// `width.div_ceil(8)` bytes, the leftmost pixel in the top bit. Each half
/// of a split has its own.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisplayPicture {
    pub width: u8,
    pub height: u8,
    pub bits: Vec<u8, MAX_PICTURE>,
}

impl DisplayPicture {
    pub const NONE: Self = Self { width: 0, height: 0, bits: Vec::new() };

    /// Bytes of a whole picture of this size.
    pub const fn len_of(width: u8, height: u8) -> usize {
        (width as usize).div_ceil(8) * height as usize
    }

    /// Whether it is complete and the firmware takes it.
    pub fn fits(&self) -> bool {
        self.width <= 128 && self.height <= 128 && self.bits.len() == Self::len_of(self.width, self.height)
    }

    /// Whether there is anything to show.
    pub fn is_empty(&self) -> bool {
        self.width == 0 || self.height == 0
    }

    /// Whether the pixel at `x`, `y` is lit.
    pub fn get(&self, x: usize, y: usize) -> bool {
        let row = (self.width as usize).div_ceil(8);
        x < self.width as usize
            && y < self.height as usize
            && self.bits.get(y * row + x / 8).is_some_and(|byte| byte >> (7 - x % 8) & 1 != 0)
    }
}

/// [`Response::Display`]: the display as configured, if there is one, and
/// whether it answers on its pins.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisplayStatus {
    pub config: Option<DisplayConfig>,
    pub found: bool,
}

impl HardwareConfig {
    /// Every group of switches on the board, in the order of their positions.
    pub fn wiring<'a>(&'a self, more: &'a [MatrixConfig]) -> impl Iterator<Item = &'a MatrixConfig> + Clone {
        core::iter::once(&self.matrix).chain(more)
    }

    /// Switches on the board, over all groups.
    pub fn switch_count(&self, more: &[MatrixConfig]) -> usize {
        self.wiring(more).map(MatrixConfig::key_count).sum()
    }

    /// Positions this board produces itself: switches, then two per encoder.
    pub fn local_positions(&self, more: &[MatrixConfig], encoders: &[Encoder]) -> usize {
        self.switch_count(more) + 2 * encoders.len()
    }

    /// Empty the old list of encoders into the form they are kept in now.
    pub fn take_encoders(&mut self) -> Encoders {
        core::mem::take(&mut self.encoders).into_iter().map(Encoder::from).collect()
    }

    /// The pins of the switches and of the link to the other half.
    pub fn used_pins<'a>(&'a self, more: &'a [MatrixConfig]) -> impl Iterator<Item = Pin> + 'a {
        let link = match self.split.link() {
            Some(LinkConfig::Uart { tx, rx }) => [Some(tx), Some(rx)],
            Some(LinkConfig::Wire { pin }) => [Some(pin), None],
            _ => [None, None],
        };
        self.wiring(more).flat_map(MatrixConfig::pins).chain(link.into_iter().flatten())
    }
}

/// The order in which a light chain expects its three colours.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ColorOrder {
    /// WS2812 and SK6812, the usual keyboard lights.
    #[default]
    Grb,
    Rgb,
}

/// One light on the chain, in chain order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Led {
    /// The key position this light sits under, or [`Led::UNDERGLOW`] for a
    /// light that shines out of the bottom of the case.
    pub key: u8,
    /// Where it sits, with 0..=255 spanning the longer side of the keyboard.
    pub x: u8,
    pub y: u8,
}

impl Led {
    pub const UNDERGLOW: u8 = 255;
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum Effect {
    #[default]
    Off,
    /// One colour.
    Solid,
    /// One colour fading in and out.
    Breathing,
    /// All colours moving across the keyboard.
    Rainbow,
    /// Dark until a key is pressed: that key's light flashes and fades. The
    /// underglow flashes on every key.
    Reactive,
    /// Dark until a key is pressed: a ring of light runs out from that key
    /// over the whole keyboard, both halves of a split alike, and fades.
    Ripple,
}

/// What one group of lights shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LightZone {
    pub effect: Effect,
    /// Colour as hue, saturation and brightness, each 0..=255.
    pub hue: u8,
    pub sat: u8,
    pub val: u8,
    pub speed: u8,
}

/// A chain of addressable RGB lights (WS2812 or compatible) on one pin.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LightingConfig {
    /// The chain's data pin. The one pin the firmware drives high; a changed
    /// pin takes effect after a restart.
    pub pin: Option<Pin>,
    pub order: ColorOrder,
    /// Every colour is scaled by this over 255, so the lights cannot draw
    /// more current than the USB port gives.
    pub limit: u8,
    pub leds: Vec<Led, MAX_LEDS>,
    /// The lights under keys. What the two zones show is the same on both
    /// halves of a split; the rest is each half's own.
    pub keys: LightZone,
    pub underglow: LightZone,
}

impl LightingConfig {
    pub const NONE: Self = Self {
        pin: None,
        order: ColorOrder::Grb,
        limit: 80,
        leds: Vec::new(),
        keys: LightZone { effect: Effect::Off, hue: 0, sat: 0, val: 0, speed: 0 },
        underglow: LightZone { effect: Effect::Off, hue: 0, sat: 0, val: 0, speed: 0 },
    };
}

impl Default for LightingConfig {
    fn default() -> Self {
        Self::NONE
    }
}

/// What the lights show while a layer is the highest one on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum LayerLight {
    /// The same as on the base layer.
    #[default]
    Base,
    /// The base layer's effects in the layer's colour, see [`LAYER_HUES`].
    /// The rainbow, which has every colour, becomes one steady colour.
    Tint,
    /// Something of its own, in place of the two zones of [`LightingConfig`].
    Own { keys: LightZone, underglow: LightZone },
    /// The keys that do something else than on the base layer light up in the
    /// layer's colour and the others are dark. The underglow is as on the base.
    Keys,
}

/// By the number of the layer. The base layer's is not used: it shows what
/// [`LightingConfig`] says.
pub type LayerLights = [LayerLight; MAX_LAYERS];

/// A state of the keyboard that a light can show.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Shows {
    CapsLock,
    NumLock,
    ScrollLock,
    /// This layer is on.
    Layer(u8),
    /// A layer above the base is on, or the base has a colour of its own:
    /// the light takes the highest such layer's colour from
    /// [`LAYER_HUES`], not the indicator's.
    TopLayer,
    /// This Bluetooth profile, counted from 0, is the one in use. The four
    /// below are for keyboards with a radio and never on without one. On a
    /// split they show on the main half, and on the other half while the
    /// main one is the half that types.
    Profile(u8),
    /// The device of the profile in use is connected over Bluetooth.
    Connected,
    /// The profile in use has no device: it waits to be paired.
    Unpaired,
    /// The profile in use has a device that is not connected right now.
    Reaching,
}

impl WirelessStatus {
    /// The bit of [`Self::to_bits`] that says there is a radio at all.
    const RADIO: u8 = 0x80;

    /// As it travels with the lock keys' state to the lights, and to the
    /// other half: in the five bits above the three lock keys.
    pub const fn to_bits(self) -> u8 {
        let paired = self.paired >> self.profile & 1;
        Self::RADIO | (self.connected as u8) << 6 | paired << 5 | (self.profile & 3) << 3
    }

    /// Whether a light with `shows` is on for the state in `bits`.
    pub const fn shows(bits: u8, shows: Shows) -> bool {
        if bits & Self::RADIO == 0 {
            return false;
        }
        let (connected, paired) = (bits & 0x40 != 0, bits & 0x20 != 0);
        match shows {
            Shows::Profile(profile) => bits >> 3 & 3 == profile,
            Shows::Connected => connected,
            Shows::Unpaired => !paired,
            Shows::Reaching => paired && !connected,
            _ => false,
        }
    }
}

/// Hue and saturation of the layer colours as the keyboard stores them
/// ([`Request::SetLayerColors`]), from 1 on; 0 is none. A layer without a
/// colour of its own takes one by its place, as the app shows it: layer `n`
/// above the base has colour `(n - 1) % 10 + 1`, the base none.
pub const LAYER_HUES: [(u8, u8); 10] =
    [(27, 244), (154, 194), (113, 233), (0, 182), (192, 167), (134, 248), (234, 177), (59, 227), (17, 232), (153, 72)];

/// A light that shows a state: while the state is on it has this colour
/// instead of its zone's effect. Of several for one light the last one whose
/// state is on decides. Each one's brightness is kept apart, in
/// [`Request::SetIndicatorLevels`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Indicator {
    /// Its place on the chain, or [`Indicator::BOARD`] for the plain light,
    /// which is simply on.
    pub led: u8,
    pub shows: Shows,
    pub hue: u8,
    pub sat: u8,
}

impl Indicator {
    pub const BOARD: u8 = 255;
}

/// Lights that show a state. Each half of a split has its own.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Indicators {
    /// A plain light on a pin of its own, as most controller boards carry
    /// one. May be a reserved pin.
    pub pin: Option<Pin>,
    /// It lights when the pin is low.
    pub active_low: bool,
    pub list: Vec<Indicator, MAX_INDICATORS>,
}

/// How a board with a battery measures it and saves it. Kept apart from
/// [`HardwareConfig`] like [`ScanConfig`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PowerConfig {
    pub battery: Battery,
    /// Switch off after this many minutes without a key, on battery; a key
    /// wakes the board. 0 never does.
    pub sleep_after_min: u16,
}

impl Default for PowerConfig {
    fn default() -> Self {
        Self::DEFAULT
    }
}

impl PowerConfig {
    pub const DEFAULT: Self = Self { battery: Battery::None, sleep_after_min: 15 };
    /// The longest wait before sleeping that can be set: a day.
    pub const MAX_SLEEP_AFTER_MIN: u16 = 24 * 60;
}

/// Where the battery's voltage can be read. A board's own pins for this may
/// be reserved ones.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Battery {
    /// Not measured; Bluetooth hosts are told it is full.
    None,
    /// The cell feeds the chip's high-voltage supply pin (VDDH of an
    /// nRF52840), as on the nice!nano and the Glove80.
    Vddh,
    /// Through a voltage divider on an analog pin. `ratio_permille` is the
    /// battery's voltage over the pin's, times 1000. `enable_low` is pulled
    /// low while measuring, for a divider switched by a transistor (the
    /// XIAO nRF52840's P0.14).
    Divider { pin: Pin, ratio_permille: u16, enable_low: Option<Pin> },
}

/// A battery's state as last measured.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BatteryLevel {
    /// Charge, 0 to 100.
    pub percent: u8,
    pub millivolts: u16,
    /// USB supplies power, so the battery charges if the board has a charger.
    pub usb_power: bool,
}

impl Battery {
    /// The board's pins it uses.
    pub fn pins(&self) -> impl Iterator<Item = Pin> + Clone {
        let (a, b) = match *self {
            Battery::Divider { pin, enable_low, .. } => (Some(pin), enable_low),
            Battery::None | Battery::Vddh => (None, None),
        };
        a.into_iter().chain(b)
    }
}

/// By the number of the layer: the layers, one bit each, that turn it on
/// while all of them are on. 0 for a layer without such a rule.
pub type LayersWith = [u8; MAX_LAYERS];

/// Where a key sits on the keyboard, for drawing it. Units are hundredths of
/// a standard key width; rotation is in tenths of a degree around the key's
/// centre.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyGeometry {
    pub x: i16,
    pub y: i16,
    pub w: u16,
    pub h: u16,
    pub r: i16,
}

/// The second rectangle of a key made of two, like an ISO Enter, a stepped
/// Caps Lock or a big-ass Enter (`x2`, `y2`, `w2`, `h2` in
/// keyboard-layout-editor). In the units of [`KeyGeometry`]; `x` and `y`
/// count from the top-left corner of the key's first rectangle, and the key's
/// rotation turns both rectangles together around the first one's centre.
/// Kept apart from [`KeyGeometry`] like [`MoreWiring`], so that older
/// firmware and saves still read, and since few keys have one.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyPart {
    /// The key's index in the layout.
    pub key: u8,
    pub x: i16,
    pub y: i16,
    pub w: u16,
    pub h: u16,
}

/// The keys that have a second rectangle, by ascending [`KeyPart::key`],
/// each at most once.
pub type KeyParts = Vec<KeyPart, MAX_KEY_PARTS>;

/// Descriptive data the firmware stores but does not interpret.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Meta {
    pub name: String<MAX_NAME>,
    /// Identifier of the controller board in the configurator's catalogue.
    pub controller: String<MAX_NAME>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Mcu {
    Rp2040,
    Rp2350,
    Nrf52840,
    /// Host-side simulation.
    Simulated,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Info {
    pub protocol: u16,
    pub firmware: (u8, u8, u8),
    pub mcu: Mcu,
    /// Bit n is set if GPIO n may be used for keyboard wiring on this chip.
    pub usable_pins: u64,
    pub max_keys: u16,
    pub max_layers: u8,
    /// Unique per chip, so the configurator can tell two halves apart.
    pub uid: [u8; 8],
}

/// How the keymaps of two connected halves compare.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum SplitSync {
    /// The other half is away, has not said yet, or one of the two has
    /// changes that are not saved.
    #[default]
    Unknown,
    Same,
    /// The other half holds the newer keymap; this half is fetching it.
    Behind,
    /// This half holds the newer keymap; the other half is fetching it.
    Ahead,
    /// Both were changed while apart. Nothing happens until the user picks
    /// one with [`Request::ResolveSplit`].
    Conflict,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SplitStatus {
    /// The other half was heard from recently.
    pub connected: bool,
    /// Positions the other half last reported having.
    pub remote_positions: u16,
    /// This half is the one typing: the other half is away, has no computer
    /// listening, or both have one and this is the first half.
    pub leading: bool,
    /// Only meaningful while connected.
    pub sync: SplitSync,
    /// The other half's chip, all zeros until it has said.
    pub peer_uid: [u8; 8],
    /// How many times this half's keymap was saved with a change in it. A
    /// half that fetches the other's keymap takes its number too.
    pub revision: u32,
    /// The other half's number, 0 until it has said.
    pub peer_revision: u32,
    /// A number that is equal on two halves exactly when they hold the same
    /// keymap and key shapes.
    pub digest: u32,
    /// `digest` as it was when the halves last agreed, if they ever did.
    pub base: Option<u32>,
}

/// An electrical connection seen during wiring detection.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Contact {
    /// The pin is connected to ground (a pressed direct-wired switch).
    Ground(Pin),
    /// The pin is connected to supply.
    Supply(Pin),
    /// Pulling `driven` low pulls `sensed` low. A switch without a diode
    /// shows up twice, once in each direction.
    Link { driven: Pin, sensed: Pin },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Request {
    // The wire format numbers these in order. `GetInfo` and `Reboot` must
    // keep their places for ever, so any configurator can identify and
    // update any firmware; add new requests at the end.
    GetInfo,
    Reboot {
        bootloader: bool,
    },
    GetHardware,
    /// Replace the hardware configuration. Takes effect immediately.
    SetHardware(HardwareConfig),
    GetLayerCount,
    SetLayerCount(u8),
    /// Read up to [`ACTIONS_PER_CHUNK`] actions starting at `pos`.
    GetActions {
        layer: u8,
        pos: u16,
    },
    SetActions {
        layer: u8,
        pos: u16,
        actions: Vec<Action, ACTIONS_PER_CHUNK>,
    },
    GetHoldTapProfiles,
    SetHoldTapProfile {
        index: u8,
        profile: HoldTapProfile,
    },
    GetCombos,
    SetCombos(Vec<Combo, MAX_COMBOS>),
    /// Read up to [`MACRO_STEPS_PER_CHUNK`] steps of a macro from `start`.
    GetMacro {
        index: u8,
        start: u16,
    },
    /// Replace a macro's steps from `start` to its end. Send the first chunk
    /// with `start` 0 and continue with `start` at the length so far.
    SetMacro {
        index: u8,
        start: u16,
        steps: Vec<MacroStep, MACRO_STEPS_PER_CHUNK>,
    },
    GetMeta,
    SetMeta(Meta),
    /// Read up to [`LAYOUT_KEYS_PER_CHUNK`] key shapes from `start`.
    GetLayout {
        start: u16,
    },
    /// Replace the stored key shapes from `start` to the end. The second
    /// rectangles of the keys replaced go too (see [`Request::SetKeyParts`]).
    SetLayout {
        start: u16,
        keys: Vec<KeyGeometry, LAYOUT_KEYS_PER_CHUNK>,
    },
    GetSplitStatus,
    /// Write the current configuration to flash.
    Save,
    /// Erase the stored configuration and return to defaults.
    FactoryReset,
    /// Send [`Event::Key`] for every debounced key change.
    WatchKeys(bool),
    /// Stop normal scanning and report connections between these pins.
    /// Reserved and unusable pins are rejected.
    StartProbe(Vec<Pin, MAX_PROBE_PINS>),
    StopProbe,
    /// Hold one pin low (`Some`) or let it go again (`None`). While a pin is
    /// held the keyboard does not scan its keys. Used to find a wire to
    /// another board, which sees the pin as grounded in its own wiring
    /// detection. The caller must have ruled out pins tied to supply voltage,
    /// e.g. with [`Request::StartProbe`] on this board first.
    HoldLow(Option<Pin>),
    GetLighting,
    /// Replace the lighting configuration. Colours and effects change at
    /// once; the pin after a restart.
    SetLighting(LightingConfig),
    /// Light one light of the chain on its own (`Some`), so the user can see
    /// where it sits, or return to the configured effects (`None`).
    IdentifyLed(Option<u8>),
    GetLayerColors,
    /// One colour number per layer, for whoever draws the keymap. The
    /// keyboard only stores them; 0 means none was chosen.
    SetLayerColors(Vec<u8, MAX_LAYERS>),
    GetMacroName {
        index: u8,
    },
    /// What the user calls a macro. The keyboard only stores it.
    SetMacroName {
        index: u8,
        name: String<MAX_MACRO_NAME>,
    },
    GetLetterRows,
    /// Where the letters sit. The keyboard only stores it, so the configurator
    /// can place another arrangement of letters later.
    SetLetterRows(LetterRows),
    /// Settle a [`SplitSync::Conflict`]: keep this half's keymap on both
    /// halves, or the other half's.
    ResolveSplit {
        keep_this: bool,
    },
    /// The configurator has seen the other half hold the keymap with this
    /// digest, at this revision: the two agree. Refused with `OutOfRange` if
    /// this half holds another keymap by now.
    SplitAgreed {
        digest: u32,
        revision: u32,
    },
    GetMoreWiring,
    /// The groups of switches after the first. Checked together with the
    /// rest of the hardware configuration: no pin may appear twice.
    SetMoreWiring(MoreWiring),
    GetComboOptions,
    /// The layers each combo works on and whether it is a sequence, by the
    /// index of the combo. Send it after [`Request::SetCombos`], which drops
    /// the options of combos that are no longer there. Combos without an
    /// entry have the defaults.
    SetComboOptions(Vec<ComboOptions, MAX_COMBOS>),
    GetDoubles,
    /// Positions that read a switch a second time and are not reported.
    /// Setting the wiring empties the list, so send it after the wiring.
    SetDoubles(Doubles),
    GetIndicators,
    SetIndicators(Indicators),
    GetLayersWith,
    SetLayersWith(LayersWith),
    GetScan,
    /// How the switches are read. Takes effect at once.
    SetScan(ScanConfig),
    /// Pass a request on to the other half of a split over the cable: the
    /// bytes it would get over USB, one whole message (not its reports).
    /// Answered with `Ok` once it is on its way; what the other half sends
    /// back comes as [`Event::Peer`]. Refused with
    /// [`Error::NotConnected`] while the other half is not heard. The other
    /// half refuses wiring detection and [`Request::HoldLow`] this way, as
    /// both would stop it talking over the cable, and a restart into its
    /// bootloader, which only a USB cable reaches.
    Peer(Vec<u8, MAX_PEER_MESSAGE>),
    /// The first trackball of the board, as apps from before the list of
    /// pointers ask for it, so that they still open the keyboard; see
    /// [`Request::GetPointers`]. The answer does not say which sensor was
    /// found.
    GetPointing,
    /// Set, change or (without a sensor) remove the first trackball of the
    /// board; its other pointers stay. Kept like [`Request::GetPointing`];
    /// see [`Request::SetPointers`].
    SetPointing(PointingConfig),
    /// The configurator scrolls for the trackball (`true`), or leaves it to
    /// the wheel again. While on, a ball that would turn the wheel is sent
    /// as [`Event::Scroll`] instead, so the computer can scroll by the
    /// pixel; macOS does not take finer steps from the wheel. Ask again at
    /// least every [`HOST_SCROLL_MS`]: without that, and when USB goes, the
    /// keyboard turns the wheel again on its own. Mouse keys always turn the
    /// wheel. Refused over the cable, as only the typing half scrolls.
    HostScroll(bool),
    GetKeyParts,
    /// The second rectangles of keys made of two. Every key must be in the
    /// layout already: send this after [`Request::SetLayout`], which drops
    /// the parts of the keys it replaces.
    SetKeyParts(KeyParts),
    /// Send the firmware's log messages as [`Event::Log`]: first the ones
    /// the keyboard still keeps from before (the newest few dozen, since
    /// it started), then new ones as they come. Refused with
    /// [`Error::Unsupported`] by a port without a log.
    WatchLog(bool),
    GetPower,
    /// The battery of this half and of the other, as far as each is
    /// measured; answered with [`Response::Battery`].
    GetBattery,
    /// How the battery is measured and when the board sleeps. Takes effect
    /// at once; a chip that cannot measure that way refuses with
    /// [`Error::Unsupported`].
    SetPower(PowerConfig),
    GetLightPower,
    /// The pin that switches the light chain's power on when driven high,
    /// as on the Glove80, or none. The firmware switches it on only while
    /// the lights show something.
    SetLightPower(Option<Pin>),
    GetIndicatorLevels,
    /// How bright each indicator in [`Indicators::list`] is when it shows,
    /// by its place there; one without a level here is at full, 255.
    SetIndicatorLevels(Vec<u8, MAX_INDICATORS>),
    /// Look for I2C devices on the free pins, at the addresses of parts
    /// found on keyboards (touchpads, trackballs, displays, pin expanders
    /// and the like): answered with each address that
    /// acknowledges and the pins it answered on. Firmware 0.13.0 asked
    /// every address and so may also list other devices.
    /// On the I2C buses of trackpads and the display, it asks for others of
    /// them, and leaves out those that are configured.
    /// Free pins are those not used in the configuration (keys, knobs, the
    /// cable, the lights, the battery, the trackball) and not reserved. The
    /// configurator reserves the pins of the board's own parts (its LED,
    /// power switches), which the firmware does not know otherwise.
    /// Every bus the chip's I2C hardware could run is tried at once, so it
    /// takes a fraction of a second. Keys are read in between. The answer
    /// comes within about a second, and the next request waits for it.
    /// Pins are only driven low or let go, as for wiring detection.
    /// Refused with [`Error::Unsupported`] by a chip without a rule for its
    /// I2C pins, and while wiring detection or [`Request::HoldLow`] is on.
    FindSensors,
    GetPointers,
    /// The pointing devices of this board, trackballs and trackpads. Takes
    /// effect at once: each is set up again on its pins. Their pins must be
    /// free like those of the wiring; I2C devices may share two pins, at
    /// different addresses. A chip on a bus it does not talk over is
    /// refused with [`Error::OutOfRange`].
    SetPointers(Vec<Pointer, MAX_POINTERS>),
    /// Which hosts a keyboard with a radio is paired with; answered with
    /// [`Response::Wireless`]. Refused with [`Error::Unsupported`] by a
    /// board without a radio.
    GetWireless,
    /// Do what a [`jmk_core::Basic::Wireless`] key does when pressed: switch
    /// to another profile, or forget the host of the one in use so that
    /// another can pair there.
    Wireless(Wireless),
    /// On a half of a split joined by Bluetooth: forget the other half, so
    /// that the two pair anew when they next meet. Both halves have to be
    /// told: one that still holds the old keys turns the other away.
    /// Refused with [`Error::Unsupported`] by a board without a radio.
    ForgetOtherHalf,
    /// The display, answered with [`Response::Display`].
    GetDisplay,
    /// Set up the display, or remove it with `None`. Takes effect at once.
    /// Its pins must be free like those of the wiring, but may be shared
    /// with a trackpad on the same two pins. Firmware before protocol 32
    /// does not know this request.
    SetDisplay(Option<DisplayConfig>),
    /// How the display looks and when it rests, answered with
    /// [`Response::DisplayLook`]. Protocol 33.
    GetDisplayLook,
    /// Set how the display looks and when it rests; takes effect at once,
    /// with or without a display set up. Protocol 33.
    SetDisplayLook(DisplayLook),
    /// The picture's size and its bytes from `start` on, at most
    /// [`PICTURE_CHUNK`]; answered with [`Response::DisplayPicture`].
    /// Protocol 33.
    GetDisplayPicture {
        start: u16,
    },
    /// Set the picture a part at a time: `start` 0 begins a new one of this
    /// size (0 by 0 for none), and each part goes on where the last ended.
    /// Refused out of order, or past the size. Kept by Save. Protocol 33.
    SetDisplayPicture {
        width: u8,
        height: u8,
        start: u16,
        bytes: Vec<u8, PICTURE_CHUNK>,
    },
    /// The tap dance with this index, answered with [`Response::TapDance`].
    /// Protocol 34.
    GetTapDance(u8),
    /// Set the tap dance with this index, below [`MAX_TAP_DANCES`]. Keys
    /// with a [`jmk_core::Action::TapDance`] use it at once. Protocol 34.
    SetTapDance {
        index: u8,
        dance: TapDance,
    },
    /// Protocol 35.
    GetEncoders,
    /// Replace the encoders. Contacts in the matrix no longer act as keys.
    /// Refused when a contact is neither a pin to ground nor a crossing of the
    /// matrix, or is used twice. [`Request::SetHardware`] replaces the list
    /// too, so this comes after the wiring. Protocol 35.
    SetEncoders(Encoders),
    /// What the lights show on each layer, answered with
    /// [`Response::LayerLights`]. Protocol 37.
    GetLayerLights,
    /// Set what the lights show on each layer. The same on both halves of a
    /// split. Protocol 37.
    SetLayerLights(LayerLights),
    /// Whether a [`jmk_core::LightKey::Toggle`] key switched the lights off:
    /// [`Response::LightsOff`]. Protocol 38.
    GetLightsOff,
    SetLightsOff(bool),
}

/// Bluetooth as a keyboard with a radio has it right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WirelessStatus {
    /// The profile in use, counted from 0.
    pub profile: u8,
    /// One bit per profile that has a host paired.
    pub paired: u8,
    /// The host of the profile in use is connected.
    pub connected: bool,
    /// A computer has the keyboard on USB.
    pub usb: bool,
    /// Keys go over Bluetooth while its host is connected, even with a
    /// computer on USB; see [`jmk_core::Wireless::PreferBluetooth`]. Without
    /// it they go over USB whenever a computer is there.
    pub prefer_bluetooth: bool,
}

/// How long one [`Request::HostScroll`] lasts.
pub const HOST_SCROLL_MS: u64 = 1500;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Response {
    // `Ok`, `Error` and `Info` keep their places; add new replies at the end.
    Ok,
    Error(Error),
    Info(Info),
    Hardware(HardwareConfig),
    LayerCount(u8),
    Actions(Vec<Action, ACTIONS_PER_CHUNK>),
    HoldTapProfiles(Vec<HoldTapProfile, MAX_HOLD_TAP_PROFILES>),
    Combos(Vec<Combo, MAX_COMBOS>),
    /// `total` is the macro's full length.
    Macro {
        total: u16,
        steps: Vec<MacroStep, MACRO_STEPS_PER_CHUNK>,
    },
    Meta(Meta),
    /// `total` is the number of stored key shapes.
    Layout {
        total: u16,
        keys: Vec<KeyGeometry, LAYOUT_KEYS_PER_CHUNK>,
    },
    SplitStatus(SplitStatus),
    Lighting(LightingConfig),
    LayerColors(Vec<u8, MAX_LAYERS>),
    MacroName(String<MAX_MACRO_NAME>),
    LetterRows(LetterRows),
    MoreWiring(MoreWiring),
    ComboOptions(Vec<ComboOptions, MAX_COMBOS>),
    Doubles(Doubles),
    Indicators(Indicators),
    LayersWith(LayersWith),
    Scan(ScanConfig),
    Pointing(PointingStatus),
    KeyParts(KeyParts),
    Power(PowerConfig),
    /// `other`: the other half of a split, while it is connected.
    Battery {
        this: Option<BatteryLevel>,
        other: Option<BatteryLevel>,
    },
    LightPower(Option<Pin>),
    IndicatorLevels(Vec<u8, MAX_INDICATORS>),
    Sensors(Vec<FoundSensor, MAX_FOUND_SENSORS>),
    Pointers(Vec<PointerStatus, MAX_POINTERS>),
    Wireless(WirelessStatus),
    Display(DisplayStatus),
    DisplayLook(DisplayLook),
    DisplayPicture {
        width: u8,
        height: u8,
        start: u16,
        bytes: Vec<u8, PICTURE_CHUNK>,
    },
    TapDance(TapDance),
    Encoders(Encoders),
    LayerLights(LayerLights),
    LightsOff(bool),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Error {
    /// The request could not be decoded.
    Malformed,
    OutOfRange,
    /// A pin does not exist on this chip or is not allowed for wiring.
    UnusablePin(Pin),
    /// A pin is listed as reserved in the hardware configuration.
    ReservedPin(Pin),
    /// The same pin is used twice.
    DuplicatePin(Pin),
    TooManyKeys,
    /// No room left, e.g. for macro steps.
    Full,
    /// The chip cannot do this, e.g. Bluetooth on a chip without a radio or
    /// a serial link on pins that have no serial function.
    Unsupported,
    Storage,
    /// The other half of a split is not heard over the cable, or did not
    /// answer in time.
    NotConnected,
}

/// Sent by the device without a request.
// `Peer` makes every event 520 bytes. Boxing it would need a heap, which the
// firmware does not have, and the variants are fixed by the wire format.
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Event {
    Key {
        pos: u16,
        pressed: bool,
    },
    /// All contacts currently seen, sent whenever the set changes.
    Probe(Vec<Contact, MAX_CONTACTS>),
    /// The pressed key at `pos` took its action from `layer`. Follows the
    /// key's press event, later if a hold-tap had to be decided first.
    Resolved {
        pos: u16,
        layer: u8,
    },
    /// Bitmask of the layers now active. Sent when key watching starts and
    /// whenever it changes.
    Layers(u32),
    /// A message from the other half of a split, in the bytes it would send
    /// over USB: the reply to a [`Request::Peer`], or one of its events
    /// while it was asked that way to watch keys. A request that got no
    /// answer in time is answered here with [`Error::NotConnected`].
    Peer(Vec<u8, MAX_PEER_MESSAGE>),
    /// While [`Request::HostScroll`] is on: what the balls would have turned
    /// the wheel by, in sensor counts with right and down positive like
    /// pointer movement. Movement is summed and sent every few milliseconds.
    Scroll {
        x: i16,
        y: i16,
    },
    /// A message from the firmware's log. `seq` counts up by one with every
    /// message since the keyboard started, so a gap shows how many were
    /// lost: overwritten before they could be sent, or dropped while the
    /// channel to the computer was busy.
    Log {
        seq: u32,
        level: LogLevel,
        text: String<MAX_LOG_TEXT>,
    },
    /// A key changed what the lights show: [`Request::GetLighting`],
    /// [`Request::GetLayerLights`] and [`Request::GetLightsOff`] say what it
    /// is now. Only while keys are watched.
    LightsChanged,
}

/// How much a log message matters, most important first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum LogLevel {
    Error,
    Warn,
    Info,
    Debug,
    Trace,
}

/// Everything the device sends.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeviceMessage {
    Response(Response),
    Event(Event),
}

#[cfg(test)]
mod setting_tests {
    use super::*;

    fn with(settings: &[PointerSetting]) -> Pointer {
        let bus = Bus::I2c(I2cPins { sda: 14, scl: 15 });
        Pointer { settings: settings.iter().copied().collect(), ..Pointer::new(PointerWiring::new(Chip::Cirque, bus)) }
    }

    #[test]
    fn settings_fit_in_range_and_once_each() {
        use PointerSetting::*;
        assert!(with(&[]).settings_fit());
        assert!(with(&[GlideFriction(0), GlideSpeedThreshold(u16::MAX), TapMs(0), TapTravel(4)]).settings_fit());
        assert!(with(&[Rotation(-1800), TapMs(150)]).settings_fit());
        assert!(!with(&[Rotation(1801)]).settings_fit());
        // The same setting twice, even with the same value.
        assert!(!with(&[TapMs(150), GlideFriction(0), TapMs(150)]).settings_fit());
    }

    #[test]
    fn a_setting_is_sent_as_its_place_and_its_value() {
        // Its place in the enum, then the value; growing the enum at its end
        // leaves these bytes as they are.
        let mut buf = [0u8; 8];
        assert_eq!(postcard::to_slice(&PointerSetting::GlideFriction(0), &mut buf).unwrap(), &[0, 0]);
        assert_eq!(postcard::to_slice(&PointerSetting::TapMs(200), &mut buf).unwrap(), &[2, 200, 1]);
    }
}

#[cfg(test)]
mod pin_tests {
    use super::*;

    #[test]
    fn named_pins_are_sent_as_the_fields_they_replaced() {
        // I2cPins took the place of fields in the variant, SpiPins is the
        // renamed SensorWiring: the bytes are the same either way.
        let mut buf = [0u8; 8];
        let i2c = Bus::I2c(I2cPins { sda: 14, scl: 15 });
        assert_eq!(postcard::to_slice(&i2c, &mut buf).unwrap(), &[0, 14, 15]);
        let spi = Bus::Spi(SpiPins { sck: 2, mosi: 3, miso: 4, cs: 5 });
        assert_eq!(postcard::to_slice(&spi, &mut buf).unwrap(), &[1, 2, 3, 4, 5]);
    }
}

#[cfg(test)]
mod wireless_tests {
    use super::*;

    #[test]
    fn the_radio_state_fits_above_the_lock_keys_and_reads_back() {
        let status =
            WirelessStatus { profile: 2, paired: 0b0100, connected: false, usb: true, prefer_bluetooth: false };
        let bits = status.to_bits();
        assert_eq!(bits & 7, 0, "the lock keys' bits stay free");
        assert!(WirelessStatus::shows(bits, Shows::Profile(2)));
        assert!(!WirelessStatus::shows(bits, Shows::Profile(0)));
        assert!(WirelessStatus::shows(bits, Shows::Reaching));
        assert!(!WirelessStatus::shows(bits, Shows::Unpaired));
        assert!(!WirelessStatus::shows(bits, Shows::Connected));
        let empty =
            WirelessStatus { profile: 1, paired: 0b0100, connected: false, usb: false, prefer_bluetooth: false };
        assert!(WirelessStatus::shows(empty.to_bits(), Shows::Unpaired));
        // A board without a radio sends no such bits: none of its lights is on.
        assert!(!WirelessStatus::shows(0, Shows::Profile(0)));
        assert!(!WirelessStatus::shows(0, Shows::Unpaired));
    }
}
