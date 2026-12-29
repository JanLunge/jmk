use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::Rc;

use embedded_storage::nor_flash::{
    ErrorType,
    NorFlash,
    NorFlashError,
    NorFlashErrorKind,
    ReadNorFlash,
};
use jmk_device::{
    Link,
    Pins,
    Pull,
};
use jmk_proto::{
    Battery,
    BatteryLevel,
    LinkConfig,
    Pin,
};
use serde::{
    Deserialize,
    Serialize,
};

/// Something soldered between pins. Each wire is a switch that can be
/// closed or open.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Wire {
    Ground(Pin),
    Supply(Pin),
    Plain(Pin, Pin),
    /// Conducts from anode to cathode.
    Diode {
        anode: Pin,
        cathode: Pin,
    },
    /// A light-beam key like the Svalboard's: its sensor is powered through
    /// a transistor that is on unless `power` is driven high (a pull-up is
    /// too weak to switch it off), and while powered a comparator drives
    /// `out` low when the key is closed and high when it is open.
    Sensor {
        power: Pin,
        out: Pin,
    },
}

#[derive(Clone, Copy, PartialEq)]
enum PinMode {
    Untouched,
    Input(Pull),
    Low,
    High,
}

/// The pins of a simulated chip and what is wired to them. Clones share
/// the same hardware.
#[derive(Clone)]
pub struct SimPins(Rc<RefCell<State>>);

struct State {
    usable: u64,
    modes: [PinMode; 64],
    switches: Vec<(Wire, bool)>,
    settles: usize,
    /// Wires to another board: this board's pin, the other board, its pin.
    cable: Vec<(Pin, SimPins, Pin)>,
    /// The colours last sent down the light chain, and whether anyone has
    /// looked at them yet.
    lights: Vec<[u8; 3]>,
    lights_fresh: bool,
    /// The pin the light driver sends on, as the port's driver follows the
    /// configuration, and what each chain shows: a chain keeps the colours
    /// it was last sent, a shorter picture changes only its first lights.
    chain_pin: Option<Pin>,
    chains: std::collections::BTreeMap<Pin, Vec<[u8; 3]>>,
    /// The board has a radio, so the halves of a split may talk over it.
    radio: bool,
    /// The board has something on I2C, so its pins can be searched for it.
    i2c: bool,
    /// What the battery of a board with a radio reads, once measuring is set.
    battery_percent: u8,
}

impl SimPins {
    /// A chip with GPIO 0..=29, like the RP2040.
    pub fn new(wires: &[Wire]) -> Self {
        let switches = wires.iter().map(|w| (*w, false)).collect();
        SimPins(Rc::new(RefCell::new(State {
            usable: 0x3FFF_FFFF,
            modes: [PinMode::Untouched; 64],
            switches,
            settles: 0,
            cable: Vec::new(),
            lights: Vec::new(),
            lights_fresh: false,
            chain_pin: None,
            chains: Default::default(),
            radio: false,
            i2c: false,
            battery_percent: 76,
        })))
    }

    /// Give the board a radio, as an nRF52840 has.
    pub fn set_radio(&self, radio: bool) {
        self.0.borrow_mut().radio = radio;
    }

    /// Say that the board has something on I2C.
    pub fn set_i2c(&self, i2c: bool) {
        self.0.borrow_mut().i2c = i2c;
    }

    /// What the board's battery reads from now on, 0 to 100.
    pub fn set_battery(&self, percent: u8) {
        self.0.borrow_mut().battery_percent = percent.min(100);
    }

    /// Run a wire from `mine` to pin `theirs` of another board. A pin either
    /// board drives low pulls the other end low too.
    pub fn join(&self, mine: Pin, other: &SimPins, theirs: Pin) {
        self.0.borrow_mut().cable.push((mine, other.clone(), theirs));
        other.0.borrow_mut().cable.push((theirs, self.clone(), mine));
    }

    fn drives_low(&self, pin: Pin) -> bool {
        self.0.borrow().modes[pin as usize] == PinMode::Low
    }

