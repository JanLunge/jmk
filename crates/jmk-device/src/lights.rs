//! Works out what colour every light shows.

use jmk_core::{
    Action,
    Basic,
    LightKey,
    Millis,
};
use jmk_proto::{
    ColorOrder,
    Effect,
    Indicator,
    KeyGeometry,
    KeyParts,
    LayerLight,
    LayerLights,
    Led,
    LightZone,
    LightingConfig,
    Pin,
    Shows,
    WirelessStatus,
    LAYER_HUES,
    MAX_LEDS,
};

use crate::config::Config;
use crate::pins::{
    Pins,
    Pull,
};

/// Time between frames.
const FRAME_MS: Millis = 20;
/// An unchanged picture is sent again this often, for a chain that got its
/// power after the controller did.
const REPEAT_MS: Millis = 1000;
/// How much a pressed key's glow fades per frame, out of 255.
const FADE: u8 = 10;
/// Brightness of the one light shown by [`Lights::identify`].
const IDENTIFY: u8 = 90;
/// Ripples running at once; a further key press replaces the oldest.
const RIPPLES: usize = 6;
/// Width of a ripple's ring, in the lights' coordinates (0..=255 across).
const RING: u32 = 40;
/// How long the chain's power stays on after the lights went dark, so that
/// typing does not switch it on and off all the time.
const POWER_LINGER_MS: Millis = 3000;
/// How long a chain needs after its power came on before it takes colours.
const POWER_SETTLE_MS: Millis = 120;

#[derive(Clone, Copy)]
struct Ripple {
    x: u8,
    y: u8,
    started: Millis,
}

pub(crate) struct Lights {
    frame: [[u8; 3]; MAX_LEDS],
    /// Glow left on each light from a key press.
    heat: [u8; MAX_LEDS],
    ripples: [Option<Ripple>; RIPPLES],
    next_frame: Millis,
    last_sent: Option<Millis>,
    identify: Option<u8>,
    /// Until when the lights show what a light key changed, whatever the
    /// layer it is on makes of it.
    changing: Millis,
    /// Whether the plain light is on, once it was set.
    plain: Option<bool>,
    /// The chain's power: when it came on, and when the lights last showed
    /// something.
    powered: Option<Millis>,
    lit_at: Option<Millis>,
    /// How many lights the last picture sent had. A chain keeps the colours
    /// it was last given, so lights left off a shorter picture are sent
    /// dark once.
    sent_len: usize,
}

impl Lights {
    pub const fn new() -> Self {
        Self {
            frame: [[0; 3]; MAX_LEDS],
            heat: [0; MAX_LEDS],
            ripples: [None; RIPPLES],
            next_frame: 0,
            last_sent: None,
            identify: None,
            changing: 0,
            plain: None,
            powered: None,
            lit_at: None,
            sent_len: 0,
        }
    }

    /// Show only this light, or go back to the effects.
    pub fn identify(&mut self, led: Option<u8>) {
        self.identify = led;
        self.changed();
    }

    /// Send the next picture even if it looks the same.
    pub fn changed(&mut self) {
        self.last_sent = None;
        self.plain = None;
    }

    /// A light key changed something.
    pub fn light_key(&mut self, now: Millis) {
        self.changing = now + CHANGING_MS;
    }

