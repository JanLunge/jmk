//! Saves the configuration to flash.
//!
//! Two slots are written alternately, so a power cut during a save leaves the
//! previous configuration intact. Each slot holds a header (magic, sequence
//! number, length, CRC-32) followed by the postcard-encoded configuration.

use embedded_storage::nor_flash::NorFlash;
use heapless::Vec;
use jmk_core::{
    Combo,
    ComboOptions,
};
use jmk_proto::{
    Doubles,
    HardwareConfig,
    Indicators,
    KeyParts,
    LayersWith,
    LightingConfig,
    Pin,
    PointingConfig,
    PowerConfig,
    ScanConfig,
    MAX_COMBOS,
    MAX_INDICATORS,
    MAX_KEYS,
};
use serde::de::DeserializeOwned;
use serde::Serialize;

use crate::config::{
    parts_fit,
    Config,
};

const SLOT_SIZE: u32 = 16 * 1024;
/// Flash the storage region needs. Must start on an erase boundary.
pub const STORAGE_SIZE: u32 = 2 * SLOT_SIZE;
const HEADER: usize = 16;
const MAGIC: u32 = 0x314B_4D4A; // "JMK1"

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
        let Some((slot, _)) = newest else { return false };
        // The buffer holds whichever slot was checked last, so read again.
        if self.read_slot(slot).is_none() {
            return false;
        }
        let len = u32::from_le_bytes(bytes(&self.buf[..], 8)) as usize;
        let loaded = decode(&self.buf[HEADER..HEADER + len], config).is_some();
        if !loaded {
            // A save from an incompatible version may have been half applied.
            config.reset();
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
        self.flash.erase(start, start + SLOT_SIZE).map_err(|_| StorageError)?;
        let total = (HEADER + len).next_multiple_of(F::WRITE_SIZE.max(4));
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
        if magic != MAGIC || len > self.buf.len() - HEADER {
            return None;
        }
        self.flash.read(start + HEADER as u32, &mut self.buf[HEADER..HEADER + len]).ok()?;
        (crc32(&self.buf[HEADER..HEADER + len]) == crc).then_some(seq)
    }
}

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
    put(buf, &mut used, &config.meta)?;
    put(buf, &mut used, &config.layout)?;
    put(buf, &mut used, &config.macro_ends)?;
    put(buf, &mut used, &config.macro_steps)?;
    for layer in &config.actions[..config.layer_count as usize] {
        for action in layer {
            put(buf, &mut used, action)?;
        }
    }
    // Added later, so it comes last: older saves simply end before it.
    put(buf, &mut used, &config.lighting)?;
    put(buf, &mut used, &config.layer_colors)?;
    put(buf, &mut used, &config.revision)?;
    put(buf, &mut used, &config.base)?;
    put(buf, &mut used, &config.macro_names)?;
    put(buf, &mut used, &config.letter_rows)?;
    put(buf, &mut used, &config.more_wiring)?;
    put(buf, &mut used, &config.combo_options)?;
    put(buf, &mut used, &config.doubles)?;
    put(buf, &mut used, &config.indicators)?;
    put(buf, &mut used, &config.layers_with)?;
    put(buf, &mut used, &config.scan)?;
    put(buf, &mut used, &config.pointing)?;
    put(buf, &mut used, &config.key_parts)?;
    put(buf, &mut used, &config.power)?;
    put(buf, &mut used, &config.light_power)?;
    put(buf, &mut used, &config.indicator_levels)?;
    Some(used)
}