    /// Close or open a wire.
    pub fn set(&self, wire: usize, closed: bool) {
        if let Some(switch) = self.0.borrow_mut().switches.get_mut(wire) {
            switch.1 = closed;
        }
    }

    /// The colours on the light chain, as sent (in the chain's colour order).
    pub fn lights(&self) -> Vec<[u8; 3]> {
        self.0.borrow().lights.clone()
    }

    /// What the lights of a chain on this pin show now.
    pub fn chain(&self, pin: Pin) -> Vec<[u8; 3]> {
        self.0.borrow().chains.get(&pin).cloned().unwrap_or_default()
    }

    pub(crate) fn chain_pin(&self) -> Option<Pin> {
        self.0.borrow().chain_pin
    }

    /// The light driver lets go of its pin and sends on this one from now.
    pub(crate) fn set_chain_pin(&self, pin: Option<Pin>) {
        self.0.borrow_mut().chain_pin = pin;
    }

    /// The colours on the light chain if they were sent since the last call.
    pub fn take_lights(&self) -> Option<Vec<[u8; 3]>> {
        let mut state = self.0.borrow_mut();
        std::mem::take(&mut state.lights_fresh).then(|| state.lights.clone())
    }

    /// Whether the firmware drives this pin high, as it does for a plain light.
    pub fn drives_high(&self, pin: Pin) -> bool {
        self.0.borrow().modes[pin as usize] == PinMode::High
    }

    /// How often the firmware waited for levels to settle.
    pub fn settles(&self) -> usize {
        self.0.borrow().settles
    }

    /// Pins the firmware has configured at least once.
    pub fn touched(&self) -> Vec<Pin> {
        let state = self.0.borrow();
        (0..64).filter(|p| state.modes[*p as usize] != PinMode::Untouched).collect()
    }
}

impl Pins for SimPins {
    fn usable(&self) -> u64 {
        self.0.borrow().usable
    }

    fn input(&mut self, pin: Pin, pull: Pull) {
        self.0.borrow_mut().modes[pin as usize] = PinMode::Input(pull);
    }

    fn drive_low(&mut self, pin: Pin) {
        self.0.borrow_mut().modes[pin as usize] = PinMode::Low;
    }

    fn drive_high(&mut self, pin: Pin) {
        self.0.borrow_mut().modes[pin as usize] = PinMode::High;
    }

    fn read(&mut self, pin: Pin) -> bool {
        let state = self.0.borrow();
        if state.modes[pin as usize] == PinMode::High {
            return true;
        }
        // Comparators of powered sensors drive their output either way.
        let powered = |power: Pin| state.modes[power as usize] != PinMode::High;
        let sensors = || {
            state.switches.iter().filter_map(|(w, closed)| match w {
                Wire::Sensor { power, out } if *out == pin && powered(*power) => Some(*closed),
                _ => None,
            })
        };
        if sensors().any(|closed| closed) {
            return false;
        }
        if sensors().next().is_some() {
            return true;
        }
        let closed = || state.switches.iter().filter(|s| s.1).map(|s| s.0);
        let mut low = [false; 64];
        for (pin, mode) in state.modes.iter().enumerate() {
            low[pin] = *mode == PinMode::Low;
        }
        for wire in closed() {
            if let Wire::Ground(pin) = wire {
                low[pin as usize] = true;
            }
        }
        for (mine, other, theirs) in &state.cable {
            if other.drives_low(*theirs) {
                low[*mine as usize] = true;
            }
        }
        // Spread low levels through closed switches until nothing changes.
        loop {
            let before = low;
            for wire in closed() {
                match wire {
                    Wire::Plain(a, b) => {
                        let either = low[a as usize] || low[b as usize];
                        low[a as usize] = either;
                        low[b as usize] = either;
                    }
                    Wire::Diode { anode, cathode } => low[anode as usize] |= low[cathode as usize],
                    _ => {}
                }
            }
            if low == before {
                break;
            }
        }
        let supplied = closed().any(|w| matches!(w, Wire::Supply(p) if p == pin));
        !low[pin as usize] && (supplied || state.modes[pin as usize] != PinMode::Input(Pull::Down))
    }

