//! Debounced key scanning for the wiring described by a [`HardwareConfig`].

use heapless::Vec;
use jmk_proto::{
    Contact,
    DiodeDirection,
    Encoder,
    HardwareConfig,
    MatrixConfig,
    Pin,
    ScanConfig,
    MAX_ENCODERS,
    MAX_KEYS,
};

use crate::pins::{
    Pins,
    Pull,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Change {
    Key {
        pos: u16,
        pressed: bool,
    },
    /// A position that is pressed and released at once (an encoder click).
    Tap(u16),
}

/// Where a scan reads one contact of an encoder.
#[derive(Clone, Copy)]
pub(crate) enum EncoderContact {
    /// On a pin of its own, low while closed.
    Pin(Pin),
    /// A crossing of the matrix, by the position it would have as a key.
    Position(usize),
}

struct ScannedEncoder {
    contacts: [EncoderContact; 2],
    steps_per_detent: u8,
    /// Last reading of the two signals, A in bit 1 and B in bit 0; an open
    /// contact reads 1. `None` until they were read once.
    last: Option<u8>,
    /// Signal changes since the last click; positive is clockwise.
    steps: i8,
    /// Scans in a row that read the same, up to [`RESTING_SCANS`].
    still: u16,
    /// Where the knob last rested, and the reading it rests at in a dent
    /// once it rested there twice in a row: held halfway for a moment, it
    /// does not count.
    rested: Option<u8>,
    dent: Option<u8>,
}

/// A knob that reads the same for this many scans (a millisecond each) rests.
const RESTING_SCANS: u16 = 500;

impl ScannedEncoder {
    /// The two signals now, as in `last`. `closed` are the switches as this scan read them.
    fn read(&self, pins: &mut impl Pins, closed: &[bool; MAX_KEYS]) -> u8 {
        let [a, b] = self.contacts.map(|contact| match contact {
            EncoderContact::Pin(pin) => pins.read(pin) as u8,
            EncoderContact::Position(pos) => !closed[pos] as u8,
        });
        a << 1 | b
    }

    /// Learn where the dents are from where the knob rests. Only a knob with
    /// a full cycle of four changes per click rests at one reading.
    fn watch_rest(&mut self, now: u8) {
        if self.last != Some(now) {
            self.still = 0;
            return;
        }
        if self.still == RESTING_SCANS {
            return;
        }
        self.still += 1;
        if self.still < RESTING_SCANS {
            return;
        }
        let rested_here_before = self.rested.replace(now) == Some(now);
        if rested_here_before && self.steps_per_detent == 4 && self.dent != Some(now) {
            self.dent = Some(now);
            self.steps = 0;
        }
    }

    /// Follow the signals to `now`. At the end of a click, whether it went clockwise.
    fn turn(&mut self, now: u8) -> Option<bool> {
        self.watch_rest(now);
        // Quadrature decoding: which way each valid signal change turns.
        const TURN: [i8; 16] = [0, -1, 1, 0, 1, 0, 0, -1, -1, 0, 0, 1, 0, 1, -1, 0];
        let last = self.last.replace(now)?;
        self.steps += TURN[(last << 2 | now) as usize];
        // Turned fast, both signals can change between two scans, and two
        // steps go missing. Back in a dent that is still a whole click, and
        // the count starts afresh instead of staying off.
        if self.dent == Some(now) && last != now {
            let steps = core::mem::take(&mut self.steps);
            return (steps.abs() >= 2).then_some(steps > 0);
        }
        if self.steps.abs() < self.steps_per_detent.clamp(1, 16) as i8 {
            return None;
        }
        let clockwise = self.steps > 0;
        self.steps = 0;
        Some(clockwise)
    }
}

pub(crate) struct Scanner {
    pressed: [bool; MAX_KEYS],
    /// Scans left during which a key stays down after its press, whatever it reads.
    lockout: [u8; MAX_KEYS],
    /// Scans in a row a held key has read open.
    open: [u8; MAX_KEYS],
    /// Positions that are never reported as keys: second readings of a switch,
    /// and encoder contacts.
    skip: [bool; MAX_KEYS],
    encoders: Vec<ScannedEncoder, MAX_ENCODERS>,
    /// Bit n set: position n reads closed at rest and open while pressed.
    inverted: u128,
    /// Wait after each change of a matrix line, 0 for the port's usual.
    settle_us: u16,
    /// Hold the driven lines high between reads.
    drive_high: bool,
}

impl Scanner {
    pub const fn new() -> Self {
        Self {
            pressed: [false; MAX_KEYS],
            lockout: [0; MAX_KEYS],
            open: [0; MAX_KEYS],
            skip: [false; MAX_KEYS],
            encoders: Vec::new(),
            inverted: 0,
            settle_us: 0,
            drive_high: false,
        }
    }

    /// Put all scanned pins into their idle state and forget key states.
    pub fn configure(
        &mut self,
        hardware: &HardwareConfig,
        more: &[MatrixConfig],
        doubles: &[u16],
        encoders: &[Encoder],
        scan: &ScanConfig,
        pins: &mut impl Pins,
    ) {
        *self = Self::new();
        for pos in doubles {
            if let Some(skip) = self.skip.get_mut(*pos as usize) {
                *skip = true;
            }
        }
        for encoder in encoders {
            let Some(contacts) = encoder_contacts(hardware, more, encoder) else { continue };
            for contact in contacts {
                if let EncoderContact::Position(pos) = contact {
                    self.skip[pos] = true;
                }
            }
            let steps_per_detent = encoder.steps_per_detent;
            let _ = self.encoders.push(ScannedEncoder {
                contacts,
                steps_per_detent,
                last: None,
                steps: 0,
                still: 0,
                rested: None,
                dent: None,
            });
        }
        self.inverted =
            scan.inverted.iter().filter(|pos| (**pos as usize) < MAX_KEYS).fold(0, |bits, pos| bits | 1 << pos);
        self.settle_us = scan.settle_us;
        self.drive_high = scan.drive_idle_high;
        idle_pins(hardware, more, encoders, pins);
        pins.settle();
        for encoder in &mut self.encoders {
            // One in the matrix starts from what the first scan reads.
            let on_pins = encoder.contacts.iter().all(|contact| matches!(contact, EncoderContact::Pin(_)));
            encoder.last = on_pins.then(|| encoder.read(pins, &[false; MAX_KEYS]));
        }
    }

    /// Some key is down, as far as the debounced state goes.
    pub fn any_pressed(&self) -> bool {
        self.pressed.iter().any(|pressed| *pressed)
    }

    /// Scan once. Must be called every millisecond; debounce time counts scans.
    /// A press is reported at once and the key is then ignored while it bounces.
    /// A release counts only once the key has read open for the whole debounce
    /// time, so neither a bouncing release nor a contact that lets go for a
    /// moment while held types the key a second time.
    pub fn scan(
        &mut self,
        hardware: &HardwareConfig,
        more: &[MatrixConfig],
        pins: &mut impl Pins,
        mut on_change: impl FnMut(Change),
    ) {
        let debounce = hardware.debounce_ms;
        let (inverted, settle_us) = (self.inverted, self.settle_us);
        let lines = Lines { settle_us, drive_high: self.drive_high };
        let mut closed = [false; MAX_KEYS];
        let mut update = |pos: usize, raw: bool| {
            if pos >= MAX_KEYS {
                return;
            }
            // An encoder's contacts are skipped below, so that they do not type
            // as keys. Their readings are kept here for the encoder to use.
            closed[pos] = raw;
            if self.skip[pos] {
                return;
            }
            let raw = raw != (inverted >> pos & 1 != 0);
            if !self.pressed[pos] {
                if raw {
                    self.pressed[pos] = true;
                    self.lockout[pos] = debounce;
                    self.open[pos] = 0;
                    on_change(Change::Key { pos: pos as u16, pressed: true });
                }
            } else if self.lockout[pos] > 0 {
                self.lockout[pos] -= 1;
            } else if raw {
                self.open[pos] = 0;
            } else if self.open[pos] >= debounce {
                self.pressed[pos] = false;
                on_change(Change::Key { pos: pos as u16, pressed: false });
            } else {
                self.open[pos] += 1;
            }
        };
        // Each group of switches takes the positions after the group before it.
        let mut base = 0;
        for part in hardware.wiring(more) {
            match part {
                MatrixConfig::None => {}
                MatrixConfig::Direct { pins: keys, active_high } => {
                    for (index, pin) in keys.iter().enumerate() {
                        update(base + index, pins.read(*pin) == *active_high);
                    }
                }
                MatrixConfig::Matrix { rows, cols, diodes } => {
                    let crossings = rows.len() * cols.len();
                    // Lines held high could not be read in a matrix read both ways.
                    let lines = Lines { drive_high: lines.drive_high && *diodes != DiodeDirection::Both, ..lines };
                    if *diodes != DiodeDirection::Row2Col {
                        lines.scan(rows, cols, pins, |row, col, down| update(base + row * cols.len() + col, down));
                    }
                    if *diodes != DiodeDirection::Col2Row {
                        // The second switch of each crossing in a duplex matrix comes after all the first ones.
                        let start = if *diodes == DiodeDirection::Both { base + crossings } else { base };
                        lines.scan(cols, rows, pins, |col, row, down| update(start + row * cols.len() + col, down));
                    }
                }
            }
            base += part.key_count();
        }

        for (index, encoder) in self.encoders.iter_mut().enumerate() {
            let now = encoder.read(pins, &closed);
            if let Some(clockwise) = encoder.turn(now) {
                on_change(Change::Tap((base + 2 * index + clockwise as usize) as u16));
            }
        }
    }
}

/// Where to read an encoder's two contacts, if this wiring has both.
pub(crate) fn encoder_contacts(
    hardware: &HardwareConfig,
    more: &[MatrixConfig],
    encoder: &Encoder,
) -> Option<[EncoderContact; 2]> {
    let find = |contact| match contact {
        Contact::Ground(pin) => Some(EncoderContact::Pin(pin)),
        Contact::Supply(_) => None,
        Contact::Link { driven, sensed } => link_position(hardware, more, driven, sensed).map(EncoderContact::Position),
    };
    Some([find(encoder.a)?, find(encoder.b)?])
}

/// The position [`Scanner::scan`] gives the switch that connects these two pins.
fn link_position(hardware: &HardwareConfig, more: &[MatrixConfig], driven: Pin, sensed: Pin) -> Option<usize> {
    let index = |pins: &[Pin], pin: Pin| pins.iter().position(|each| *each == pin);
    let mut base = 0;
    for part in hardware.wiring(more) {
        if let MatrixConfig::Matrix { rows, cols, diodes } = part {
            if *diodes != DiodeDirection::Row2Col {
                if let (Some(row), Some(col)) = (index(rows, driven), index(cols, sensed)) {
                    return Some(base + row * cols.len() + col);
                }
            }
            if *diodes != DiodeDirection::Col2Row {
                if let (Some(row), Some(col)) = (index(rows, sensed), index(cols, driven)) {
                    let start = if *diodes == DiodeDirection::Both { base + rows.len() * cols.len() } else { base };
                    return Some(start + row * cols.len() + col);
                }
            }
        }
        base += part.key_count();
    }
    None
}

/// How matrix lines are driven, from the [`ScanConfig`].
#[derive(Clone, Copy)]
struct Lines {
    /// Wait after each change of a line, 0 for the port's usual.
    settle_us: u16,
    /// Hold lines high between reads instead of letting them go.
    drive_high: bool,
}

impl Lines {
    /// Pull each of `driven` low in turn and report which of `sensed` follow.
    ///
    /// A line pulled low may also switch on power for sensor keys (the
    /// Svalboard powers one finger cluster at a time through a transistor on
    /// each row). `settle_us` then gives them time to wake before the read,
    /// which is also the time the line before has to go quiet, and
    /// `drive_high` switches the others off properly. The wait comes once per
    /// line: a scan must stay well inside its millisecond.
    fn scan(self, driven: &[Pin], sensed: &[Pin], pins: &mut impl Pins, mut found: impl FnMut(usize, usize, bool)) {
        if self.drive_high {
            // Again on every scan: a pin change elsewhere may have let them go.
            for line in driven {
                pins.drive_high(*line);
            }
        }
        for (d, drive) in driven.iter().enumerate() {
            pins.drive_low(*drive);
            self.settle(pins);
            for (s, sense) in sensed.iter().enumerate() {
                found(d, s, !pins.read(*sense));
            }
            if self.drive_high {
                pins.drive_high(*drive);
            } else {
                pins.input(*drive, Pull::Up);
            }
        }
        // Let the last driven line recover before pins of another group are read.
        pins.settle();
    }

    fn settle(self, pins: &mut impl Pins) {
        match self.settle_us {
            0 => pins.settle(),
            us => pins.wait_us(us),
        }
    }
}

/// Put all scanned pins into their idle state, leaving key states alone.
pub fn idle_pins(hardware: &HardwareConfig, more: &[MatrixConfig], encoders: &[Encoder], pins: &mut impl Pins) {
    for part in hardware.wiring(more) {
        let pull = match part {
            MatrixConfig::Direct { active_high: true, .. } => Pull::Down,
            _ => Pull::Up,
        };
        for pin in part.pins() {
            pins.input(pin, pull);
        }
    }
    for pin in encoders.iter().flat_map(Encoder::own_pins) {
        pins.input(pin, Pull::Up);
    }
}

/// How to set the pins before the chip switches off, so that a key press
/// wakes it: pins to hold low, and pins to watch for going low or high. A
/// pin the chip cannot watch is not listed; a port whose chip watches all of
/// them treats the plan as complete.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WakePlan {
    pub drive_low: Vec<Pin, 64>,
    pub wake_low: Vec<Pin, 64>,
    pub wake_high: Vec<Pin, 64>,
}

