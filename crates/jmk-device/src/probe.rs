//! Wiring detection for the setup wizard.
//!
//! Only the pins the user offered are touched, with weak pulls, and one pin at
//! a time driven low against pull-ups. No pin is ever driven high, so two
//! probed pins can never fight each other.
//!
//! A pass over all pins is spread over several calls, one small step each, so
//! that probing many pins cannot hold up the rest of the firmware.

use heapless::Vec;
use jmk_proto::{
    Contact,
    Pin,
    MAX_CONTACTS,
    MAX_PROBE_PINS,
};

use crate::pins::{
    Pins,
    Pull,
};

/// How long a line takes to follow when the pulls on the pins around it
/// change: longer than one settle, as two lines and a diode are in the way.
const SETTLE_ALONE_US: u16 = 120;

pub(crate) struct Prober {
    candidates: Vec<Pin, MAX_PROBE_PINS>,
    step: usize,
    /// Pins found tied to supply or ground in this pass.
    fixed: u64,
    found: Vec<Contact, MAX_CONTACTS>,
}

impl Prober {
    pub fn new(candidates: Vec<Pin, MAX_PROBE_PINS>) -> Self {
        Self { candidates, step: 0, fixed: 0, found: Vec::new() }
    }

    pub fn candidates(&self) -> &[Pin] {
        &self.candidates
    }

    /// Do the next step. Returns every connection present once a pass over
    /// all candidates is complete.
    pub fn step(&mut self, pins: &mut impl Pins) -> Option<Vec<Contact, MAX_CONTACTS>> {
        let step = self.step;
        self.step += 1;
        let n = self.candidates.len();
        match step {
            // Pins tied to supply: one pin at a time pulled down against the
            // others' pull-ups, read on the step after (the time between
            // steps lets it settle). Some boards wire several pins to one
            // weakly pulled-up line: on a nice!nano clone P0.14 and P0.16 both
            // read as supply, and pulling both down together resets the chip
            // through its reset pin; either alone does not.
            0 => {
                self.fixed = 0;
                self.found.clear();
                self.pull_all(pins, Pull::Up);
                if let Some(first) = self.candidates.first() {
                    pins.input(*first, Pull::Down);
                }
            }
            _ if step <= n => {
                let pin = self.candidates[step - 1];
                if pins.read(pin) && self.high_by_itself(pins, pin) {
                    self.fixed |= 1 << pin;
                    let _ = self.found.push(Contact::Supply(pin));
                }
                pins.input(pin, Pull::Up);
                // Knob contacts close only for a moment: keep looking for
                // them here too, except on the pin just let go.
                self.note_grounded(pins, Some(pin));
                if let Some(next) = self.candidates.get(step) {
                    pins.input(*next, Pull::Down);
                }
            }
            _ if step == n + 1 => self.note_grounded(pins, None),
            _ => {
                // Look for grounded pins on every step, not once per pass:
                // a turning knob closes its contacts only for a moment.
                self.note_grounded(pins, None);
                let driven = self.candidates[step - n - 2];
                if self.is_free(driven) {
                    pins.drive_low(driven);
                    pins.settle();
                    let mut low: Vec<Pin, MAX_PROBE_PINS> = Vec::new();
                    for sensed in &self.candidates {
                        if *sensed != driven && self.is_free(*sensed) && !pins.read(*sensed) {
                            let _ = low.push(*sensed);
                        }
                    }
                    pins.input(driven, Pull::Up);
                    if !low.is_empty() {
                        // A pin that stays low after the driven pin is let
                        // go was pulled down by something else (a knob
                        // contact closing just now), not through a switch.
                        pins.settle();
                        for sensed in low {
                            if pins.read(sensed) {
                                self.note_link(driven, sensed);
                                // Try the other direction now rather than
                                // when its turn comes: a switch without a
                                // diode pressed between the two turns would
                                // show one way in this pass and look like a
                                // switch with a diode.
                                pins.drive_low(sensed);
                                pins.settle();
                                let back = !pins.read(driven);
                                pins.input(sensed, Pull::Up);
                                pins.settle();
                                if back {
                                    self.note_link(sensed, driven);
                                }
                            } else {
                                self.fixed |= 1 << sensed;
                                let _ = self.found.push(Contact::Ground(sensed));
                            }
                        }
                    }
                }
            }
        }
        if self.step < 2 * n + 2 {
            return None;
        }
        self.step = 0;
        Some(self.found.clone())
    }

    fn note_link(&mut self, driven: Pin, sensed: Pin) {
        let link = Contact::Link { driven, sensed };
        if !self.found.contains(&link) {
            let _ = self.found.push(link);
        }
    }

    /// Whether a pin that reads high against its pull-down is held high by
    /// the board, and not by another candidate's pull-up through a pressed
    /// key. A key (and its diode) joins the pin to one that is pulled up
    /// just as strongly as this one is pulled down: the pin then sits near
    /// half the supply, where it reads either way. Seen on a Glove80, whose
    /// held keys showed up as a pin tied to supply every few passes. With
    /// the other pulls off for a moment, only a real tie to supply is left.
    fn high_by_itself(&self, pins: &mut impl Pins, pin: Pin) -> bool {
        for other in self.candidates.iter().filter(|other| **other != pin) {
            pins.input(*other, Pull::None);
        }
        pins.wait_us(SETTLE_ALONE_US);
        let high = pins.read(pin);
        for other in self.candidates.iter().filter(|other| **other != pin) {
            pins.input(*other, Pull::Up);
        }
        pins.wait_us(SETTLE_ALONE_US);
        high
    }

    fn is_free(&self, pin: Pin) -> bool {
        self.fixed & (1 << pin) == 0
    }

    fn pull_all(&self, pins: &mut impl Pins, pull: Pull) {
        for pin in &self.candidates {
            pins.input(*pin, pull);
        }
    }

    /// Record pins that read low against their pull-up, but `skip`.
    fn note_grounded(&mut self, pins: &mut impl Pins, skip: Option<Pin>) {
        for pin in &self.candidates {
            if Some(*pin) != skip && self.is_free(*pin) && !pins.read(*pin) {
                self.fixed |= 1 << pin;
                let _ = self.found.push(Contact::Ground(*pin));
            }
        }
    }
}