    /// As on the RP2040: data on the even pins, clock on the odd ones. No
    /// attachment answers on simulated pins: [`crate::VirtualKeyboard`] says
    /// what is there.
    fn i2c_pins(&self) -> Option<(u64, u64)> {
        self.0.borrow().i2c.then_some((0x1555_5555, 0x2AAA_AAAA))
    }

    fn supports_link(&self, link: &LinkConfig) -> bool {
        match link {
            LinkConfig::Uart { .. } | LinkConfig::Wire { .. } => true,
            LinkConfig::Ble { .. } => self.0.borrow().radio,
        }
    }

    /// A board with a radio has a battery to measure, any way.
    fn supports_battery(&self, battery: &Battery) -> bool {
        *battery == Battery::None || self.0.borrow().radio
    }

    fn battery(&self, battery: &Battery) -> Option<BatteryLevel> {
        let state = self.0.borrow();
        (*battery != Battery::None && state.radio).then(|| {
            let percent = state.battery_percent;
            // Straight from 3.45 V (empty) to 4.2 V (full).
            BatteryLevel { percent, millivolts: 3450 + percent as u16 * 15 / 2, usb_power: false }
        })
    }

    fn supports_lights(&self, _pin: Pin) -> bool {
        true
    }

    fn show_lights(&mut self, colors: &[[u8; 3]]) {
        let mut state = self.0.borrow_mut();
        state.lights = colors.to_vec();
        state.lights_fresh = true;
        if let Some(pin) = state.chain_pin {
            let chain = state.chains.entry(pin).or_default();
            if chain.len() < colors.len() {
                chain.resize(colors.len(), [0; 3]);
            }
            chain[..colors.len()].copy_from_slice(colors);
        }
    }

    fn settle(&mut self) {
        self.0.borrow_mut().settles += 1;
    }
}

/// Flash memory in RAM. Clones share the same contents, so a "reboot" can
/// hand the same flash to a new device.
#[derive(Clone)]
pub struct MemFlash {
    bytes: Rc<RefCell<Vec<u8>>>,
    writes_left: Rc<RefCell<Option<usize>>>,
}

impl MemFlash {
    pub fn new(size: usize) -> Self {
        Self { bytes: Rc::new(RefCell::new(vec![0xFF; size])), writes_left: Default::default() }
    }

    /// Everything in the flash, as a debug probe would read it out.
    pub fn bytes(&self) -> Vec<u8> {
        self.bytes.borrow().clone()
    }

    /// Put bytes at the start of the flash, as another firmware left them.
    pub fn load(&self, bytes: &[u8]) {
        self.bytes.borrow_mut()[..bytes.len()].copy_from_slice(bytes);
    }

    /// Let this many writes succeed, then fail each one half way through,
    /// like a power cut. `None` restores normal operation.
    pub fn fail_after_writes(&self, writes: Option<usize>) {
        *self.writes_left.borrow_mut() = writes;
    }
}

#[derive(Debug)]
pub struct PowerCut;

impl NorFlashError for PowerCut {
    fn kind(&self) -> NorFlashErrorKind {
        NorFlashErrorKind::Other
    }
}

impl ErrorType for MemFlash {
    type Error = PowerCut;
}

impl ReadNorFlash for MemFlash {
    const READ_SIZE: usize = 1;

    fn read(&mut self, offset: u32, bytes: &mut [u8]) -> Result<(), PowerCut> {
        let offset = offset as usize;
        bytes.copy_from_slice(&self.bytes.borrow()[offset..offset + bytes.len()]);
        Ok(())
    }

    fn capacity(&self) -> usize {
        self.bytes.borrow().len()
    }
}

impl NorFlash for MemFlash {
    const WRITE_SIZE: usize = 4;
    const ERASE_SIZE: usize = 4096;