fn decode(mut bytes: &[u8], config: &mut Config) -> Option<()> {
    let hardware: HardwareConfig = take(&mut bytes)?;
    let layer_count: u8 = take(&mut bytes)?;
    if layer_count == 0 || layer_count as usize > config.actions.len() {
        return None;
    }
    let profiles = take(&mut bytes)?;
    let combos = take(&mut bytes)?;
    config.meta = take(&mut bytes)?;
    config.layout = take(&mut bytes)?;
    config.macro_ends = take(&mut bytes)?;
    config.macro_steps = take(&mut bytes)?;
    for layer in &mut config.actions[..layer_count as usize] {
        for action in layer.iter_mut().take(MAX_KEYS) {
            *action = take(&mut bytes)?;
        }
    }
    config.lighting = if bytes.is_empty() { LightingConfig::NONE } else { take(&mut bytes)? };
    config.layer_colors = if bytes.is_empty() { Default::default() } else { take(&mut bytes)? };
    config.revision = if bytes.is_empty() { 0 } else { take(&mut bytes)? };
    config.base = if bytes.is_empty() { None } else { take(&mut bytes)? };
    if bytes.is_empty() {
        config.macro_names.iter_mut().for_each(|name| name.clear());
    } else {
        config.macro_names = take(&mut bytes)?;
    }
    config.letter_rows = if bytes.is_empty() { Default::default() } else { take(&mut bytes)? };
    config.more_wiring = if bytes.is_empty() { Default::default() } else { take(&mut bytes)? };
    let combos: Vec<Combo, MAX_COMBOS> = combos;
    let newest = newest(bytes, combos.len(), config.layout.len())
        .or_else(|| from_bluetooth_branch(bytes, combos.len()))
        .or_else(|| from_0_5_2(bytes, combos.len()))
        .or_else(|| from_0_5_0(bytes))?;
    config.combo_options = newest.combo_options;
    config.doubles = newest.doubles;
    config.indicators = newest.indicators;
    config.layers_with = newest.layers_with;
    config.scan = newest.scan;
    config.pointing = newest.pointing;
    config.key_parts = newest.key_parts;
    config.power = newest.power;
    config.light_power = newest.light_power;
    config.indicator_levels = newest.indicator_levels;
    config.hardware = hardware;
    config.layer_count = layer_count;
    config.profiles = profiles;
    config.combos = combos;
    Some(())
}

/// The settings saved after the extra wiring, in the order they are saved.
/// Whatever a save does not have keeps its default.
#[derive(Default)]
struct Newest {
    combo_options: Vec<ComboOptions, MAX_COMBOS>,
    doubles: Doubles,
    indicators: Indicators,
    layers_with: LayersWith,
    scan: ScanConfig,
    pointing: PointingConfig,
    key_parts: KeyParts,
    power: PowerConfig,
    light_power: Option<Pin>,
    indicator_levels: Vec<u8, MAX_INDICATORS>,
}

fn take<T: DeserializeOwned>(bytes: &mut &[u8]) -> Option<T> {
    let (value, rest) = postcard::take_from_bytes(bytes).ok()?;
    *bytes = rest;
    Some(value)
}

/// Whether the firmware would accept these scan settings over USB.
fn scan_fits(scan: &ScanConfig) -> bool {
    let ascending = scan.inverted.windows(2).all(|pair| pair[0] < pair[1]);
    let fits = scan.inverted.last().is_none_or(|pos| (*pos as usize) < MAX_KEYS);
    ascending && fits && scan.settle_us <= ScanConfig::MAX_SETTLE_US
}

/// Whether the firmware would accept these trackball settings over USB.
pub(crate) fn pointing_fits(pointing: &PointingConfig) -> bool {
    (50..=16_000).contains(&pointing.cpi) && pointing.scroll_counts > 0
}

/// Whether the firmware would accept this wait before sleeping over USB.
fn power_fits(power: &PowerConfig) -> bool {
    power.sleep_after_min <= PowerConfig::MAX_SLEEP_AFTER_MIN
}

/// What a save holds after the extra wiring: the combo options and doubles,
/// which firmware 0.4.0 wrote together, then the indicator lights, the
/// layers that are on with others, the scan settings, the trackball, the
/// second rectangles of keys, the power settings, the light chain's power
/// pin and the indicators' brightness. A save may end before any of these.
fn newest(mut bytes: &[u8], combos: usize, keys: usize) -> Option<Newest> {
    let mut found = Newest::default();
    if !bytes.is_empty() {
        found.combo_options = take(&mut bytes)?;
        found.doubles = take(&mut bytes)?;
    }
    if !bytes.is_empty() {
        found.indicators = take(&mut bytes)?;
    }
    if !bytes.is_empty() {
        found.layers_with = take(&mut bytes)?;
    }
    if !bytes.is_empty() {
        found.scan = take(&mut bytes)?;
    }
    if !bytes.is_empty() {
        found.pointing = take(&mut bytes)?;
    }
    if !bytes.is_empty() {
        found.key_parts = take(&mut bytes)?;
    }
    if !bytes.is_empty() {
        found.power = take(&mut bytes)?;
    }
    if !bytes.is_empty() {
        found.light_power = take(&mut bytes)?;
    }
    if !bytes.is_empty() {
        found.indicator_levels = take(&mut bytes)?;
    }
    (found.combo_options.len() <= combos
        && scan_fits(&found.scan)
        && pointing_fits(&found.pointing)
        && parts_fit(&found.key_parts, keys)
        && power_fits(&found.power))
    .then_some(found)
}

