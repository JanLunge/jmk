//! Requests that look for what is wired to the board: keys between pins, a
//! pin held low for another board, and sensors on I2C.

use embedded_storage::nor_flash::NorFlash;
use heapless::Vec;
use jmk_core::{
    Millis,
    Output,
};
use jmk_proto::{
    DeviceMessage,
    Error,
    FoundSensor,
    Pin,
    Response,
    MAX_FOUND_SENSORS,
    MAX_PROBE_PINS,
};

use super::{
    encode,
    Device,
    Mode,
};
use crate::i2c;
use crate::pins::{
    Pins,
    Pull,
};
use crate::probe::Prober;

/// A search answers after this long with what it has found, also if a bus is
/// stuck. Shorter than the other half ([`crate::peer`]) and the configurator
/// wait: over USB, a later answer would be taken for that of the next request.
const SEARCH_LIMIT_MS: Millis = 1000;
/// How many addresses a search asks on the free pins between two scans of the
/// keys. More make the search faster and the keys slower meanwhile: each one
/// takes about 2.5 ms on an RP2040.
const ADDRESSES_PER_PASS: usize = 1;

/// A search for I2C attachments that is running; see
/// [`jmk_proto::Request::FindSensors`]. The free pins are asked here, one
/// address on each pass, so that the keys are read in between. The buses in
/// use are asked by the port.
pub(super) struct Search {
    waiting: Waiting,
    /// When it answers at the latest.
    until: Millis,
    /// Whether the port still has to hear of it.
    new: bool,
    /// How many addresses were asked on the free pins.
    asked: usize,
    /// Whether the port has asked on the buses in use.
    buses_done: bool,
    found: Vec<FoundSensor, MAX_FOUND_SENSORS>,
}

/// Who gets the answer once the search is done.
#[derive(Default)]
struct Waiting {
    usb: bool,
    /// The number of the other half's request.
    cable: Option<u8>,
}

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

    /// Search for I2C attachments for the computer on USB. The answer comes from
    /// [`Device::take_search_answer`].
    pub fn search_for_usb(&mut self) -> Result<(), Error> {
        self.running_search()?.waiting.usb = true;
        Ok(())
    }

    /// Search for I2C attachments for the other half, which asked with request
    /// `id`. When it asks again meanwhile, the search goes on.
    pub(super) fn search_for_other_half(&mut self, id: u8) -> Result<(), Error> {
        self.running_search()?.waiting.cable = Some(id);
        Ok(())
    }

    /// The other half asks one thing at a time: with request `id` it no
    /// longer waits for the answer to an older one.
    pub(super) fn other_half_asked(&mut self, id: u8) {
        if let Some(search) = &mut self.search {
            if search.waiting.cable != Some(id) {
                search.waiting.cable = None;
            }
        }
    }

    /// The search that is running, or a new one.
    fn running_search(&mut self) -> Result<&mut Search, Error> {
        if self.pins.i2c_pins().is_none() || !matches!(self.mode, Mode::Typing) {
            return Err(Error::Unsupported);
        }
        let until = self.now + SEARCH_LIMIT_MS;
        Ok(self.search.get_or_insert_with(|| Search {
            waiting: Waiting::default(),
            until,
            new: true,
            asked: 0,
            buses_done: false,
            found: Vec::new(),
        }))
    }

    /// Whether a search is running.
    pub fn searching(&self) -> bool {
        self.search.is_some()
    }

    /// Whether a search began since the last call. The port then asks on the
    /// buses in use, and hands over what it finds with
    /// [`Device::add_found_on_buses`].
    pub fn take_search_started(&mut self) -> bool {
        self.search.as_mut().is_some_and(|search| core::mem::take(&mut search.new))
    }

    /// What the port found on the buses in use.
    pub fn add_found_on_buses(&mut self, found_on_buses: Vec<FoundSensor, MAX_FOUND_SENSORS>) {
        if let Some(search) = &mut self.search {
            for found in found_on_buses {
                // Those past the most that a response holds are left out.
                let _ = search.found.push(found);
            }
            search.buses_done = true;
        }
    }

    /// The answer for the computer on USB, once the search is done.
    pub fn take_search_answer(&mut self) -> Option<Response> {
        self.search_answer.take()
    }

    /// Ask the next addresses on the free pins, or answer if the search is
    /// done.
    pub(super) fn step_search(&mut self, now: Millis) {
        let Some(mut search) = self.search.take() else { return };
        let response = match (&self.mode, self.pins.i2c_pins()) {
            (Mode::Typing, Some(rule)) => {
                let pins_done = i2c::address(search.asked).is_none();
                if now < search.until && !(pins_done && search.buses_done) {
                    // Worked out each time: a pin may be in use by now.
                    let free = self.free_pins();
                    for _ in 0..ADDRESSES_PER_PASS {
                        let Some(address) = i2c::address(search.asked) else { break };
                        i2c::find_at(address, &mut self.pins, free, rule, &mut search.found);
                        search.asked += 1;
                    }
                    self.search = Some(search);
                    return;
                }
                Response::Sensors(search.found)
            }
            // Wiring detection began, which has the pins now.
            _ => Response::Error(Error::Unsupported),
        };
        if let Some(id) = search.waiting.cable {
            self.peer.answer(now, id, encode(&DeviceMessage::Response(response.clone())));
        }
        if search.waiting.usb {
            self.search_answer = Some(response);
        }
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