    /// A key of either half went down. `layout` is where every key sits,
    /// the same on both halves, so a ripple starts in the same place on
    /// each.
    pub fn key_pressed(
        &mut self,
        config: &LightingConfig,
        layer_lights: &LayerLights,
        layout: &[KeyGeometry],
        parts: &KeyParts,
        pos: u16,
        now: Millis,
    ) {
        for (heat, led) in self.heat.iter_mut().zip(&config.leds) {
            if led.key == Led::UNDERGLOW || led.key as u16 == pos {
                *heat = 255;
            }
        }
        let ripples = |keys: &LightZone, underglow: &LightZone| {
            keys.effect == Effect::Ripple || underglow.effect == Effect::Ripple
        };
        // On any layer: the ring may still run when that layer comes on.
        let on_a_layer = |light: &LayerLight| match light {
            LayerLight::Own { keys, underglow } => ripples(keys, underglow),
            LayerLight::Base | LayerLight::Tint | LayerLight::Keys => false,
        };
        if !ripples(&config.keys, &config.underglow) && !layer_lights.iter().any(on_a_layer) {
            return;
        }
        let Some((x, y)) = key_place(layout, parts, pos as usize) else { return };
        let slot = match self.ripples.iter().position(Option::is_none) {
            Some(free) => free,
            None => (0..RIPPLES).min_by_key(|&i| self.ripples[i].map_or(0, |r| r.started)).unwrap_or(0),
        };
        self.ripples[slot] = Some(Ripple { x, y, started: now });
    }

    /// `clock` is the time the effects move by: the same on both halves of
    /// a split, so they move as one. `state` is the active layers and the
    /// lock keys as the computer reports them, for the indicators.
    pub fn tick(&mut self, all: &Config, state: (u8, u8), now: Millis, clock: Millis, pins: &mut impl Pins) {
        let Config { lighting: config, indicators, layer_colors, light_power: power, .. } = all;
        let power = *power;
        if now < self.next_frame {
            return;
        }
        self.next_frame = now + FRAME_MS;
        let changing = now < self.changing;
        let (keys, underglow) = zones(all, state.0, changing);
        let layer_light = all.layer_lights[top_layer(state.0)];
        // Only the keys that the layer changes, in this colour.
        let only_keys = (layer_light == LayerLight::Keys && !changing && !all.lights_off)
            .then(|| top_layer_color(state.0, layer_colors))
            .flatten()
            .map(|(hue, sat)| hsv(hue, sat, if keys.val == 0 { FIRST_BRIGHTNESS } else { keys.val }));
        let ripple_speed = keys.speed.max(underglow.speed);
        for ripple in &mut self.ripples {
            if ripple.is_some_and(|r| ripple_radius(ripple_speed, now - r.started) > 362 + RING) {
                *ripple = None;
            }
        }
        // The last indicator of a light whose state is on, with its colour.
        let shown = |led: usize| {
            let at =
                indicators.list.iter().rposition(|i| i.led as usize == led && is_on(i.shows, state, layer_colors))?;
            let i = indicators.list[at];
            let (hue, sat) = match i.shows {
                Shows::TopLayer => top_layer_color(state.0, layer_colors)?,
                _ => (i.hue, i.sat),
            };
            Some(hsv(hue, sat, all.indicator_levels.get(at).copied().unwrap_or(255)))
        };
        if let Some(pin) = indicators.pin {
            let plain = shown(Indicator::BOARD as usize).is_some();
            if self.plain != Some(plain) {
                self.plain = Some(plain);
                if plain != indicators.active_low {
                    pins.drive_high(pin);
                } else {
                    pins.drive_low(pin);
                }
            }
        }
        if config.leds.is_empty() {
            if self.sent_len > 0 {
                self.darken(pins);
            }
            self.power_off(power, pins);
            return;
        }
        let count = config.leds.len();
        let mut different = false;
        for (index, led) in config.leds.iter().enumerate() {
            let zone = if led.key == Led::UNDERGLOW { &underglow } else { &keys };
            let rgb = match self.identify {
                Some(shown) if shown as usize == index => [IDENTIFY; 3],
                Some(_) => [0; 3],
                None => {
                    let rgb = match shown(index) {
                        Some(rgb) => rgb,
                        None if only_keys.is_some() && led.key != Led::UNDERGLOW => {
                            only_keys.filter(|_| differs(all, state.0, led.key)).unwrap_or_default()
                        }
                        None if zone.effect == Effect::Ripple => {
                            ripple_color(zone, led, &self.ripples, ripple_speed, now)
                        }
                        None => color(zone, led, self.heat[index], clock),
                    };
                    scale(rgb, config.limit)
                }
            };
            let wire = match config.order {
                ColorOrder::Grb => [rgb[1], rgb[0], rgb[2]],
                ColorOrder::Rgb => rgb,
            };
            different |= self.frame[index] != wire;
            self.frame[index] = wire;
            self.heat[index] = self.heat[index].saturating_sub(FADE);
        }
        if let Some(pin) = power {
            if self.frame[..count].iter().any(|rgb| *rgb != [0; 3]) {
                self.lit_at = Some(now);
            }
            let wanted = self.lit_at.is_some_and(|at| now < at + POWER_LINGER_MS);
            match (self.powered, wanted) {
                (None, true) => {
                    pins.drive_high(pin);
                    self.powered = Some(now);
                }
                (Some(_), false) => {
                    pins.input(pin, Pull::None);
                    self.powered = None;
                }
                _ => {}
            }
            // The chain takes colours once its power has settled: send the
            // picture again then.
            if self.powered.is_some_and(|on| now >= on + POWER_SETTLE_MS && now < on + POWER_SETTLE_MS + FRAME_MS) {
                different = true;
            }
        }
        different |= self.sent_len > count;
        if different || self.last_sent.is_none_or(|at| now >= at + REPEAT_MS) {
            self.last_sent = Some(now);
            let len = count.max(self.sent_len);
            self.frame[count..len].fill([0; 3]);
            pins.show_lights(&self.frame[..len]);
            self.sent_len = count;
        }
    }

