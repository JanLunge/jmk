use std::path::PathBuf;
use std::{
    env,
    fs,
};

/// The linker script `memory.x`, written from `memory.in.x`. That places the image right after the MBR, over
/// any SoftDevice; with one of these features it goes behind an S140 that
/// stays in flash, for bootloaders that start the firmware there and do not
/// let a UF2 file overwrite it (the Glove80's, for one). Sizes: the end of
/// each SoftDevice's flash, from its release notes.
const BEHIND_SOFTDEVICE: [(&str, u32); 2] =
    [("CARGO_FEATURE_BEHIND_S140_6", 0x26000), ("CARGO_FEATURE_BEHIND_S140_7", 0x27000)];

fn main() {
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let mut memory = fs::read_to_string("memory.in.x").unwrap();
    let chosen: Vec<u32> =
        BEHIND_SOFTDEVICE.iter().filter(|(feature, _)| env::var_os(feature).is_some()).map(|(_, at)| *at).collect();
    match chosen.as_slice() {
        [] => {}
        [start] => {
            let line = "    FLASH : ORIGIN = 0x00001000, LENGTH = 0x000EA000 - 0x00001000";
            assert!(memory.contains(line), "memory.in.x: FLASH line changed, update build.rs");
            memory = memory
                .replace(line, &format!("    FLASH : ORIGIN = {start:#010X}, LENGTH = 0x000EA000 - {start:#010X}"));
        }
        _ => panic!("choose at most one of the behind-s140-* features"),
    }
    fs::write(out.join("memory.x"), memory).unwrap();
    println!("cargo:rustc-link-search={}", out.display());
    println!("cargo:rerun-if-changed=memory.in.x");
}
