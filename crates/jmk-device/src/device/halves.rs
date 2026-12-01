//! Requests about the two halves of a split: passing a request on to the
//! other half, its battery, and whether the halves have the same keymap.

use embedded_storage::nor_flash::NorFlash;
use heapless::Vec;
use jmk_proto::{
    Error,
    Response,
    SplitConfig,
    SplitStatus,
    SplitSync,
    MAX_PEER_MESSAGE,
};

use super::Device;
use crate::pins::Pins;

impl<P: Pins, F: NorFlash> Device<'_, P, F> {
    pub(super) fn ask_peer(&mut self, bytes: Vec<u8, MAX_PEER_MESSAGE>) -> Result<Response, Error> {
        if self.config.hardware.split == SplitConfig::None {
            return Err(Error::Unsupported);
        }
        if !self.split.connected(self.now) {
            return Err(Error::NotConnected);
        }
        self.peer.ask(self.now, bytes);
        Ok(Response::Ok)
    }

    pub(super) fn get_battery(&mut self) -> Result<Response, Error> {
        let this = self.pins.battery(&self.config.power.battery);
        let other =
            if self.config.hardware.split == SplitConfig::None { None } else { self.split.peer_battery(self.now) };
        Ok(Response::Battery { this, other })
    }

    pub(super) fn get_split_status(&mut self) -> Result<Response, Error> {
        let digest = *self.digest.get_or_insert_with(|| self.config.shared_digest());
        Ok(Response::SplitStatus(SplitStatus {
            connected: self.split.connected(self.now),
            remote_positions: self.split.remote_positions() as u16,
            leading: self.leading,
            // A change made since the last pass has not been compared yet.
            sync: if self.sync_of == Some((digest, digest == self.stored_digest)) {
                self.sync
            } else {
                SplitSync::Unknown
            },
            peer_uid: self.split.peer_uid(),
            revision: self.config.revision,
            peer_revision: self.split.peer(self.now).map_or(0, |peer| peer.revision),
            digest,
            base: self.config.base,
        }))
    }

    pub(super) fn resolve_split(&mut self, keep_this: bool) -> Result<Response, Error> {
        if self.config.hardware.split == SplitConfig::None {
            return Err(Error::Unsupported);
        }
        self.force = keep_this;
        self.take = !keep_this;
        Ok(Response::Ok)
    }

    pub(super) fn split_agreed(&mut self, digest: u32, revision: u32) -> Result<Response, Error> {
        let mine = self.config.shared_digest();
        if mine != digest {
            return Err(Error::OutOfRange);
        }
        if self.config.base != Some(digest) || self.config.revision < revision {
            self.config.base = Some(digest);
            self.config.revision = self.config.revision.max(revision);
            if mine == self.stored_digest {
                self.storage.save(self.config).map_err(|_| Error::Storage)?;
            }
        }
        Ok(Response::Ok)
    }
}
