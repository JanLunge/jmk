//! Requests that write the configuration to flash or wipe it.

use embedded_storage::nor_flash::NorFlash;
use jmk_core::Output;
use jmk_proto::{
    Error,
    Response,
};

use super::Device;
use crate::pins::Pins;

impl<P: Pins, F: NorFlash> Device<'_, P, F> {
    pub(super) fn save(&mut self) -> Result<Response, Error> {
        // A keymap on its way in waits in the memory a save uses.
        self.fetch = None;
        let digest = self.config.shared_digest();
        let changed = digest != self.stored_digest;
        if changed {
            self.config.revision += 1;
        }
        if self.storage.save(self.config).is_err() {
            self.config.revision -= changed as u32;
            return Err(Error::Storage);
        }
        self.stored_digest = digest;
        Ok(Response::Ok)
    }

    pub(super) fn factory_reset(&mut self, out: &mut impl Output) -> Result<Response, Error> {
        // When adding to this list, consider if `load_saved` needs it too.
        self.lights.identify(None);
        self.stop_probe();
        self.release_pins();
        self.config.reset();
        self.picture_revision = self.picture_revision.wrapping_add(1);
        self.restart_scanning(out);
        self.storage.erase().map_err(|_| Error::Storage)?;
        self.stored_digest = self.config.shared_digest();
        (self.force, self.take) = (false, false);
        Ok(Response::Ok)
    }
}