    /// Send every light that was lit dark, e.g. on a data pin that is about
    /// to be given up: the chain would keep its colours otherwise. Returns
    /// whether there was anything to darken.
    pub fn darken(&mut self, pins: &mut impl Pins) -> bool {
        let len = core::mem::take(&mut self.sent_len);
        if len == 0 {
            return false;
        }
        self.frame[..len].fill([0; 3]);
        pins.show_lights(&self.frame[..len]);
        // Whatever comes next is sent in full.
        self.changed();
        true
    }

    /// Switch the chain's power off now, before the board sleeps.
    pub fn power_off(&mut self, power: Option<Pin>, pins: &mut impl Pins) {
        if let (Some(pin), Some(_)) = (power, self.powered.take()) {
            pins.input(pin, Pull::None);
        }
    }
}

fn is_on(shows: Shows, (layers, locks): (u8, u8), layer_colors: &[u8]) -> bool {
    // The lock keys as in the keyboard's output report.
    match shows {
        Shows::NumLock => locks & 1 != 0,
        Shows::CapsLock => locks & 2 != 0,
        Shows::ScrollLock => locks & 4 != 0,
        Shows::Layer(layer) => layer < 8 && layers >> layer & 1 != 0,
        Shows::TopLayer => top_layer_color(layers, layer_colors).is_some(),
        // The radio's state rides above the lock keys; see `WirelessStatus::to_bits`.
        Shows::Profile(_) | Shows::Connected | Shows::Unpaired | Shows::Reaching => WirelessStatus::shows(locks, shows),
    }
}

/// What the lights under the keys and the underglow show on the highest layer
/// that is on. While a light key is `changing` them, a layer that only makes
/// something else of the base's lights shows those.
fn zones(config: &Config, layers: u8, changing: bool) -> (LightZone, LightZone) {
    if config.lights_off {
        return Default::default();
    }
    let base = (config.lighting.keys, config.lighting.underglow);
    let top = top_layer(layers);
    if top == 0 {
        return base;
    }
    match config.layer_lights[top] {
        LayerLight::Base | LayerLight::Keys => base,
        LayerLight::Tint if changing => base,
        LayerLight::Own { keys, underglow } => (keys, underglow),
        LayerLight::Tint => {
            let Some((hue, sat)) = top_layer_color(layers, &config.layer_colors) else { return base };
            let tinted = |zone: LightZone| {
                let effect = if zone.effect == Effect::Rainbow { Effect::Solid } else { zone.effect };
                LightZone { effect, hue, sat, ..zone }
            };
            (tinted(base.0), tinted(base.1))
        }
    }
}