/// The pins that make any key wake the chip, or `None` where one state of
/// the pins cannot catch every key: a matrix read both ways (a switch's
/// diode points one way or the other), keys that read closed at rest, and
/// sensors that get their power through the matrix lines. Knobs do not
/// wake it: they can rest on either level. One in the matrix would, by
/// resting closed on a line that is watched for keys, so there is no plan
/// with one either.
pub fn wake_plan(
    hardware: &HardwareConfig,
    more: &[MatrixConfig],
    encoders: &[Encoder],
    scan: &ScanConfig,
) -> Option<WakePlan> {
    let in_matrix = |encoder: &Encoder| [encoder.a, encoder.b].iter().any(|c| matches!(c, Contact::Link { .. }));
    if encoders.iter().any(in_matrix) || !scan.inverted.is_empty() || scan.drive_idle_high {
        return None;
    }
    let mut plan = WakePlan::default();
    let mut any = false;
    for part in hardware.wiring(more) {
        // A held line is driven the whole time, the scan pulls one at a
        // time; the read lines have pull-ups as during the scan.
        let (held, watched_low, watched_high): (&[Pin], &[Pin], &[Pin]) = match part {
            MatrixConfig::None => continue,
            MatrixConfig::Direct { pins, active_high: false } => (&[], pins, &[]),
            MatrixConfig::Direct { pins, active_high: true } => (&[], &[], pins),
            MatrixConfig::Matrix { rows, cols, diodes: DiodeDirection::Col2Row } => (rows, cols, &[]),
            MatrixConfig::Matrix { rows, cols, diodes: DiodeDirection::Row2Col } => (cols, rows, &[]),
            MatrixConfig::Matrix { diodes: DiodeDirection::Both, .. } => return None,
        };
        any = true;
        for (list, pins) in
            [(&mut plan.drive_low, held), (&mut plan.wake_low, watched_low), (&mut plan.wake_high, watched_high)]
        {
            for pin in pins {
                if !list.contains(pin) {
                    list.push(*pin).ok()?;
                }
            }
        }
    }
    any.then_some(plan)
}

