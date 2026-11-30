//! Requests that read and change the keymap: layers, actions, hold-tap
//! profiles, combos, macros and the layout drawn in the configurator.

use embedded_storage::nor_flash::NorFlash;
use heapless::{
    String,
    Vec,
};
use jmk_core::{
    Action,
    Combo,
    ComboOptions,
    HoldTapProfile,
    MacroStep,
    Output,
};
use jmk_proto::{
    Error,
    KeyGeometry,
    KeyParts,
    LayersWith,
    Response,
    ACTIONS_PER_CHUNK,
    LAYOUT_KEYS_PER_CHUNK,
    MACRO_STEPS_PER_CHUNK,
    MAX_COMBOS,
    MAX_HOLD_TAP_PROFILES,
    MAX_LAYERS,
    MAX_MACROS,
    MAX_MACRO_NAME,
};

use super::Device;
use crate::config::MacroError;
use crate::pins::Pins;

impl<P: Pins, F: NorFlash> Device<'_, P, F> {
    pub(super) fn set_layer_count(&mut self, count: u8, out: &mut impl Output) -> Result<Response, Error> {
        if count == 0 || count as usize > MAX_LAYERS {
            return Err(Error::OutOfRange);
        }
        self.config.layer_count = count;
        self.engine.reset(out);
        Ok(Response::Ok)
    }

    pub(super) fn get_actions(&self, layer: u8, pos: u16) -> Result<Response, Error> {
        let layer = self.config.actions.get(layer as usize).ok_or(Error::OutOfRange)?;
        let from = layer.get(pos as usize..).ok_or(Error::OutOfRange)?;
        Ok(Response::Actions(from.iter().take(ACTIONS_PER_CHUNK).copied().collect()))
    }

    pub(super) fn set_actions(
        &mut self,
        layer: u8,
        pos: u16,
        actions: Vec<Action, ACTIONS_PER_CHUNK>,
    ) -> Result<Response, Error> {
        let layer = self.config.actions.get_mut(layer as usize).ok_or(Error::OutOfRange)?;
        let end = pos as usize + actions.len();
        let target = layer.get_mut(pos as usize..end).ok_or(Error::OutOfRange)?;
        target.copy_from_slice(&actions);
        Ok(Response::Ok)
    }

    pub(super) fn set_hold_tap_profile(&mut self, index: u8, profile: HoldTapProfile) -> Result<Response, Error> {
        if index as usize >= MAX_HOLD_TAP_PROFILES {
            return Err(Error::OutOfRange);
        }
        self.config.profiles[index as usize] = profile;
        Ok(Response::Ok)
    }

    pub(super) fn set_combos(
        &mut self,
        combos: Vec<Combo, MAX_COMBOS>,
        out: &mut impl Output,
    ) -> Result<Response, Error> {
        // Held combo keys refer to combos by index.
        self.engine.reset(out);
        self.config.combo_options.truncate(combos.len());
        self.config.combos = combos;
        Ok(Response::Ok)
    }

    pub(super) fn set_combo_options(
        &mut self,
        options: Vec<ComboOptions, MAX_COMBOS>,
        out: &mut impl Output,
    ) -> Result<Response, Error> {
        if options.len() > self.config.combos.len() {
            return Err(Error::OutOfRange);
        }
        self.engine.reset(out);
        self.config.combo_options = options;
        Ok(Response::Ok)
    }

    pub(super) fn get_macro(&self, index: u8, start: u16) -> Result<Response, Error> {
        let steps = jmk_core::Keymap::macro_steps(&*self.config, index);
        if index as usize >= MAX_MACROS || start as usize > steps.len() {
            return Err(Error::OutOfRange);
        }
        let chunk = steps[start as usize..].iter().take(MACRO_STEPS_PER_CHUNK).copied().collect();
        Ok(Response::Macro { total: steps.len() as u16, steps: chunk })
    }

    pub(super) fn set_macro(
        &mut self,
        index: u8,
        start: u16,
        steps: Vec<MacroStep, MACRO_STEPS_PER_CHUNK>,
        out: &mut impl Output,
    ) -> Result<Response, Error> {
        // A macro being played must not change underneath the engine.
        self.engine.reset(out);
        match self.config.set_macro(index as usize, start as usize, &steps) {
            Ok(()) => Ok(Response::Ok),
            Err(MacroError::OutOfRange) => Err(Error::OutOfRange),
            Err(MacroError::Full) => Err(Error::Full),
        }
    }

    pub(super) fn get_macro_name(&self, index: u8) -> Result<Response, Error> {
        match self.config.macro_names.get(index as usize) {
            Some(name) => Ok(Response::MacroName(name.clone())),
            None => Err(Error::OutOfRange),
        }
    }

    pub(super) fn set_macro_name(&mut self, index: u8, name: String<MAX_MACRO_NAME>) -> Result<Response, Error> {
        match self.config.macro_names.get_mut(index as usize) {
            Some(slot) => {
                *slot = name;
                Ok(Response::Ok)
            }
            None => Err(Error::OutOfRange),
        }
    }

    pub(super) fn get_layout(&self, start: u16) -> Result<Response, Error> {
        let layout = &self.config.layout;
        let from = layout.get(start as usize..).ok_or(Error::OutOfRange)?;
        let keys = from.iter().take(LAYOUT_KEYS_PER_CHUNK).copied().collect();
        Ok(Response::Layout { total: layout.len() as u16, keys })
    }

    pub(super) fn set_layout(
        &mut self,
        start: u16,
        keys: Vec<KeyGeometry, LAYOUT_KEYS_PER_CHUNK>,
    ) -> Result<Response, Error> {
        let layout = &mut self.config.layout;
        if start as usize > layout.len() {
            return Err(Error::OutOfRange);
        }
        layout.truncate(start as usize);
        layout.extend_from_slice(&keys).map_err(|_| Error::TooManyKeys)?;
        // The keys from `start` on are new; a second rectangle belonged to the old ones.
        self.config.key_parts.retain(|part| u16::from(part.key) < start);
        Ok(Response::Ok)
    }

    pub(super) fn set_key_parts(&mut self, parts: KeyParts) -> Result<Response, Error> {
        if !crate::config::parts_fit(&parts, self.config.layout.len()) {
            return Err(Error::OutOfRange);
        }
        self.config.key_parts = parts;
        Ok(Response::Ok)
    }

    pub(super) fn set_layers_with(&mut self, with: LayersWith, out: &mut impl Output) -> Result<Response, Error> {
        self.engine.reset(out);
        self.config.layers_with = with;
        Ok(Response::Ok)
    }
}
