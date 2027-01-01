//! Saves the configuration to flash.
//!
//! Two slots are written alternately, so a power cut during a save leaves the
//! previous configuration intact. Each slot holds a header (magic, sequence
//! number, length, CRC-32) followed by the postcard-encoded configuration.
//!
//! The magic says the format. This firmware writes "JMK3" and reads it, "JMK2"
//! and the first format, "JMK1" (see [`jmk1`]), turning an older save into
//! JMK3 with its next save. JMK2 is JMK3 with the pointing devices in the
//! shape before protocol 31 (see [`jmk2`]). Firmware that only knows an
//! older format finds no save in a newer slot and starts from defaults, until
//! something new enough saves again.

mod jmk1;
mod jmk2;

use embedded_storage::nor_flash::NorFlash;
use heapless::Vec;
use jmk_core::{
    Combo,
    ComboOptions,
    TapDance,
};
use jmk_proto::{
    DisplayConfig,
    DisplayLook,
    DisplayPicture,
    Doubles,
    HardwareConfig,
    Indicators,
    KeyParts,
    LayerLights,
    LayersWith,
    LightingConfig,
    Pin,
    Pointer,
    PowerConfig,
    ScanConfig,
    MAX_COMBOS,
    MAX_INDICATORS,
    MAX_KEYS,
    MAX_POINTERS,
    MAX_TAP_DANCES,
};
use serde::de::DeserializeOwned;
use serde::Serialize;

use crate::config::{
    parts_fit,
    Config,
};

pub(crate) const SLOT_SIZE: u32 = 16 * 1024;
/// Flash the storage region needs. Must start on an erase boundary.
pub const STORAGE_SIZE: u32 = 2 * SLOT_SIZE;
const HEADER: usize = 16;
/// The format this firmware writes.
const MAGIC: u32 = 0x334B_4D4A; // "JMK3"
/// The format before, still read: its pointers are in the shape of [`jmk2`].
const MAGIC_JMK2: u32 = 0x324B_4D4A; // "JMK2"
/// The first format, still read.
const MAGIC_JMK1: u32 = 0x314B_4D4A; // "JMK1"

pub struct Storage<F> {
    flash: F,
    /// Offset of the region within the flash driver's address space.
    base: u32,
    buf: &'static mut [u8; SLOT_SIZE as usize],
    /// Slot and sequence number of the newest valid save.
    current: Option<(u32, u32)>,
}

#[derive(Debug)]
pub struct StorageError;

impl<F: NorFlash> Storage<F> {
    pub fn new(flash: F, base: u32, buf: &'static mut [u8; SLOT_SIZE as usize]) -> Self {
        Self { flash, base, buf, current: None }
    }

    /// Load the newest valid save into `config`. Returns false if there is
    /// none; `config` then holds the defaults.
    pub fn load(&mut self, config: &mut Config) -> bool {
        let mut newest: Option<(u32, u32)> = None;
        for slot in 0..2 {
            if let Some(seq) = self.read_slot(slot) {
                if newest.is_none_or(|(_, s)| seq > s) {
                    newest = Some((slot, seq));
                }
            }
        }
        self.current = newest;
        let Some((slot, _)) = newest else {
            config.reset();
            return false;
        };
        // The buffer holds whichever slot was checked last, so read again.
        if self.read_slot(slot).is_none() {
            config.reset();
            return false;
        }
        let word = |i: usize| u32::from_le_bytes(bytes(&self.buf[..], i));
        let (magic, len) = (word(0), word(8) as usize);
        let payload = &self.buf[HEADER..HEADER + len];
        let loaded = match magic {
            MAGIC => decode(payload, config, false),
            MAGIC_JMK2 => decode(payload, config, true),
            _ => jmk1::decode(payload, config),
        }
        .is_some();
        if !loaded {
            // A save from an incompatible version may have been half applied.
            config.reset();
        }
        if !config.hardware.encoders.is_empty() {
            config.encoders = config.hardware.take_encoders();
        }
        loaded
    }

