//! Requests that change how the board is wired and scanned, and the checks
//! that keep every pin to one use.

use embedded_storage::nor_flash::NorFlash;
use jmk_core::Output;
use jmk_proto::{
    DisplayConfig,
    DisplayPicture,
    Doubles,
    Encoder,
    Encoders,
    Error,
    HardwareConfig,
    Indicators,
    LightingConfig,
    MatrixConfig,
    MoreWiring,
    Pin,
    Pointer,
    PointingConfig,
    PowerConfig,
    Response,
    ScanConfig,
    SplitConfig,
    SplitSync,
    Vec,
    MAX_KEYS,
    MAX_PICTURE,
    MAX_POINTERS,
};

use super::Device;
use crate::link::Split;
use crate::pins::{
    is_usable,
    Pins,
    Pull,
};
use crate::scan::{
    encoder_contacts,
    EncoderContact,
};

impl<P: Pins, F: NorFlash> Device<'_, P, F> {
    pub(super) fn set_hardware(
        &mut self,
        mut hardware: HardwareConfig,
        out: &mut impl Output,
    ) -> Result<Response, Error> {
        let encoders = hardware.take_encoders();
        validate(
            &hardware,
            &self.config.more_wiring,
            &encoders,
            &self.config.lighting,
            board_pins(&self.config.indicators, &self.config.power, self.config.light_power),
            self.config.parts(),
            &self.pins,
        )?;
        self.stop_probe();
        self.release_matrix_pins();
        self.config.hardware = hardware;
        self.config.encoders = encoders;
        // They were counted in the old wiring's positions.
        self.config.doubles.clear();
        self.restart_scanning(out);
        Ok(Response::Ok)
    }

    pub(super) fn set_more_wiring(&mut self, more: MoreWiring, out: &mut impl Output) -> Result<Response, Error> {
        if more.contains(&MatrixConfig::None) {
            return Err(Error::OutOfRange);
        }
        let mut encoders = self.config.encoders.clone();
        // One in a matrix that is gone goes with it.
        encoders.retain(|encoder| encoder_contacts(&self.config.hardware, &more, encoder).is_some());
        validate(
            &self.config.hardware,
            &more,
            &encoders,
            &self.config.lighting,
            board_pins(&self.config.indicators, &self.config.power, self.config.light_power),
            self.config.parts(),
            &self.pins,
        )?;
        self.stop_probe();
        self.release_matrix_pins();
        self.config.more_wiring = more;
        self.config.encoders = encoders;
        self.config.doubles.clear();
        self.restart_scanning(out);
        Ok(Response::Ok)
    }

    pub(super) fn set_doubles(&mut self, doubles: Doubles, out: &mut impl Output) -> Result<Response, Error> {
        let switches = self.config.hardware.switch_count(&self.config.more_wiring);
        if doubles.iter().any(|pos| *pos as usize >= switches) {
            return Err(Error::OutOfRange);
        }
        self.stop_probe();
        self.release_matrix_pins();
        self.config.doubles = doubles;
        self.restart_scanning(out);
        Ok(Response::Ok)
    }

    pub(super) fn set_encoders(&mut self, encoders: Encoders, out: &mut impl Output) -> Result<Response, Error> {
        validate(
            &self.config.hardware,
            &self.config.more_wiring,
            &encoders,
            &self.config.lighting,
            board_pins(&self.config.indicators, &self.config.power, self.config.light_power),
            self.config.parts(),
            &self.pins,
        )?;
        self.stop_probe();
        self.release_matrix_pins();
        self.config.encoders = encoders;
        self.restart_scanning(out);
        Ok(Response::Ok)
    }

    pub(super) fn set_power(&mut self, power: PowerConfig) -> Result<Response, Error> {
        if power.sleep_after_min > PowerConfig::MAX_SLEEP_AFTER_MIN {
            return Err(Error::OutOfRange);
        }
        if !self.pins.supports_battery(&power.battery) {
            return Err(Error::Unsupported);
        }
        let board = board_pins(&self.config.indicators, &power, self.config.light_power);
        validate(
            &self.config.hardware,
            &self.config.more_wiring,
            &self.config.encoders,
            &self.config.lighting,
            board,
            self.config.parts(),
            &self.pins,
        )?;
        self.config.power = power;
        Ok(Response::Ok)
    }

    pub(super) fn set_pointers(&mut self, pointers: Vec<Pointer, MAX_POINTERS>) -> Result<Response, Error> {
        if !crate::storage::pointers_fit(&pointers) {
            return Err(Error::OutOfRange);
        }
        self.check_pointers(&pointers)?;
        self.config.pointers = pointers;
        // Glides with the new settings, standing still: nothing glides on
        // into the new list.
        self.glides = super::glides_for(&self.config.pointers);
        self.fingers = [super::Finger::default(); MAX_POINTERS];
        Ok(Response::Ok)
    }

    pub(super) fn set_display(&mut self, display: Option<DisplayConfig>) -> Result<Response, Error> {
        if let Some(display) = &display {
            if !display.fits() {
                return Err(Error::OutOfRange);
            }
            // Would answer as one with a device beside it on the same bus.
            if let Some((sda, scl)) = display.i2c() {
                if self.config.pointers.iter().any(|pointer| {
                    pointer.wiring.i2c() == Some((sda, scl)) && pointer.wiring.address() == Some(display.address)
                }) {
                    return Err(Error::DuplicatePin(sda));
                }
            }
        }
        let config = &self.config;
        validate(
            &config.hardware,
            &config.more_wiring,
            &config.encoders,
            &config.lighting,
            board_pins(&config.indicators, &config.power, config.light_power),
            Parts { pointers: &config.pointers, display: display.as_ref() },
            &self.pins,
        )?;
        let moved = |old: &Option<DisplayConfig>| old.as_ref().map(|old| (old.bus, old.address));
        if moved(&display) != moved(&config.display) {
            self.display_found = false;
        }
        self.config.display = display;
        Ok(Response::Ok)
    }

    /// [`jmk_proto::Request::SetDisplayPicture`]: begin a new picture at
    /// `start` 0, or go on with the one being sent.
    pub(super) fn set_display_picture(
        &mut self,
        width: u8,
        height: u8,
        start: u16,
        bytes: &[u8],
    ) -> Result<Response, Error> {
        let picture = &mut self.config.display_picture;
        let whole = DisplayPicture::len_of(width, height);
        if width > 128 || height > 128 || whole > MAX_PICTURE {
            return Err(Error::OutOfRange);
        }
        if start == 0 {
            *picture = DisplayPicture { width, height, bits: Vec::new() };
        } else if (picture.width, picture.height) != (width, height) || start as usize != picture.bits.len() {
            return Err(Error::OutOfRange);
        }
        if picture.bits.len() + bytes.len() > whole {
            return Err(Error::OutOfRange);
        }
        let _ = picture.bits.extend_from_slice(bytes);
        self.picture_revision = self.picture_revision.wrapping_add(1);
        Ok(Response::Ok)
    }

    /// [`jmk_proto::Request::SetPointing`]: the one trackball of an older
    /// app takes the place of the first trackball in the list, or goes to
    /// its end; without a sensor the first trackball is removed.
    pub(super) fn set_first_ball(&mut self, pointing: PointingConfig) -> Result<Response, Error> {
        let mut pointers = self.config.pointers.clone();
        let at = pointers.iter().position(|pointer| pointer.pointing().is_some());
        match (at, pointing.pointer()) {
            (Some(at), Some(ball)) => pointers[at] = ball,
            (Some(at), None) => {
                pointers.remove(at);
            }
            (None, Some(ball)) => pointers.push(ball).map_err(|_| Error::Full)?,
            (None, None) => {}
        }
        self.set_pointers(pointers)
    }

    /// Check new pointing devices' pins against the rest of the
    /// configuration. Those that change are found again once the port has
    /// set them up.
    fn check_pointers(&mut self, pointers: &[Pointer]) -> Result<(), Error> {
        // Two devices at one address on one bus would both answer as one.
        for (index, pointer) in pointers.iter().enumerate() {
            let (Some((sda, scl)), Some(address)) = (pointer.wiring.i2c(), pointer.wiring.address()) else { continue };
            if pointers[..index]
                .iter()
                .any(|before| before.wiring.i2c() == Some((sda, scl)) && before.wiring.address() == Some(address))
            {
                return Err(Error::DuplicatePin(sda));
            }
            if self
                .config
                .display
                .as_ref()
                .is_some_and(|display| display.i2c() == Some((sda, scl)) && display.address == address)
            {
                return Err(Error::DuplicatePin(sda));
            }
        }
        let config = &self.config;
        validate(
            &config.hardware,
            &config.more_wiring,
            &config.encoders,
            &config.lighting,
            board_pins(&config.indicators, &config.power, config.light_power),
            Parts { pointers, display: config.display.as_ref() },
            &self.pins,
        )?;
        for (index, found) in self.found.iter_mut().enumerate() {
            if pointers.get(index).map(|pointer| pointer.wiring)
                != config.pointers.get(index).map(|pointer| pointer.wiring)
            {
                *found = false;
            }
        }
        Ok(())
    }

    pub(super) fn set_scan(&mut self, scan: ScanConfig, out: &mut impl Output) -> Result<Response, Error> {
        let ascending = scan.inverted.windows(2).all(|pair| pair[0] < pair[1]);
        let fits = scan.inverted.last().is_none_or(|pos| (*pos as usize) < MAX_KEYS);
        if !ascending || !fits || scan.settle_us > ScanConfig::MAX_SETTLE_US {
            return Err(Error::OutOfRange);
        }
        if scan == self.config.scan {
            return Ok(Response::Ok);
        }
        self.stop_probe();
        self.release_matrix_pins();
        self.config.scan = scan;
        // Keys are read afresh, so start over with the other half
        // too: it must not keep keys this half reported held.
        self.restart_scanning(out);
        Ok(Response::Ok)
    }

    /// Pins that are not used in the configuration, one bit per pin.
    pub(super) fn free_pins(&self) -> u64 {
        let config = &self.config;
        let used =
            pins_in_use(&config.hardware, &config.more_wiring, &config.encoders, &config.lighting, config.parts())
                .chain(config.hardware.reserved_pins.iter().copied())
                .chain(board_pins(&config.indicators, &config.power, config.light_power));
        used.fold(self.pins.usable(), |free, pin| free & !1u64.checked_shl(pin as u32).unwrap_or(0))
    }

    /// Pins the user wants to probe must be free: not reserved, not a
    /// light's and not a pointing device's.
    pub(super) fn check_free(&self, wanted: impl Iterator<Item = Pin> + Clone) -> Result<(), Error> {
        let lights = [self.config.lighting.pin, self.config.indicators.pin].into_iter().flatten();
        let sensor = part_pins(self.config.parts());
        if let Some(pin) = lights.chain(sensor).find(|pin| wanted.clone().any(|w| w == *pin)) {
            return Err(Error::ReservedPin(pin));
        }
        check_pins(wanted, &self.config.hardware.reserved_pins, &self.pins)
    }

    pub(super) fn release_matrix_pins(&mut self) {
        // The link pins belong to the port's serial driver, not to us.
        let hardware = &self.config.hardware;
        let switches = hardware.wiring(&self.config.more_wiring).flat_map(MatrixConfig::pins);
        for pin in switches.chain(encoder_pins(&self.config.encoders)) {
            self.pins.input(pin, Pull::None);
        }
    }

    pub(super) fn restart_scanning(&mut self, out: &mut impl Output) {
        self.engine.reset(out);
        self.split = Split::new();
        // A half first listens for the other one; see `Split::leading`.
        self.leading = self.config.hardware.split == SplitConfig::None;
        self.compared = None;
        self.fetch = None;
        self.sync = SplitSync::Unknown;
        self.scanner.configure(
            &self.config.hardware,
            &self.config.more_wiring,
            &self.config.doubles,
            &self.config.encoders,
            &self.config.scan,
            &mut self.pins,
        );
    }
}