    fn erase(&mut self, from: u32, to: u32) -> Result<(), PowerCut> {
        assert!((from as usize).is_multiple_of(Self::ERASE_SIZE) && (to as usize).is_multiple_of(Self::ERASE_SIZE));
        self.bytes.borrow_mut()[from as usize..to as usize].fill(0xFF);
        Ok(())
    }

    fn write(&mut self, offset: u32, bytes: &[u8]) -> Result<(), PowerCut> {
        assert!(offset.is_multiple_of(4) && bytes.len().is_multiple_of(4));
        let mut left = self.writes_left.borrow_mut();
        let cut = left.is_some_and(|n| n == 0);
        if let Some(n) = left.as_mut() {
            *n = n.saturating_sub(1);
        }
        let len = if cut { bytes.len() / 2 } else { bytes.len() };
        let mut flash = self.bytes.borrow_mut();
        for (cell, byte) in flash[offset as usize..].iter_mut().zip(&bytes[..len]) {
            *cell &= *byte;
        }
        if cut {
            Err(PowerCut)
        } else {
            Ok(())
        }
    }
}

/// One end of a cable between two halves, or of a radio link.
/// Bytes on their way in one direction of a cable.
type Stream = Rc<RefCell<VecDeque<u8>>>;

/// Each end's part in a radio link as its board is set up: `Some` with
/// whether it is the main half, `None` for no radio link.
type RadioParts = Rc<RefCell<[Option<bool>; 2]>>;

#[derive(Clone)]
pub struct Pipe {
    outgoing: Stream,
    incoming: Stream,
    /// Shared by both ends: false while the cable is unplugged.
    plugged: Rc<RefCell<bool>>,
    /// For a radio link: both ends' parts, and which of the two is this end.
    radio: Option<(RadioParts, usize)>,
}

impl Pipe {
    /// A cable; returns its two ends.
    pub fn pair() -> (Pipe, Pipe) {
        let (a, b): (Stream, Stream) = Default::default();
        let plugged = Rc::new(RefCell::new(true));
        (
            Pipe { outgoing: a.clone(), incoming: b.clone(), plugged: plugged.clone(), radio: None },
            Pipe { outgoing: b, incoming: a, plugged, radio: None },
        )
    }

    /// Two boards in radio range of each other. Bytes go across only while
    /// both are set up for a radio link and exactly one is the main half,
    /// as with the firmware on real boards.
    pub fn radio_pair() -> (Pipe, Pipe) {
        let (mut a, mut b) = Self::pair();
        let parts = Rc::new(RefCell::new([None; 2]));
        a.radio = Some((parts.clone(), 0));
        b.radio = Some((parts, 1));
        (a, b)
    }

    /// For a radio link: this end's board is now set up as the main half
    /// (`Some(true)`), the other half (`Some(false)`) or not for the radio.
    pub fn set_part(&self, part: Option<bool>) {
        if let Some((parts, end)) = &self.radio {
            parts.borrow_mut()[*end] = part;
        }
    }

    pub fn is_radio(&self) -> bool {
        self.radio.is_some()
    }

    /// Bytes get across right now.
    fn open(&self) -> bool {
        *self.plugged.borrow()
            && match &self.radio {
                None => true,
                Some((parts, _)) => matches!(*parts.borrow(), [Some(a), Some(b)] if a != b),
            }
    }

    /// Put bytes on the wire towards this end, as interference would.
    pub fn inject(&self, bytes: &[u8]) {
        self.incoming.borrow_mut().extend(bytes);
    }

    pub fn set_plugged(&self, plugged: bool) {
        *self.plugged.borrow_mut() = plugged;
    }
}

impl Link for Pipe {
    fn send(&mut self, bytes: &[u8]) {
        if self.open() {
            self.outgoing.borrow_mut().extend(bytes);
        }
    }

    fn receive(&mut self, buf: &mut [u8]) -> usize {
        let mut incoming = self.incoming.borrow_mut();
        let len = buf.len().min(incoming.len());
        for (slot, byte) in buf.iter_mut().zip(incoming.drain(..len)) {
            *slot = byte;
        }
        len
    }
}