    pub fn save(&mut self, config: &Config) -> Result<(), StorageError> {
        let (slot, seq) = match self.current {
            Some((slot, seq)) => (1 - slot, seq.wrapping_add(1)),
            None => (0, 1),
        };
        let (header, payload) = self.buf.split_at_mut(HEADER);
        let len = encode(config, payload).ok_or(StorageError)?;
        header[0..4].copy_from_slice(&MAGIC.to_le_bytes());
        header[4..8].copy_from_slice(&seq.to_le_bytes());
        header[8..12].copy_from_slice(&(len as u32).to_le_bytes());
        header[12..16].copy_from_slice(&crc32(&payload[..len]).to_le_bytes());

        let start = self.base + slot * SLOT_SIZE;
        let total = (HEADER + len).next_multiple_of(F::WRITE_SIZE.max(4));
        // Only what is written: the keyboard stands still while it erases.
        let erased = total.next_multiple_of(F::ERASE_SIZE) as u32;
        self.flash.erase(start, start + erased).map_err(|_| StorageError)?;
        self.flash.write(start, &self.buf[..total]).map_err(|_| StorageError)?;
        self.current = Some((slot, seq));
        Ok(())
    }

    /// Memory to work in between saves. A save overwrites it.
    pub(crate) fn scratch(&mut self) -> &mut [u8] {
        &mut self.buf[..]
    }

    pub fn erase(&mut self) -> Result<(), StorageError> {
        self.current = None;
        self.flash.erase(self.base, self.base + STORAGE_SIZE).map_err(|_| StorageError)
    }

    /// Read a slot into the buffer. Returns its sequence number if valid.
    fn read_slot(&mut self, slot: u32) -> Option<u32> {
        let start = self.base + slot * SLOT_SIZE;
        self.flash.read(start, &mut self.buf[..HEADER]).ok()?;
        let word = |i: usize| u32::from_le_bytes(bytes(&self.buf[..], i));
        let (magic, seq, len, crc) = (word(0), word(4), word(8) as usize, word(12));
        if !matches!(magic, MAGIC | MAGIC_JMK2 | MAGIC_JMK1) || len > self.buf.len() - HEADER {
            return None;
        }
        self.flash.read(start + HEADER as u32, &mut self.buf[HEADER..HEADER + len]).ok()?;
        (crc32(&self.buf[HEADER..HEADER + len]) == crc).then_some(seq)
    }
}

/// The settings in the order a JMK3 save holds them, as JMK2 did. A setting added later
/// goes at the end, and [`decode`] gives it its default when a save ends
/// before it, as JMK1 did.
fn encode(config: &Config, buf: &mut [u8]) -> Option<usize> {
    fn put<T: Serialize>(buf: &mut [u8], used: &mut usize, value: &T) -> Option<()> {
        *used += postcard::to_slice(value, &mut buf[*used..]).ok()?.len();
        Some(())
    }
    let mut used = 0;
    put(buf, &mut used, &config.hardware)?;
    put(buf, &mut used, &config.layer_count)?;
    put(buf, &mut used, &config.profiles)?;
    put(buf, &mut used, &config.combos)?;
    put(buf, &mut used, &config.combo_options)?;
    put(buf, &mut used, &config.meta)?;
    put(buf, &mut used, &config.layout)?;
    put(buf, &mut used, &config.key_parts)?;
    put(buf, &mut used, &config.macro_ends)?;
    put(buf, &mut used, &config.macro_steps)?;
    put(buf, &mut used, &config.macro_names)?;
    for layer in &config.actions[..config.layer_count as usize] {
        for action in layer {
            put(buf, &mut used, action)?;
        }
    }
    put(buf, &mut used, &config.layer_colors)?;
    put(buf, &mut used, &config.layers_with)?;
    put(buf, &mut used, &config.letter_rows)?;
    put(buf, &mut used, &config.revision)?;
    put(buf, &mut used, &config.base)?;
    put(buf, &mut used, &config.more_wiring)?;
    put(buf, &mut used, &config.doubles)?;
    put(buf, &mut used, &config.scan)?;
    put(buf, &mut used, &config.lighting)?;
    put(buf, &mut used, &config.light_power)?;
    put(buf, &mut used, &config.indicators)?;
    put(buf, &mut used, &config.indicator_levels)?;
    put(buf, &mut used, &config.power)?;
    put(buf, &mut used, &config.pointers)?;
    // Only when there is one: firmware from before displays (protocol 31
    // and older) refuses a save with more than it knows, and would start from
    // defaults after going back to it.
    // The display's look and picture likewise, each after the one before
    // (or its absence). A picture still being sent is not kept.
    // The tap dances come after all three, then the encoders, the lights of
    // each layer, and whether the lights are off.
    let layer_lights = config.lights_off || config.layer_lights != LayerLights::default();
    let encoders = layer_lights || !config.encoders.is_empty();
    let dances = encoders || config.tap_dances.iter().any(|dance| *dance != TapDance::EMPTY);
    let picture = !config.display_picture.is_empty() && config.display_picture.fits();
    let look = dances || picture || config.display_look != DisplayLook::DEFAULT;
    if config.display.is_some() || look {
        put(buf, &mut used, &config.display)?;
    }
    if look {
        put(buf, &mut used, &config.display_look)?;
    }
    if picture {
        put(buf, &mut used, &config.display_picture)?;
    } else if dances {
        put(buf, &mut used, &DisplayPicture::NONE)?;
    }
    if dances {
        put(buf, &mut used, &config.tap_dances)?;
    }
    if encoders {
        put(buf, &mut used, &config.encoders)?;
    }
    if layer_lights {
        put(buf, &mut used, &config.layer_lights)?;
    }
    if config.lights_off {
        put(buf, &mut used, &config.lights_off)?;
    }
    Some(used)
}