/// Whether the key at `pos` does something else on these layers than on the
/// base layer. One that does nothing there does not count.
fn differs(config: &Config, layers: u8, pos: u8) -> bool {
    let pos = pos as usize;
    let action = |layer: usize| config.actions[layer].get(pos).copied().unwrap_or(Action::Transparent);
    (1..config.layer_count as usize)
        .rev()
        .filter(|layer| layers >> layer & 1 != 0)
        .map(action)
        .find(|action| *action != Action::Transparent)
        .is_some_and(|there| there != Action::Basic(Basic::None) && there != action(0))
}

const EFFECTS: [Effect; 5] = [Effect::Solid, Effect::Breathing, Effect::Rainbow, Effect::Reactive, Effect::Ripple];
/// What lights start with that were never set up: as the configurator does.
const FIRST_BRIGHTNESS: u8 = 77;
const FIRST_SPEED: u8 = 20;
/// How much one press changes the brightness and the speed, and the colour.
const STEP: u8 = 17;
const COLOR_STEP: u8 = 8;
/// How long the lights show a change; see [`Lights::changing`].
const CHANGING_MS: Millis = 2000;

/// Change what the lights show on the layer `top`: its own lights if it has
/// some, else those of the base. Nothing here may depend on this board's own
/// wiring, as the other half does the same with its copy.
pub(crate) fn press_light_key(config: &mut Config, key: LightKey, top: usize) {
    // The other keys switch them on too, or they would seem to do nothing.
    config.lights_off = key == LightKey::Toggle && !config.lights_off;
    let zones = match config.layer_lights.get_mut(top) {
        Some(LayerLight::Own { keys, underglow }) if top > 0 => [keys, underglow],
        _ => [&mut config.lighting.keys, &mut config.lighting.underglow],
    };
    // One group that is off stays off, unless there is nothing else.
    let all_off = zones.iter().all(|zone| zone.effect == Effect::Off);
    for zone in zones {
        if zone.effect == Effect::Off && !all_off || key == LightKey::Toggle {
            continue;
        }
        let at = EFFECTS.iter().position(|effect| *effect == zone.effect);
        match key {
            LightKey::Toggle => {}
            _ if at.is_none() => {
                zone.effect = Effect::Solid;
                if zone.val == 0 {
                    *zone = LightZone { sat: 255, val: FIRST_BRIGHTNESS, speed: FIRST_SPEED, ..*zone };
                }
            }
            LightKey::NextEffect => zone.effect = EFFECTS[(at.unwrap_or(0) + 1) % EFFECTS.len()],
            LightKey::PreviousEffect => zone.effect = EFFECTS[(at.unwrap_or(0) + EFFECTS.len() - 1) % EFFECTS.len()],
            LightKey::Brighter => zone.val = zone.val.saturating_add(STEP),
            // Never dark: that is what the toggle is for.
            LightKey::Dimmer => zone.val = zone.val.saturating_sub(STEP).max(STEP.min(zone.val)),
            LightKey::NextHue => zone.hue = zone.hue.wrapping_add(COLOR_STEP),
            LightKey::PreviousHue => zone.hue = zone.hue.wrapping_sub(COLOR_STEP),
            LightKey::MoreColor => zone.sat = zone.sat.saturating_add(STEP),
            LightKey::LessColor => zone.sat = zone.sat.saturating_sub(STEP),
            LightKey::Faster => zone.speed = zone.speed.saturating_add(STEP),
            LightKey::Slower => zone.speed = zone.speed.saturating_sub(STEP),
        }
    }
}