/// `board` are the pins of the board's own parts: the plain light and the
/// battery measurement; they may be reserved pins. `parts` are the pointing
/// devices and the display.
pub(super) fn validate(
    hardware: &HardwareConfig,
    more: &[MatrixConfig],
    encoders: &[Encoder],
    lighting: &LightingConfig,
    board: impl Iterator<Item = Pin> + Clone,
    parts: Parts<'_>,
    pins: &impl Pins,
) -> Result<(), Error> {
    if hardware.split.offset() + hardware.local_positions(more, encoders) > MAX_KEYS {
        return Err(Error::TooManyKeys);
    }
    let mut used = [false; MAX_KEYS];
    for encoder in encoders {
        for contact in encoder_contacts(hardware, more, encoder).ok_or(Error::OutOfRange)? {
            // A pin used twice is found with the others below.
            let EncoderContact::Position(pos) = contact else { continue };
            if core::mem::replace(&mut used[pos], true) {
                return Err(Error::OutOfRange);
            }
        }
    }
    if hardware.split.link().is_some_and(|link| !pins.supports_link(&link)) {
        return Err(Error::Unsupported);
    }
    if lighting.pin.is_some_and(|pin| is_usable(pins, pin) && !pins.supports_lights(pin)) {
        return Err(Error::Unsupported);
    }
    let mut seen = 0u64;
    for pin in board {
        if !is_usable(pins, pin) {
            return Err(Error::UnusablePin(pin));
        }
        if seen & (1 << pin) != 0 || pins_in_use(hardware, more, encoders, lighting, parts).any(|used| used == pin) {
            return Err(Error::DuplicatePin(pin));
        }
        seen |= 1 << pin;
    }
    check_pins(pins_in_use(hardware, more, encoders, lighting, parts), &hardware.reserved_pins, pins)
}

