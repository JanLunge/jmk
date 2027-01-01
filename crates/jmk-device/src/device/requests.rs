//! The configurator's requests. Each one is answered here or by a method in
//! the module for its area.

use embedded_storage::nor_flash::NorFlash;
use jmk_core::Output;
use jmk_proto::{
    DisplayStatus,
    Error,
    Info,
    Pointer,
    PointerStatus,
    PointingConfig,
    PointingStatus,
    Request,
    Response,
    Vec,
    HOST_SCROLL_MS,
    MAX_KEYS,
    MAX_LAYERS,
    PICTURE_CHUNK,
    PROTOCOL_VERSION,
};

use super::{
    Device,
    Mode,
};
use crate::pins::Pins;

impl<P: Pins, F: NorFlash> Device<'_, P, F> {
    pub fn handle(&mut self, request: Request, out: &mut impl Output) -> Response {
        match self.try_handle(request, out) {
            Ok(response) => response,
            Err(error) => Response::Error(error),
        }
    }

    fn try_handle(&mut self, request: Request, out: &mut impl Output) -> Result<Response, Error> {
        // Any request may change the keymap; work its digest out again.
        self.digest = None;
        match request {
            Request::GetInfo => Ok(Response::Info(Info {
                protocol: PROTOCOL_VERSION,
                firmware: self.board.firmware,
                mcu: self.board.mcu,
                usable_pins: self.pins.usable(),
                max_keys: MAX_KEYS as u16,
                max_layers: MAX_LAYERS as u8,
                uid: self.board.uid,
            })),
            Request::GetHardware => Ok(Response::Hardware(self.config.hardware.clone())),
            Request::Peer(bytes) => self.ask_peer(bytes),
            Request::SetHardware(hardware) => self.set_hardware(hardware, out),
            Request::GetMoreWiring => Ok(Response::MoreWiring(self.config.more_wiring.clone())),
            Request::SetMoreWiring(more) => self.set_more_wiring(more, out),
            Request::GetDoubles => Ok(Response::Doubles(self.config.doubles.clone())),
            Request::SetDoubles(doubles) => self.set_doubles(doubles, out),
            Request::GetEncoders => Ok(Response::Encoders(self.config.encoders.clone())),
            Request::SetEncoders(encoders) => self.set_encoders(encoders, out),
            Request::GetScan => Ok(Response::Scan(self.config.scan.clone())),
            Request::GetPower => Ok(Response::Power(self.config.power.clone())),
            Request::SetPower(power) => self.set_power(power),
            Request::GetLightPower => Ok(Response::LightPower(self.config.light_power)),
            Request::SetLightPower(pin) => self.set_light_power(pin),
            // For apps from before the list of pointers (protocol 27): the
            // first trackball, without the sensor's model, which is no longer kept.
            Request::GetPointing => {
                let config = self.config.pointers.iter().find_map(Pointer::pointing).unwrap_or(PointingConfig::NONE);
                Ok(Response::Pointing(PointingStatus { config, found: None }))
            }
            Request::SetPointing(pointing) => self.set_first_ball(pointing),
            Request::GetPointers => {
                let list = self
                    .config
                    .pointers
                    .iter()
                    .zip(self.pointers_found)
                    .map(|(pointer, found)| PointerStatus { pointer: pointer.clone(), found })
                    .collect();
                Ok(Response::Pointers(list))
            }
            Request::SetPointers(pointers) => self.set_pointers(pointers),
            Request::GetDisplay => Ok(Response::Display(DisplayStatus {
                config: self.config.display.clone(),
                found: self.display_found && self.config.display.is_some(),
            })),
            Request::SetDisplay(display) => self.set_display(display),
            Request::GetDisplayLook => Ok(Response::DisplayLook(self.config.display_look)),
            Request::SetDisplayLook(look) => {
                if !look.fits() {
                    return Err(Error::OutOfRange);
                }
                self.config.display_look = look;
                Ok(Response::Ok)
            }
            Request::GetDisplayPicture { start } => {
                let picture = &self.config.display_picture;
                let from = (start as usize).min(picture.bits.len());
                let to = (from + PICTURE_CHUNK).min(picture.bits.len());
                Ok(Response::DisplayPicture {
                    width: picture.width,
                    height: picture.height,
                    start,
                    bytes: Vec::from_slice(&picture.bits[from..to]).unwrap_or_default(),
                })
            }
            Request::SetDisplayPicture { width, height, start, bytes } => {
                self.set_display_picture(width, height, start, &bytes)
            }
            Request::HostScroll(on) => {
                self.host_scroll = on.then_some(self.now + HOST_SCROLL_MS);
                Ok(Response::Ok)
            }
            Request::SetScan(scan) => self.set_scan(scan, out),
            Request::GetLayerCount => Ok(Response::LayerCount(self.config.layer_count)),
            Request::SetLayerCount(count) => self.set_layer_count(count, out),
            Request::GetActions { layer, pos } => self.get_actions(layer, pos),
            Request::SetActions { layer, pos, actions } => self.set_actions(layer, pos, actions),
            Request::GetHoldTapProfiles => {
                Ok(Response::HoldTapProfiles(self.config.profiles.iter().copied().collect()))
            }
            Request::SetHoldTapProfile { index, profile } => self.set_hold_tap_profile(index, profile),
            Request::GetTapDance(index) => self
                .config
                .tap_dances
                .get(index as usize)
                .map(|dance| Response::TapDance(*dance))
                .ok_or(Error::OutOfRange),
            Request::SetTapDance { index, dance } => {
                let slot = self.config.tap_dances.get_mut(index as usize).ok_or(Error::OutOfRange)?;
                *slot = dance;
                Ok(Response::Ok)
            }
            Request::GetCombos => Ok(Response::Combos(self.config.combos.clone())),
            Request::SetCombos(combos) => self.set_combos(combos, out),
            Request::GetComboOptions => Ok(Response::ComboOptions(self.config.combo_options.clone())),
            Request::SetComboOptions(options) => self.set_combo_options(options, out),
            Request::GetMacro { index, start } => self.get_macro(index, start),
            Request::SetMacro { index, start, steps } => self.set_macro(index, start, steps, out),
            Request::GetMeta => Ok(Response::Meta(self.config.meta.clone())),
            Request::SetMeta(meta) => {
                self.config.meta = meta;
                Ok(Response::Ok)
            }
            Request::GetLayout { start } => self.get_layout(start),
            Request::SetLayout { start, keys } => self.set_layout(start, keys),
            Request::GetKeyParts => Ok(Response::KeyParts(self.config.key_parts.clone())),
            Request::SetKeyParts(parts) => self.set_key_parts(parts),
            Request::GetBattery => self.get_battery(),
            Request::GetWireless => self.pins.wireless().map(Response::Wireless).ok_or(Error::Unsupported),
            Request::ForgetOtherHalf => {
                if self.pins.forget_other_half() {
                    Ok(Response::Ok)
                } else {
                    Err(Error::Unsupported)
                }
            }
            Request::Wireless(command) => {
                self.pins.wireless().ok_or(Error::Unsupported)?;
                out.wireless(command);
                Ok(Response::Ok)
            }
            Request::GetSplitStatus => self.get_split_status(),
            Request::Save => self.save(),
            Request::ResolveSplit { keep_this } => self.resolve_split(keep_this),
            Request::SplitAgreed { digest, revision } => self.split_agreed(digest, revision),
            Request::FactoryReset => self.factory_reset(out),
            Request::WatchKeys(on) => {
                self.watch_keys = on;
                // Report the layers afresh to whoever starts watching.
                self.reported_layers = None;
                Ok(Response::Ok)
            }
            Request::StartProbe(candidates) => self.start_probe(candidates, out),
            Request::StopProbe => {
                self.stop_probe();
                self.restart_scanning(out);
                Ok(Response::Ok)
            }
            Request::Reboot { bootloader } => {
                self.reboot = Some(bootloader);
                Ok(Response::Ok)
            }
            Request::HoldLow(None) => {
                if matches!(self.mode, Mode::Holding(_)) {
                    self.stop_probe();
                    self.restart_scanning(out);
                }
                Ok(Response::Ok)
            }
            // The answer takes a while, so `jmk_embassy::run` and `serve` start a
            // search instead. It only gets here in the simulator, which has no I2C.
            Request::FindSensors => Err(Error::Unsupported),
            Request::HoldLow(Some(pin)) => self.hold_low(pin, out),
            // `jmk_embassy::run` answers this itself, from its log. It only gets here
            // without one: in the simulator, or passed on over the split cable.
            Request::WatchLog(_) => Err(Error::Unsupported),
            Request::GetLighting => Ok(Response::Lighting(self.config.lighting.clone())),
            Request::SetLighting(lighting) => self.set_lighting(lighting),
            Request::IdentifyLed(led) => self.identify_led(led),
            Request::GetLayersWith => Ok(Response::LayersWith(self.config.layers_with)),
            Request::SetLayersWith(with) => self.set_layers_with(with, out),
            Request::GetIndicators => Ok(Response::Indicators(self.config.indicators.clone())),
            Request::SetIndicators(indicators) => self.set_indicators(indicators),
            Request::GetIndicatorLevels => Ok(Response::IndicatorLevels(self.config.indicator_levels.clone())),
            Request::SetIndicatorLevels(levels) => self.set_indicator_levels(levels),
            Request::GetLayerColors => Ok(Response::LayerColors(self.config.layer_colors.iter().copied().collect())),
            Request::SetLayerColors(colors) => self.set_layer_colors(colors),
            Request::GetLayerLights => Ok(Response::LayerLights(self.config.layer_lights)),
            Request::SetLayerLights(lights) => {
                self.config.layer_lights = lights;
                Ok(Response::Ok)
            }
            Request::GetLightsOff => Ok(Response::LightsOff(self.config.lights_off)),
            Request::SetLightsOff(off) => {
                self.config.lights_off = off;
                Ok(Response::Ok)
            }
            Request::GetMacroName { index } => self.get_macro_name(index),
            Request::GetLetterRows => Ok(Response::LetterRows(self.config.letter_rows.clone())),
            Request::SetLetterRows(rows) => {
                self.config.letter_rows = rows;
                Ok(Response::Ok)
            }
            Request::SetMacroName { index, name } => self.set_macro_name(index, name),
        }
    }
}