/// The highest of these layers, 0 for the base.
pub(crate) fn top_layer(layers: u8) -> usize {
    7usize.saturating_sub(layers.leading_zeros() as usize)
}

/// The colour of the highest layer that is on, the way the app shows layer
/// colours: a layer's own, or one by its place; the base has none unless it
/// was given one.
fn top_layer_color(layers: u8, layer_colors: &[u8]) -> Option<(u8, u8)> {
    let top = top_layer(layers);
    let chosen = layer_colors.get(top).copied().unwrap_or(0) as usize;
    let number = match chosen {
        1..=10 => chosen,
        _ if top == 0 => return None,
        _ => (top - 1) % LAYER_HUES.len() + 1,
    };
    Some(LAYER_HUES[number - 1])
}

fn color(zone: &LightZone, led: &Led, heat: u8, now: Millis) -> [u8; 3] {
    // A full cycle takes about 26 s at speed 1 and 0.4 s at speed 255.
    let phase = (now * (zone.speed as Millis + 1) / 100) as u8;
    match zone.effect {
        Effect::Off => [0; 3],
        Effect::Solid => hsv(zone.hue, zone.sat, zone.val),
        Effect::Breathing => {
            // Up and down in a triangle, squared so the dark end lasts.
            let wave = if phase < 128 { phase * 2 } else { (255 - phase) * 2 } as u16;
            let level = 8 + wave * wave / 264;
            hsv(zone.hue, zone.sat, (zone.val as u16 * level.min(255) / 255) as u8)
        }
        Effect::Rainbow => hsv(zone.hue.wrapping_add(led.x).wrapping_sub(phase), zone.sat.max(1), zone.val),
        Effect::Reactive => hsv(zone.hue, zone.sat, (zone.val as u16 * heat as u16 / 255) as u8),
        // Drawn by `ripple_color`.
        Effect::Ripple => [0; 3],
    }
}

/// How far a ripple has run after `age` ms, in the lights' coordinates.
fn ripple_radius(speed: u8, age: Millis) -> u32 {
    // From about 100 units a second at speed 0 to 610 at 255.
    (age * (100 + speed as Millis * 2) / 1000) as u32
}

fn ripple_color(zone: &LightZone, led: &Led, ripples: &[Option<Ripple>], speed: u8, now: Millis) -> [u8; 3] {
    let mut level = 0u32;
    for ripple in ripples.iter().flatten() {
        let age = now.saturating_sub(ripple.started);
        let radius = ripple_radius(speed, age);
        let dx = led.x as i32 - ripple.x as i32;
        let dy = led.y as i32 - ripple.y as i32;
        let distance = isqrt((dx * dx + dy * dy) as u32);
        let off = distance.abs_diff(radius);
        if off >= RING {
            continue;
        }
        // Brightest on the ring's middle, dimmer the further it has run.
        let across = 255 * (RING - off) / RING;
        let fade = 255u32.saturating_sub(radius * 255 / (362 + RING));
        level = level.max(across * fade / 255);
    }
    hsv(zone.hue, zone.sat, (zone.val as u32 * level / 255) as u8)
}

fn isqrt(n: u32) -> u32 {
    let mut root = 0u32;
    let mut bit = 1u32 << 30;
    let mut n = n;
    while bit > n {
        bit >>= 2;
    }
    while bit != 0 {
        if n >= root + bit {
            n -= root + bit;
            root = (root >> 1) + bit;
        } else {
            root >>= 1;
        }
        bit >>= 2;
    }
    root
}