/// The pins of the wiring, the encoders, the lights and the parts.
///
/// It takes this many arguments on purpose: when a new kind of pin is added
/// here, the compiler points to every caller that has to pass it. If each
/// caller put its own list together, one could forget a kind, and those pins
/// would count as free.
fn pins_in_use<'a>(
    hardware: &'a HardwareConfig,
    more: &'a [MatrixConfig],
    encoders: &'a [Encoder],
    lighting: &LightingConfig,
    parts: Parts<'a>,
) -> impl Iterator<Item = Pin> + 'a {
    hardware.used_pins(more).chain(encoder_pins(encoders)).chain(lighting.pin).chain(part_pins(parts))
}

/// The parts on pins of their own besides the wiring: pointing devices and
/// the display.
#[derive(Clone, Copy)]
pub(crate) struct Parts<'a> {
    pub pointers: &'a [Pointer],
    pub display: Option<&'a DisplayConfig>,
}

impl crate::config::Config {
    pub(crate) fn parts(&self) -> Parts<'_> {
        Parts { pointers: &self.pointers, display: self.display.as_ref() }
    }
}

/// The pins that only encoders use.
fn encoder_pins(encoders: &[Encoder]) -> impl Iterator<Item = Pin> + '_ {
    encoders.iter().flat_map(Encoder::own_pins)
}