/// Read a JMK3 save into `config`, or with `jmk2` a JMK2 save, whose
/// pointers are in the shape before. Only what the firmware would accept
/// over USB counts as a save it wrote.
fn decode(mut bytes: &[u8], config: &mut Config, jmk2: bool) -> Option<()> {
    let hardware: HardwareConfig = take(&mut bytes)?;
    let layer_count: u8 = take(&mut bytes)?;
    if layer_count == 0 || layer_count as usize > config.actions.len() {
        return None;
    }
    let profiles = take(&mut bytes)?;
    let combos: Vec<Combo, MAX_COMBOS> = take(&mut bytes)?;
    let combo_options: Vec<ComboOptions, MAX_COMBOS> = take(&mut bytes)?;
    config.meta = take(&mut bytes)?;
    config.layout = take(&mut bytes)?;
    let key_parts: KeyParts = take(&mut bytes)?;
    config.macro_ends = take(&mut bytes)?;
    config.macro_steps = take(&mut bytes)?;
    config.macro_names = take(&mut bytes)?;
    for layer in &mut config.actions[..layer_count as usize] {
        for action in layer.iter_mut().take(MAX_KEYS) {
            *action = take(&mut bytes)?;
        }
    }
    config.layer_colors = take(&mut bytes)?;
    let layers_with: LayersWith = take(&mut bytes)?;
    config.letter_rows = take(&mut bytes)?;
    config.revision = take(&mut bytes)?;
    config.base = take(&mut bytes)?;
    config.more_wiring = take(&mut bytes)?;
    let doubles: Doubles = take(&mut bytes)?;
    let scan: ScanConfig = take(&mut bytes)?;
    let lighting: LightingConfig = take(&mut bytes)?;
    let light_power: Option<Pin> = take(&mut bytes)?;
    let indicators: Indicators = take(&mut bytes)?;
    let indicator_levels: Vec<u8, MAX_INDICATORS> = take(&mut bytes)?;
    let power: PowerConfig = take(&mut bytes)?;
    let pointers: Vec<Pointer, MAX_POINTERS> = if jmk2 {
        let old: Vec<jmk2::OldPointer, MAX_POINTERS> = take(&mut bytes)?;
        old.into_iter().map(Pointer::from).collect()
    } else {
        take(&mut bytes)?
    };
    // Saves from before displays end here.
    let display: Option<DisplayConfig> = if bytes.is_empty() { None } else { take(&mut bytes)? };
    // And those from before the display's look (protocol 32) here.
    let display_look: DisplayLook = if bytes.is_empty() { DisplayLook::DEFAULT } else { take(&mut bytes)? };
    let display_picture: DisplayPicture = if bytes.is_empty() { DisplayPicture::NONE } else { take(&mut bytes)? };
    // And those from before tap dances (protocol 33) here.
    let tap_dances = if bytes.is_empty() { [TapDance::EMPTY; MAX_TAP_DANCES] } else { take(&mut bytes)? };
    // And those from before the list of encoders (protocol 34) here.
    let encoders = if bytes.is_empty() { Vec::new() } else { take(&mut bytes)? };
    // And those from before the lights of each layer (protocol 36) here.
    let layer_lights: LayerLights = if bytes.is_empty() { LayerLights::default() } else { take(&mut bytes)? };
    let lights_off = if bytes.is_empty() { false } else { take(&mut bytes)? };
    let fits = combo_options.len() <= combos.len()
        && parts_fit(&key_parts, config.layout.len())
        && scan_fits(&scan)
        && power_fits(&power)
        && pointers_fit(&pointers)
        && display.as_ref().is_none_or(DisplayConfig::fits)
        && display_look.fits()
        && display_picture.fits();
    if !fits || !bytes.is_empty() {
        return None;
    }
    config.hardware = hardware;
    config.layer_count = layer_count;
    config.profiles = profiles;
    config.combos = combos;
    config.combo_options = combo_options;
    config.key_parts = key_parts;
    config.layers_with = layers_with;
    config.doubles = doubles;
    config.scan = scan;
    config.lighting = lighting;
    config.light_power = light_power;
    config.indicators = indicators;
    config.indicator_levels = indicator_levels;
    config.power = power;
    config.pointers = pointers;
    config.display = display;
    config.display_look = display_look;
    config.display_picture = display_picture;
    config.tap_dances = tap_dances;
    config.encoders = encoders;
    config.layer_lights = layer_lights;
    config.lights_off = lights_off;
    Some(())
}

