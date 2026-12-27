//! Requests that look for what is wired to the board: keys between pins, a
//! pin held low for another board, and sensors on I2C.

use embedded_storage::nor_flash::NorFlash;
use heapless::Vec;
use jmk_core::Output;
use jmk_proto::{
    Error,
    FoundSensor,
    Pin,
    Response,
    MAX_FOUND_SENSORS,
    MAX_PROBE_PINS,
};

use super::{
    Device,
    Mode,
};
use crate::pins::{
    Pins,
    Pull,
};
use crate::probe::Prober;

impl<P: Pins, F: NorFlash> Device<'_, P, F> {
    pub(super) fn start_probe(
        &mut self,
        candidates: Vec<Pin, MAX_PROBE_PINS>,
        out: &mut impl Output,
    ) -> Result<Response, Error> {
        self.check_free(candidates.iter().copied())?;
        self.stop_probe();
        self.release_matrix_pins();
        self.reset_engine(out);
        self.contacts.clear();
        self.mode = Mode::Probing(Prober::new(candidates));
        Ok(Response::Ok)
    }

    /// The I2C devices that answer on pins that are not in use.
    pub fn search_free_pins(&mut self) -> Result<Vec<FoundSensor, MAX_FOUND_SENSORS>, Error> {
        let Some(rule) = self.pins.i2c_pins() else { return Err(Error::Unsupported) };
        if !matches!(self.mode, Mode::Typing) {
            return Err(Error::Unsupported);
        }
        let free = self.free_pins();
        Ok(crate::i2c::find(&mut self.pins, free, rule))
    }

    pub(super) fn hold_low(&mut self, pin: Pin, out: &mut impl Output) -> Result<Response, Error> {
        self.check_free([pin].into_iter())?;
        self.stop_probe();
        self.release_matrix_pins();
        self.reset_engine(out);
        self.pins.drive_low(pin);
        self.mode = Mode::Holding(pin);
        Ok(Response::Ok)
    }

    pub(super) fn stop_probe(&mut self) {
        match core::mem::replace(&mut self.mode, Mode::Typing) {
            Mode::Probing(prober) => {
                for pin in prober.candidates() {
                    self.pins.input(*pin, Pull::None);
                }
            }
            Mode::Holding(pin) => self.pins.input(pin, Pull::None),
            Mode::Typing => {}
        }
    }
}