/// Where the middle of a key sits in the lights' coordinates, as the
/// configurator places a light under it (`placeAtKey` in
/// app/src/lib/lighting.ts): 0..=255 across the longer side of the box
/// around all keys, turned as they are drawn.
pub(crate) fn key_place(layout: &[KeyGeometry], parts: &KeyParts, pos: usize) -> Option<(u8, u8)> {
    let key = layout.get(pos).filter(|key| key.w > 0)?;
    let (mut left, mut top, mut right, mut bottom) = (i32::MAX, i32::MAX, i32::MIN, i32::MIN);
    for (index, key) in layout.iter().enumerate().filter(|(_, key)| key.w > 0) {
        let second = parts.iter().find(|part| part.key as usize == index && part.w > 0 && part.h > 0);
        let rects = [
            Some((key.x as i32, key.y as i32, key.w as i32, key.h as i32)),
            second.map(|p| (key.x as i32 + p.x as i32, key.y as i32 + p.y as i32, p.w as i32, p.h as i32)),
        ];
        for (x, y, w, h) in rects.into_iter().flatten() {
            for (cx, cy) in [(x, y), (x + w, y), (x + w, y + h), (x, y + h)] {
                let (cx, cy) = turn(key, cx, cy);
                left = left.min(cx);
                top = top.min(cy);
                right = right.max(cx);
                bottom = bottom.max(cy);
            }
        }
    }
    let size = (right - left).max(bottom - top).max(1);
    let scale = |value: i32| ((value * 255 * 2 + size) / (size * 2)).clamp(0, 255) as u8;
    Some((scale(key.x as i32 + key.w as i32 / 2 - left), scale(key.y as i32 + key.h as i32 / 2 - top)))
}

/// A point of the layout turned around the key's centre by its angle.
fn turn(key: &KeyGeometry, x: i32, y: i32) -> (i32, i32) {
    let degrees = ((key.r as i32 + 5).div_euclid(10)).rem_euclid(360);
    let (sin, cos) = (sine(degrees), sine(degrees + 90));
    let cx = key.x as i32 + key.w as i32 / 2;
    let cy = key.y as i32 + key.h as i32 / 2;
    let (dx, dy) = (x - cx, y - cy);
    (cx + (dx * cos - dy * sin) / 16384, cy + (dx * sin + dy * cos) / 16384)
}

/// The sine of whole degrees, times 16384.
fn sine(degrees: i32) -> i32 {
    // Every 6 degrees from 0 to 90; between them straight lines, which are
    // off by less than 0.1 %.
    const TABLE: [i32; 16] =
        [0, 1713, 3406, 5063, 6664, 8192, 9630, 10963, 12176, 13255, 14189, 14968, 15582, 16026, 16294, 16384];
    let degrees = degrees.rem_euclid(360);
    let (quarter, sign) = match degrees {
        0..=90 => (degrees, 1),
        91..=180 => (180 - degrees, 1),
        181..=270 => (degrees - 180, -1),
        _ => (360 - degrees, -1),
    };
    let (step, rest) = (quarter / 6, quarter % 6);
    let low = TABLE[step as usize];
    let high = TABLE[(step as usize + 1).min(15)];
    sign * (low + (high - low) * rest / 6)
}

fn scale(rgb: [u8; 3], limit: u8) -> [u8; 3] {
    rgb.map(|part| (part as u16 * limit as u16 / 255) as u8)
}

/// Hue, saturation and brightness (each 0..=255) as red, green and blue.
pub(crate) fn hsv(hue: u8, sat: u8, val: u8) -> [u8; 3] {
    if sat == 0 {
        return [val; 3];
    }
    // Six regions of 43 hue steps each.
    let region = hue / 43;
    let rest = (hue - region * 43) as u16 * 6;
    let (sat, val) = (sat as u16, val as u16);
    let p = (val * (255 - sat) / 255) as u8;
    let q = (val * (255 - sat * rest / 255) / 255) as u8;
    let t = (val * (255 - sat * (255 - rest) / 255) / 255) as u8;
    let val = val as u8;
    match region {
        0 => [val, t, p],
        1 => [q, val, p],
        2 => [p, val, t],
        3 => [p, q, val],
        4 => [t, p, val],
        _ => [val, p, q],
    }
}