/// The pins of the pointing devices and the display, each once: I2C devices
/// on the same two pins share them.
fn part_pins(parts: Parts<'_>) -> impl Iterator<Item = Pin> + Clone + '_ {
    let shared = parts
        .display
        .and_then(DisplayConfig::i2c)
        .is_some_and(|bus| parts.pointers.iter().any(|pointer| pointer.wiring.i2c() == Some(bus)));
    let display = parts.display.filter(|_| !shared).into_iter().flat_map(|display| display.bus.pins());
    pointer_pins(parts.pointers).chain(display)
}

/// The pins of the pointing devices, each once: I2C devices on the same two
/// pins share them. Two buses that share only one pin list it twice, and
/// [`validate`] refuses that.
fn pointer_pins(pointers: &[Pointer]) -> impl Iterator<Item = Pin> + Clone + '_ {
    pointers.iter().enumerate().flat_map(move |(index, pointer)| {
        let bus = pointer.wiring.i2c();
        let shared = bus.is_some() && pointers[..index].iter().any(|before| before.wiring.i2c() == bus);
        // A device on a bus listed before brings only its ready pin.
        let pins = if shared { pointer.wiring.ready.into_iter().collect() } else { pointer.wiring.pins() };
        pins.into_iter()
    })
}

/// The pins of the board's own parts, for [`validate`].
pub(super) fn board_pins(
    indicators: &Indicators,
    power: &PowerConfig,
    light_power: Option<Pin>,
) -> impl Iterator<Item = Pin> + Clone {
    indicators.pin.into_iter().chain(power.battery.pins()).chain(light_power)
}

/// Every pin must exist, be free for wiring, not be reserved and appear once.
fn check_pins(wanted: impl Iterator<Item = Pin>, reserved: &[Pin], pins: &impl Pins) -> Result<(), Error> {
    let mut seen = 0u64;
    for pin in wanted {
        if !is_usable(pins, pin) {
            return Err(Error::UnusablePin(pin));
        }
        if reserved.contains(&pin) {
            return Err(Error::ReservedPin(pin));
        }
        if seen & (1 << pin) != 0 {
            return Err(Error::DuplicatePin(pin));
        }
        seen |= 1 << pin;
    }
    Ok(())
}