#[cfg(test)]
mod tests {
    use jmk_proto::DiodeDirection::*;

    use super::*;

    fn matrix(rows: &[Pin], cols: &[Pin], diodes: DiodeDirection) -> HardwareConfig {
        let matrix =
            MatrixConfig::Matrix { rows: rows.iter().copied().collect(), cols: cols.iter().copied().collect(), diodes };
        HardwareConfig { matrix, ..Default::default() }
    }

    #[test]
    fn a_matrix_holds_the_driven_lines_low_and_watches_the_others() {
        let plan = wake_plan(&matrix(&[1, 2], &[3, 4, 5], Col2Row), &[], &[], &ScanConfig::default()).unwrap();
        assert_eq!(
            (&plan.drive_low[..], &plan.wake_low[..], &plan.wake_high[..]),
            (&[1, 2][..], &[3, 4, 5][..], &[][..])
        );
        let plan = wake_plan(&matrix(&[1, 2], &[3, 4, 5], Row2Col), &[], &[], &ScanConfig::default()).unwrap();
        assert_eq!((&plan.drive_low[..], &plan.wake_low[..]), (&[3, 4, 5][..], &[1, 2][..]));
    }

    #[test]
    fn keys_on_pins_of_their_own_are_watched_for_their_pressed_level() {
        let more = [MatrixConfig::Direct { pins: [8, 9].into_iter().collect(), active_high: true }];
        let plan = wake_plan(&matrix(&[1], &[3], Col2Row), &more, &[], &ScanConfig::default()).unwrap();
        assert_eq!((&plan.wake_low[..], &plan.wake_high[..]), (&[3][..], &[8, 9][..]));
    }

    #[test]
    fn no_plan_where_one_state_of_the_pins_misses_keys() {
        let usual = ScanConfig::default();
        assert_eq!(wake_plan(&matrix(&[1], &[3], Both), &[], &[], &usual), None);
        let sensors = ScanConfig { inverted: [0].into_iter().collect(), ..Default::default() };
        assert_eq!(wake_plan(&matrix(&[1], &[3], Col2Row), &[], &[], &sensors), None);
        assert_eq!(wake_plan(&HardwareConfig::default(), &[], &[], &usual), None, "no keys, nothing to wake by");
        let (a, b) = (Contact::Link { driven: 1, sensed: 3 }, Contact::Link { driven: 1, sensed: 4 });
        let in_matrix = Encoder { a, b, steps_per_detent: 4 };
        assert_eq!(wake_plan(&matrix(&[1, 2], &[3, 4], Col2Row), &[], &[in_matrix], &usual), None);
        let on_pins = Encoder { a: Contact::Ground(8), b: Contact::Ground(9), steps_per_detent: 4 };
        assert!(wake_plan(&matrix(&[1, 2], &[3, 4], Col2Row), &[], &[on_pins], &usual).is_some());
    }
}