/// Firmware 0.5.3 and 0.5.4 of the Bluetooth work, before it met the
/// trackball's, wrote the power settings right after the scan settings,
/// where the trackball is now (a Glove80 ran it). Such a save does not
/// read as the newest form: the power settings are too short for a
/// trackball.
fn from_bluetooth_branch(mut bytes: &[u8], combos: usize) -> Option<Newest> {
    // Fields are read in the order they are written here.
    let found = Newest {
        combo_options: take(&mut bytes)?,
        doubles: take(&mut bytes)?,
        indicators: take(&mut bytes)?,
        layers_with: take(&mut bytes)?,
        scan: take(&mut bytes)?,
        power: take(&mut bytes)?,
        ..Newest::default()
    };
    (bytes.is_empty() && found.combo_options.len() <= combos && scan_fits(&found.scan) && power_fits(&found.power))
        .then_some(found)
}

/// Firmware 0.5.1 and 0.5.2, which only went onto boards used for
/// development, wrote the scan settings right after the doubles, where the
/// indicator lights are now. Such a save does not read as the newest form,
/// except with exactly one inverted key, no wait and no lines held high:
/// that one loses the inverted key, which has to be set again.
fn from_0_5_2(mut bytes: &[u8], combos: usize) -> Option<Newest> {
    // Fields are read in the order they are written here.
    let found = Newest {
        combo_options: take(&mut bytes)?,
        doubles: take(&mut bytes)?,
        scan: take(&mut bytes)?,
        ..Newest::default()
    };
    (bytes.is_empty() && found.combo_options.len() <= combos && scan_fits(&found.scan)).then_some(found)
}