pub(super) fn take<T: DeserializeOwned>(bytes: &mut &[u8]) -> Option<T> {
    let (value, rest) = postcard::take_from_bytes(bytes).ok()?;
    *bytes = rest;
    Some(value)
}

/// Whether the firmware would accept these scan settings over USB.
pub(super) fn scan_fits(scan: &ScanConfig) -> bool {
    let ascending = scan.inverted.windows(2).all(|pair| pair[0] < pair[1]);
    let fits = scan.inverted.last().is_none_or(|pos| (*pos as usize) < MAX_KEYS);
    ascending && fits && scan.settle_us <= ScanConfig::MAX_SETTLE_US
}

/// Whether the firmware would accept these pointing devices' settings over USB:
/// each chip on a bus it talks over, and settings in range, none twice.
pub(crate) fn pointers_fit(pointers: &[Pointer]) -> bool {
    pointers.iter().all(|pointer| {
        pointer.wiring.fits()
            && (50..=16_000).contains(&pointer.cpi)
            && pointer.scroll_counts > 0
            && pointer.settings_fit()
    })
}

/// Whether the firmware would accept this wait before sleeping over USB.
pub(super) fn power_fits(power: &PowerConfig) -> bool {
    power.sleep_after_min <= PowerConfig::MAX_SLEEP_AFTER_MIN
}

/// The `N` bytes of `from` that start at `at`. The places are fixed, so the
/// slice is always long enough.
fn bytes<const N: usize>(from: &[u8], at: usize) -> [u8; N] {
    core::array::from_fn(|i| from[at + i])
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = !0u32;
    for byte in bytes {
        crc ^= *byte as u32;
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xEDB8_8320 & (!(crc & 1)).wrapping_add(1));
        }
    }
    !crc
}

#[cfg(test)]
mod tests {
    extern crate std;
    use std::boxed::Box;
    use std::vec;

    use embedded_storage::nor_flash::{
        ErrorType,
        NorFlashError,
        NorFlashErrorKind,
        ReadNorFlash,
    };
    use jmk_core::Action;
    use jmk_proto::{
        Bus,
        Chip,
        I2cPins,
        PointerSetting,
        PointerWiring,
        SpiPins,
    };

    use super::*;

    fn sample() -> Box<Config> {
        let mut config = Box::new(Config::new());
        config.meta.name.push_str("sample").unwrap();
        config.combos.push(Combo { keys: [1, 2].into_iter().collect(), action: Action::NONE, timeout_ms: 40 }).unwrap();
        config.combo_options.push(ComboOptions { layers: 5, sequence: true }).unwrap();
        config.scan = ScanConfig { inverted: [4, 9, 14].into_iter().collect(), settle_us: 150, drive_idle_high: true };
        config.doubles.push(7).unwrap();
        config.light_power = Some(21);
        config.indicator_levels = [40, 255].into_iter().collect();
        config.power = PowerConfig { battery: jmk_proto::Battery::Vddh, sleep_after_min: 15 };
        let ball =
            Pointer::new(PointerWiring::new(Chip::Pmw33xx, Bus::Spi(SpiPins { sck: 26, mosi: 27, miso: 24, cs: 25 })));
        let pad = Pointer {
            scroll: true,
            ..Pointer::new(PointerWiring::new(Chip::Cirque, Bus::I2c(I2cPins { sda: 14, scl: 15 })))
        };
        config.pointers = [ball, pad].into_iter().collect();
        config.display = Some(DisplayConfig { height: 64, ..DisplayConfig::new(14, 15) });
        config
    }

