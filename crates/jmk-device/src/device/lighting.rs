//! Requests for the light chain, the indicator lights and their power.

use embedded_storage::nor_flash::NorFlash;
use heapless::Vec;
use jmk_proto::{
    Error,
    Indicators,
    LightingConfig,
    Pin,
    Response,
    MAX_INDICATORS,
    MAX_LAYERS,
};

use super::wiring::{
    board_pins,
    validate,
};
use super::Device;
use crate::pins::{
    Pins,
    Pull,
};

impl<P: Pins, F: NorFlash> Device<'_, P, F> {
    pub(super) fn set_light_power(&mut self, pin: Option<Pin>) -> Result<Response, Error> {
        let board = board_pins(&self.config.indicators, &self.config.power, pin);
        validate(
            &self.config.hardware,
            &self.config.more_wiring,
            &self.config.encoders,
            &self.config.lighting,
            board,
            self.config.parts(),
            &self.pins,
        )?;
        if let Some(old) = self.config.light_power.filter(|old| Some(*old) != pin) {
            // Let the old pin go, so the chain loses its power.
            self.pins.input(old, crate::pins::Pull::None);
        }
        self.config.light_power = pin;
        self.lights.changed();
        Ok(Response::Ok)
    }

    pub(super) fn set_lighting(&mut self, lighting: LightingConfig) -> Result<Response, Error> {
        validate(
            &self.config.hardware,
            &self.config.more_wiring,
            &self.config.encoders,
            &lighting,
            board_pins(&self.config.indicators, &self.config.power, self.config.light_power),
            self.config.parts(),
            &self.pins,
        )?;
        self.config.lighting = lighting;
        self.lights.changed();
        Ok(Response::Ok)
    }

    pub(super) fn identify_led(&mut self, led: Option<u8>) -> Result<Response, Error> {
        if led.is_some_and(|led| led as usize >= self.config.lighting.leds.len()) {
            return Err(Error::OutOfRange);
        }
        self.lights.identify(led);
        Ok(Response::Ok)
    }

    pub(super) fn set_indicators(&mut self, indicators: Indicators) -> Result<Response, Error> {
        validate(
            &self.config.hardware,
            &self.config.more_wiring,
            &self.config.encoders,
            &self.config.lighting,
            board_pins(&indicators, &self.config.power, self.config.light_power),
            self.config.parts(),
            &self.pins,
        )?;
        self.release_plain_light();
        self.config.indicators = indicators;
        self.lights.changed();
        Ok(Response::Ok)
    }

    pub(super) fn set_indicator_levels(&mut self, levels: Vec<u8, MAX_INDICATORS>) -> Result<Response, Error> {
        self.config.indicator_levels = levels;
        self.lights.changed();
        Ok(Response::Ok)
    }

    pub(super) fn set_layer_colors(&mut self, colors: Vec<u8, MAX_LAYERS>) -> Result<Response, Error> {
        // Layers not mentioned go back to having no colour.
        self.config.layer_colors = [0; MAX_LAYERS];
        self.config.layer_colors[..colors.len()].copy_from_slice(&colors);
        Ok(Response::Ok)
    }

    pub(super) fn release_plain_light(&mut self) {
        if let Some(pin) = self.config.indicators.pin {
            self.pins.input(pin, Pull::None);
        }
    }
}