/// Firmware 0.5.0, also only on boards used for development, wrote the scan
/// settings where the combo options are and nothing after them. Such a save
/// does not read as a newer form, except with exactly one inverted key on a
/// board that has a combo: that one loses the inverted key too.
fn from_0_5_0(mut bytes: &[u8]) -> Option<Newest> {
    let scan: ScanConfig = take(&mut bytes)?;
    (bytes.is_empty() && scan_fits(&scan)).then(|| Newest {
        scan,
        pointing: PointingConfig::NONE,
        power: PowerConfig::DEFAULT,
        ..Newest::default()
    })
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

    use jmk_core::Action;

    use super::*;

    fn sample() -> Box<Config> {
        let mut config = Box::new(Config::new());
        config.meta.name.push_str("sample").unwrap();
        config.combos.push(Combo { keys: [1, 2].into_iter().collect(), action: Action::NONE, timeout_ms: 40 }).unwrap();
        config.scan = ScanConfig { inverted: [4, 9, 14].into_iter().collect(), settle_us: 150, drive_idle_high: true };
        config
    }

    /// The bytes firmware 0.5.0 saved: the scan settings right after the extra wiring.
    fn saved_by_0_5_0(config: &Config, buf: &mut [u8]) -> usize {
        let mut plain = sample();
        plain.scan = ScanConfig::default();
        // Without options, doubles, indicator lights, layers on with others
        // and scan settings the save ends in 0, 0; 0, 0, 0; eight 0 and 0, 0, 0,
        // and then the trackball, the key parts (an empty list, 0) and the
        // power settings and the light chain's power pin, which 0.5.0 did
        // not write.
        let pointing = postcard::to_slice(&plain.pointing, &mut [0u8; 32]).unwrap().len();
        let head =
            encode_old(&plain, buf).unwrap() - 16 - pointing - 1 - power_len(&plain.power) - light_power_len(&plain);
        head + postcard::to_slice(&config.scan, &mut buf[head..]).unwrap().len()
    }

    /// A save as firmware 0.11 wrote it: without the indicators'
    /// brightness, which comes last.
    fn encode_old(config: &Config, buf: &mut [u8]) -> Option<usize> {
        let levels = postcard::to_slice(&config.indicator_levels, &mut [0u8; 32]).unwrap().len();
        Some(encode(config, buf)? - levels)
    }

    #[test]
    fn indicator_levels_are_kept_and_a_save_from_0_11_has_none() {
        let mut buf = std::vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        config.light_power = Some(31);
        config.indicator_levels = [40, 255, 0].into_iter().collect();
        let len = encode(&config, &mut buf).unwrap();
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded).is_some());
        assert_eq!((&loaded.indicator_levels, loaded.light_power), (&config.indicator_levels, Some(31)));

        let len = encode_old(&config, &mut buf).unwrap();
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded).is_some());
        assert_eq!((loaded.indicator_levels.len(), loaded.light_power), (0, Some(31)));
    }

    fn power_len(power: &PowerConfig) -> usize {
        postcard::to_slice(power, &mut [0u8; 64]).unwrap().len()
    }

    fn light_power_len(config: &Config) -> usize {
        postcard::to_slice(&config.light_power, &mut [0u8; 8]).unwrap().len()
    }

    #[test]
    fn the_light_power_pin_is_kept_and_a_save_from_0_10_0_has_none() {
        let mut buf = std::vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        config.light_power = Some(31);
        let len = encode_old(&config, &mut buf).unwrap();
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded).is_some());
        assert_eq!(loaded.light_power, Some(31));

        // 0.10.0 ended with the power settings.
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len - light_power_len(&config)], &mut loaded).is_some());
        assert_eq!((loaded.light_power, &loaded.scan), (None, &config.scan));
    }

    #[test]
    fn a_save_from_0_5_0_keeps_everything() {
        let mut buf = std::vec![0u8; SLOT_SIZE as usize];
        for scan in [sample().scan.clone(), ScanConfig::default()] {
            let mut config = sample();
            config.scan = scan;
            let len = saved_by_0_5_0(&config, &mut buf);
            let mut loaded = Box::new(Config::new());
            assert!(decode(&buf[..len], &mut loaded).is_some());
            assert_eq!(loaded.scan, config.scan);
            assert_eq!(loaded.meta, config.meta);
            assert_eq!(loaded.combos, config.combos);
            assert!(loaded.combo_options.is_empty() && loaded.doubles.is_empty());
        }
    }

    #[test]
    fn the_newest_save_and_one_from_0_4_0_read_as_before() {
        let mut buf = std::vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        config.combo_options.push(ComboOptions { layers: 5, sequence: true }).unwrap();
        config.doubles.push(7).unwrap();
        config.power = PowerConfig {
            battery: jmk_proto::Battery::Divider { pin: 31, ratio_permille: 2961, enable_low: Some(14) },
            sleep_after_min: 30,
        };
        let len = encode_old(&config, &mut buf).unwrap();
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded).is_some());
        assert_eq!(
            (&loaded.combo_options, &loaded.doubles, &loaded.scan),
            (&config.combo_options, &config.doubles, &config.scan)
        );
        assert_eq!(loaded.power, config.power);

        // 0.9.0 stopped after the key parts, before the power settings.
        let len = len - light_power_len(&config) - power_len(&config.power);
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded).is_some());
        assert_eq!(loaded.scan, config.scan);
        assert_eq!(loaded.power, PowerConfig::DEFAULT);

        // 0.4.0 stopped after the doubles: before the indicator lights
        // (0, 0, 0), the layers on with others (eight 0) and the scan settings.
        let scan = postcard::to_slice(&config.scan, &mut [0u8; 64]).unwrap().len();
        let pointing = postcard::to_slice(&config.pointing, &mut [0u8; 32]).unwrap().len();
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len - 1 - pointing - scan - 11], &mut loaded).is_some());
        assert_eq!((&loaded.combo_options, &loaded.doubles), (&config.combo_options, &config.doubles));
        assert_eq!(loaded.scan, ScanConfig::default());
    }

    #[test]
    fn a_save_from_the_bluetooth_branch_keeps_its_power_settings() {
        let mut buf = std::vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        config.doubles.push(7).unwrap();
        config.power = PowerConfig { battery: jmk_proto::Battery::Vddh, sleep_after_min: 15 };
        let len = encode_old(&config, &mut buf).unwrap();
        // 0.5.4 of that branch: the scan settings, then the power settings,
        // and neither trackball nor key parts (an empty list, 0).
        let power = power_len(&config.power);
        let pointing = postcard::to_slice(&config.pointing, &mut [0u8; 32]).unwrap().len();
        let len = len - light_power_len(&config);
        let head = len - power - 1 - pointing;
        let mut old = buf[..head].to_vec();
        old.extend_from_slice(&buf[len - power..len]);
        let mut loaded = Box::new(Config::new());
        assert!(decode(&old, &mut loaded).is_some());
        assert_eq!((&loaded.power, &loaded.scan, &loaded.doubles), (&config.power, &config.scan, &config.doubles));
        assert_eq!((&loaded.meta, &loaded.combos), (&config.meta, &config.combos));
        assert_eq!(loaded.pointing, PointingConfig::NONE);
    }

    #[test]
    fn the_trackball_is_kept_and_a_save_from_before_it_has_none() {
        let mut buf = std::vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        config.pointing = PointingConfig {
            sensor: Some(jmk_proto::SensorWiring { sck: 26, mosi: 27, miso: 24, cs: 25 }),
            cpi: 1200,
            swap_xy: true,
            invert_x: false,
            invert_y: true,
            scroll: true,
            scroll_counts: 30,
        };
        let len = encode_old(&config, &mut buf).unwrap();
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded).is_some());
        assert_eq!(loaded.pointing, config.pointing);
        assert_eq!(loaded.scan, config.scan);

        // Firmware 0.6.0 ended with the scan settings, before the trackball
        // and the key parts (an empty list, 0).
        let pointing = postcard::to_slice(&config.pointing, &mut [0u8; 32]).unwrap().len();
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len - light_power_len(&config) - power_len(&config.power) - 1 - pointing], &mut loaded)
            .is_some());
        assert_eq!((&loaded.pointing, &loaded.scan), (&PointingConfig::NONE, &config.scan));
    }

    #[test]
    fn second_rectangles_are_kept_and_a_save_from_before_them_has_none() {
        let mut buf = std::vec![0u8; SLOT_SIZE as usize];
        let mut config = sample();
        let key = |x| jmk_proto::KeyGeometry { x, y: 0, w: 125, h: 200, r: 0 };
        config.layout = [key(0), key(125), key(250)].into_iter().collect();
        // An ISO Enter at index 1.
        config.key_parts.push(jmk_proto::KeyPart { key: 1, x: -25, y: 0, w: 150, h: 100 }).unwrap();
        config.pointing.cpi = 1600;
        let len = encode_old(&config, &mut buf).unwrap();
        let mut loaded = Box::new(Config::new());
        assert!(decode(&buf[..len], &mut loaded).is_some());
        assert_eq!((&loaded.layout, &loaded.key_parts, loaded.pointing.cpi), (&config.layout, &config.key_parts, 1600));

        // Firmware 0.7.0 ended with the trackball, before the key parts and the power settings.
        let parts = postcard::to_slice(&config.key_parts, &mut [0u8; 64]).unwrap().len();
        let mut loaded = Box::new(Config::new());
        assert!(
            decode(&buf[..len - light_power_len(&config) - power_len(&config.power) - parts], &mut loaded).is_some()
        );
        assert_eq!((&loaded.layout, loaded.pointing.cpi), (&config.layout, 1600));
        assert!(loaded.key_parts.is_empty());

        // A part for a key the layout does not have is not a save this firmware wrote.
        config.key_parts[0].key = 3;
        let len = encode_old(&config, &mut buf).unwrap();
        assert!(decode(&buf[..len], &mut Box::new(Config::new())).is_none());
    }
}