    /// A trackball with its ready pin and settings: only the current format
    /// can hold those.
    fn ball_with_ready() -> Pointer {
        let bus = Bus::Spi(SpiPins { sck: 2, mosi: 3, miso: 4, cs: 5 });
        let settings = [PointerSetting::GlideFriction(0), PointerSetting::TapMs(150)].into_iter().collect();
        Pointer { settings, ..Pointer::new(PointerWiring { ready: Some(6), ..PointerWiring::new(Chip::Pmw33xx, bus) }) }
    }

    /// The payload of a JMK2 save, as firmware for protocol 27 to 30 wrote
    /// it: the pointers last, in the shape before.
    fn encode_jmk2(config: &mut Config, buf: &mut [u8]) -> usize {
        // JMK2 knew nothing of displays.
        config.display = None;
        let pointers = core::mem::take(&mut config.pointers);
        // Without pointers the list is one byte, its length 0.
        let len = encode(config, buf).unwrap() - 1;
        config.pointers = pointers;
        let old: Vec<jmk2::OldPointer, MAX_POINTERS> = config.pointers.iter().filter_map(jmk2::old).collect();
        len + postcard::to_slice(&old, &mut buf[len..]).unwrap().len()
    }

    /// The parts of two configurations a save keeps.
    fn same(a: &Config, b: &Config) {
        assert_eq!(
            (&a.hardware, a.layer_count, &a.combos, &a.combo_options, &a.meta),
            (&b.hardware, b.layer_count, &b.combos, &b.combo_options, &b.meta)
        );
        assert_eq!(
            (&a.scan, &a.doubles, a.light_power, &a.indicator_levels, &a.power),
            (&b.scan, &b.doubles, b.light_power, &b.indicator_levels, &b.power)
        );
        assert_eq!(a.pointers, b.pointers);
        assert_eq!(a.display, b.display);
    }

    #[test]
    fn a_jmk3_save_reads_back_whole() {
        let mut buf = vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        config.pointers.push(ball_with_ready()).unwrap();
        let len = encode(&config, &mut buf).unwrap();
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded, false).is_some());
        same(&loaded, &config);
        // Cut short, or with something the firmware would refuse, it is no save.
        assert!(decode(&buf[..len - 1], &mut Box::new(Config::new()), false).is_none());
    }

    #[test]
    fn a_jmk2_save_reads_with_its_pointers_in_the_new_shape() {
        let mut buf = vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        let len = encode_jmk2(&mut config, &mut buf);
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded, true).is_some());
        same(&loaded, &config);
        // Read as the current format it is no save: the pointers do not fit.
        assert!(decode(&buf[..len], &mut Box::new(Config::new()), false).is_none());
    }

    #[test]
    fn a_save_with_a_chip_on_a_bus_it_does_not_talk_over_is_no_save() {
        let mut buf = vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        let ball_on_i2c = Pointer::new(PointerWiring::new(Chip::Pmw33xx, Bus::I2c(I2cPins { sda: 14, scl: 15 })));
        config.pointers = [ball_on_i2c].into_iter().collect();
        let len = encode(&config, &mut buf).unwrap();
        assert!(decode(&buf[..len], &mut Box::new(Config::new()), false).is_none());
    }

    /// Flash in memory, erased to 0xFF.
    struct Memory(std::vec::Vec<u8>);

    #[derive(Debug)]
    struct Never;
    impl NorFlashError for Never {
        fn kind(&self) -> NorFlashErrorKind {
            NorFlashErrorKind::Other
        }
    }
    impl ErrorType for Memory {
        type Error = Never;
    }
    impl ReadNorFlash for Memory {
        const READ_SIZE: usize = 1;
        fn read(&mut self, offset: u32, bytes: &mut [u8]) -> Result<(), Never> {
            bytes.copy_from_slice(&self.0[offset as usize..offset as usize + bytes.len()]);
            Ok(())
        }
        fn capacity(&self) -> usize {
            self.0.len()
        }
    }
    impl NorFlash for Memory {
        const WRITE_SIZE: usize = 4;
        const ERASE_SIZE: usize = 4096;
        fn erase(&mut self, from: u32, to: u32) -> Result<(), Never> {
            self.0[from as usize..to as usize].fill(0xFF);
            Ok(())
        }
        fn write(&mut self, offset: u32, bytes: &[u8]) -> Result<(), Never> {
            let place = &mut self.0[offset as usize..offset as usize + bytes.len()];
            assert!(place.iter().all(|byte| *byte == 0xFF), "written without being erased first");
            place.copy_from_slice(bytes);
            Ok(())
        }
    }

    fn storage() -> Storage<Memory> {
        let buf = Box::leak(Box::new([0u8; SLOT_SIZE as usize]));
        Storage::new(Memory(vec![0xFF; STORAGE_SIZE as usize]), 0, buf)
    }

    /// Put a JMK1 save into slot 0, as older firmware wrote it.
    fn write_jmk1(storage: &mut Storage<Memory>, config: &Config) {
        let mut payload = vec![0u8; SLOT_SIZE as usize];
        let len = jmk1::encode(config, &mut payload).unwrap();
        write_slot(storage, MAGIC_JMK1, &payload[..len]);
    }

    /// Put a save with `magic` into slot 0.
    fn write_slot(storage: &mut Storage<Memory>, magic: u32, payload: &[u8]) {
        let len = payload.len();
        let mut slot = std::vec::Vec::new();
        slot.extend_from_slice(&magic.to_le_bytes());
        slot.extend_from_slice(&1u32.to_le_bytes());
        slot.extend_from_slice(&(len as u32).to_le_bytes());
        slot.extend_from_slice(&crc32(&payload[..len]).to_le_bytes());
        slot.extend_from_slice(&payload[..len]);
        storage.flash.0[..slot.len()].copy_from_slice(&slot);
    }

    #[test]
    fn a_save_without_a_display_ends_where_older_firmware_expects() {
        let mut buf = vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        let with = encode(&config, &mut buf).unwrap();
        config.display = None;
        let without = encode(&config, &mut buf).unwrap();
        // Nothing is added for no display, so firmware from before
        // displays still reads the save.
        assert!(without < with);
        let mut loaded = sample();
        assert!(decode(&buf[..without], &mut loaded, false).is_some());
        assert_eq!(loaded.display, None);
    }

    #[test]
    fn the_displays_look_is_kept_and_only_saved_when_changed() {
        let mut buf = vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        // At the usual look the save is as firmware for protocol 32 wrote it.
        let usual = encode(&config, &mut buf).unwrap();
        let look = DisplayLook {
            brightness: 20,
            text_size: 3,
            dim_after_s: 30,
            off_after_s: 120,
            portrait: true,
            picture_after_s: Some(60),
        };
        config.display_look = look;
        let len = encode(&config, &mut buf).unwrap();
        assert!(len > usual);
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded, false).is_some());
        assert_eq!((loaded.display_look, &loaded.display), (look, &config.display));

        // Without a display the look still has its place after it.
        config.display = None;
        let len = encode(&config, &mut buf).unwrap();
        let mut loaded = sample();
        assert!(decode(&buf[..len], &mut loaded, false).is_some());
        assert_eq!((loaded.display_look, &loaded.display), (look, &None));

        // A picture follows the look; one still being sent is left out.
        let picture = DisplayPicture { width: 16, height: 2, bits: [0xFF, 0x01, 0x80, 0x00].into_iter().collect() };
        config.display_picture = picture.clone();
        let len = encode(&config, &mut buf).unwrap();
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded, false).is_some());
        assert_eq!((&loaded.display_picture, loaded.display_look), (&picture, look));
        config.display_picture.bits.pop();
        let len = encode(&config, &mut buf).unwrap();
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded, false).is_some());
        assert_eq!(loaded.display_picture, DisplayPicture::NONE);
        config.display_picture = DisplayPicture::NONE;

        // A look the firmware would refuse is no save it wrote.
        config.display_look.text_size = 4;
        let len = encode(&config, &mut buf).unwrap();
        assert!(decode(&buf[..len], &mut Box::new(Config::new()), false).is_none());
    }

    #[test]
    fn tap_dances_are_kept_and_only_saved_when_there_are_any() {
        use jmk_core::Basic;
        let mut buf = vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        config.display = None;
        let none = encode(&config, &mut buf).unwrap();
        let dance = TapDance {
            taps: [Basic::Key(0x29), Basic::Key(0x39), Basic::None, Basic::None],
            holds: [Basic::Mods(1), Basic::None, Basic::None, Basic::None],
            tapping_term_ms: 180,
        };
        config.tap_dances[3] = dance;
        let len = encode(&config, &mut buf).unwrap();
        assert!(len > none);
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded, false).is_some());
        assert_eq!(loaded.tap_dances[3], dance);
        assert_eq!(
            (loaded.display.as_ref(), loaded.display_look, &loaded.display_picture),
            (None, DisplayLook::DEFAULT, &DisplayPicture::NONE)
        );
        // A save from before tap dances has none.
        config.tap_dances = [TapDance::EMPTY; MAX_TAP_DANCES];
        assert_eq!(encode(&config, &mut buf).unwrap(), none);
        assert!(decode(&buf[..none], &mut loaded, false).is_some());
        assert_eq!(loaded.tap_dances, [TapDance::EMPTY; MAX_TAP_DANCES]);
    }

    #[test]
    fn encoders_are_kept_and_only_saved_when_there_are_any() {
        use jmk_proto::{
            Contact,
            Encoder,
        };
        let mut buf = vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        let none = encode(&config, &mut buf).unwrap();
        let encoder = Encoder {
            a: Contact::Link { driven: 5, sensed: 0 },
            b: Contact::Link { driven: 4, sensed: 0 },
            steps_per_detent: 4,
        };
        config.encoders.push(encoder).unwrap();
        let len = encode(&config, &mut buf).unwrap();
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded, false).is_some());
        assert_eq!(loaded.encoders, [encoder]);
        assert_eq!(loaded.tap_dances, [TapDance::EMPTY; MAX_TAP_DANCES]);
        // A save from before them has none.
        config.encoders.clear();
        assert_eq!(encode(&config, &mut buf).unwrap(), none);
        assert!(decode(&buf[..none], &mut loaded, false).is_some());
        assert!(loaded.encoders.is_empty());
    }

    #[test]
    fn lights_of_a_layer_are_kept_and_only_saved_when_there_are_any() {
        let mut buf = vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        let without = encode(&config, &mut buf).unwrap();
        config.layer_lights[2] = jmk_proto::LayerLight::Tint;
        let len = encode(&config, &mut buf).unwrap();
        assert!(len > without);
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded, false).is_some());
        assert_eq!(loaded.layer_lights, config.layer_lights);
        config.lights_off = true;
        let len = encode(&config, &mut buf).unwrap();
        assert!(decode(&buf[..len], &mut loaded, false).is_some() && loaded.lights_off);
    }

    #[test]
    fn encoders_from_a_save_before_their_list_move_into_it() {
        use jmk_proto::{
            Contact,
            Encoder,
            EncoderConfig,
        };
        let mut config = sample();
        config.hardware.encoders =
            [EncoderConfig { a: 10, b: 11, steps_per_detent: 4 }, EncoderConfig { a: 13, b: 12, steps_per_detent: 2 }]
                .into_iter()
                .collect();
        let mut storage = storage();
        storage.save(&config).unwrap();
        let mut loaded = Box::new(Config::new());
        assert!(storage.load(&mut loaded));
        assert!(loaded.hardware.encoders.is_empty());
        assert_eq!(
            loaded.encoders,
            [
                Encoder { a: Contact::Ground(10), b: Contact::Ground(11), steps_per_detent: 4 },
                Encoder { a: Contact::Ground(13), b: Contact::Ground(12), steps_per_detent: 2 },
            ]
        );
    }

    #[test]
    fn a_save_erases_only_the_flash_it_writes() {
        let mut storage = storage();
        // Left over from something else.
        storage.flash.0.fill(0);
        let small = sample();
        storage.save(&small).unwrap();
        let (first, rest) = storage.flash.0[..SLOT_SIZE as usize].split_at(Memory::ERASE_SIZE);
        assert!(first.contains(&0xFF));
        assert!(rest.iter().all(|byte| *byte == 0));

        // A larger one, in either slot, reads back whole, and so does a small one after it.
        let mut large = sample();
        let hold_tap = Action::HoldTap {
            hold: jmk_core::Basic::ModKey { mods: 0xFF, key: 0xFF },
            tap: jmk_core::Basic::ModKey { mods: 0xFF, key: 0xFF },
            profile: 3,
        };
        large.actions.iter_mut().flatten().for_each(|action| *action = hold_tap);
        large.layer_count = jmk_proto::MAX_LAYERS as u8;
        assert!(encode(&large, &mut vec![0u8; SLOT_SIZE as usize]).unwrap() > Memory::ERASE_SIZE);
        for config in [&large, &large, &small, &small] {
            storage.save(config).unwrap();
            let mut loaded = Box::new(Config::new());
            assert!(storage.load(&mut loaded));
            same(&loaded, config);
            let layers = config.layer_count as usize;
            assert!(loaded.actions[..layers] == config.actions[..layers]);
        }
    }

    #[test]
    fn loading_with_nothing_saved_gives_the_defaults() {
        let mut storage = storage();
        let mut config = sample();
        assert!(!storage.load(&mut config));
        let defaults = Box::new(Config::new());
        same(&config, &defaults);
        assert_eq!(config.shared_digest(), defaults.shared_digest());
    }

    #[test]
    fn the_fullest_configuration_with_a_picture_fits_a_slot() {
        use jmk_core::{
            Basic,
            MacroStep,
        };
        use jmk_proto::{
            KeyGeometry,
            MAX_LAYERS,
            MAX_MACRO_STEPS,
            MAX_PICTURE,
        };
        let mut config = sample();
        config.layer_count = MAX_LAYERS as u8;
        let big = Action::HoldTap {
            hold: Basic::ModKey { mods: 0xFF, key: 0xFF },
            tap: Basic::ModKey { mods: 0xFF, key: 0xFF },
            profile: 3,
        };
        config.actions.iter_mut().flatten().for_each(|action| *action = big);
        config.macro_steps = (0..MAX_MACRO_STEPS).map(|_| MacroStep::DelayMs(u16::MAX)).collect();
        config.layout = (0..MAX_KEYS)
            .map(|_| KeyGeometry { x: i16::MAX, y: i16::MAX, w: u16::MAX, h: u16::MAX, r: i16::MAX })
            .collect();
        config.display_look = DisplayLook { picture_after_s: Some(0), ..DisplayLook::DEFAULT };
        config.display_picture =
            DisplayPicture { width: 128, height: 64, bits: [0xFF; MAX_PICTURE].into_iter().collect() };
        let biggest = Basic::Consumer(u16::MAX);
        config.tap_dances =
            [TapDance { taps: [biggest; 4], holds: [biggest; 4], tapping_term_ms: u16::MAX }; MAX_TAP_DANCES];
        let crossing = jmk_proto::Contact::Link { driven: u8::MAX, sensed: u8::MAX };
        let encoder = jmk_proto::Encoder { a: crossing, b: crossing, steps_per_detent: u8::MAX };
        config.encoders = [encoder; jmk_proto::MAX_ENCODERS].into_iter().collect();
        let zone = jmk_proto::LightZone { effect: jmk_proto::Effect::Ripple, hue: 255, sat: 255, val: 255, speed: 255 };
        config.layer_lights = [jmk_proto::LayerLight::Own { keys: zone, underglow: zone }; MAX_LAYERS];
        config.lights_off = true;
        let mut buf = vec![0u8; SLOT_SIZE as usize];
        let len = encode(&config, &mut buf).expect("fits");
        assert!(len < SLOT_SIZE as usize - 1024, "{len} bytes leave too little room");
    }

    #[test]
    fn a_jmk2_save_loads_and_the_next_save_is_jmk3() {
        let mut storage = storage();
        let mut config = sample();
        let mut payload = vec![0u8; SLOT_SIZE as usize];
        let len = encode_jmk2(&mut config, &mut payload);
        write_slot(&mut storage, MAGIC_JMK2, &payload[..len]);
        let mut loaded = Box::new(Config::new());
        assert!(storage.load(&mut loaded));
        same(&loaded, &config);

        storage.save(&loaded).unwrap();
        assert_eq!(&storage.flash.0[SLOT_SIZE as usize..SLOT_SIZE as usize + 4], &MAGIC.to_le_bytes());
        let mut again = Box::new(Config::new());
        assert!(storage.load(&mut again));
        same(&again, &config);
    }

    #[test]
    fn a_jmk1_save_loads_and_the_next_save_is_jmk3() {
        let mut storage = storage();
        // JMK1 knew nothing of displays.
        let config = Box::new(Config { display: None, ..*sample() });
        write_jmk1(&mut storage, &config);
        let mut loaded = Box::new(Config::new());
        assert!(storage.load(&mut loaded));
        same(&loaded, &config);

        storage.save(&loaded).unwrap();
        // The new save went into the other slot, in the new format, and wins.
        assert_eq!(&storage.flash.0[SLOT_SIZE as usize..SLOT_SIZE as usize + 4], &MAGIC.to_le_bytes());
        let mut again = Box::new(Config::new());
        assert!(storage.load(&mut again));
        same(&again, &config);
    }

    #[test]
    fn an_empty_flash_has_no_save() {
        assert!(!storage().load(&mut Box::new(Config::new())));
    }
}
