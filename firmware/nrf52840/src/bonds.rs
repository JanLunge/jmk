//! Bluetooth bonds in flash: for each host profile, the keys that let a
//! paired host reconnect, and those of the other half of a split linked
//! over Bluetooth; and which profile is in use.
//!
//! Like the configuration, the table is written to two flash pages in turn,
//! so a power cut during a save leaves the previous table intact. A page
//! holds a header (magic, sequence number, CRC-32 of the rest, the profile
//! in use) followed by one fixed-size slot per profile and one for the
//! other half.
//!
//! Firmware before profiles wrote a shorter header and one host slot,
//! possibly followed by the other half's. Such a table is still read: its
//! host becomes profile 0, and the next write uses the current layout.

use embedded_storage::nor_flash::{
    NorFlash,
    ReadNorFlash,
};
use nrf_mpsl::FlashError;
use trouble_host::prelude::{
    AddrKind,
    BdAddr,
    SecurityLevel,
};
use trouble_host::{
    Address,
    BondInformation,
    Identity,
    IdentityResolvingKey,
    LongTermKey,
};

use crate::flash::{
    Flash,
    BONDS_OFFSET,
    BONDS_SIZE,
};

/// Hosts the keyboard stays bonded to, one per profile.
pub const PROFILES: usize = jmk_proto::BLUETOOTH_PROFILES as usize;

const PAGE_SIZE: u32 = BONDS_SIZE / 2;
const MAGIC: u32 = 0x324B_4D4A; // "JMK2"
/// Magic, sequence number, CRC, then the profile in use and three unused bytes.
const HEADER: usize = 16;
/// Where the CRC starts: it covers the profile in use and the slots.
const CHECKED: usize = 12;
const SLOT: usize = 44;
/// The host profiles, then the other half of a split.
const SLOTS: usize = PROFILES + 1;
const PARTNER: usize = PROFILES;
const TABLE: usize = HEADER + SLOTS * SLOT;

/// The layout before profiles: a 12-byte header, one host, the other half.
const OLD_MAGIC: u32 = 0x424B_4D4A; // "JMKB"
const OLD_HEADER: usize = 12;
const OLD_TABLE: usize = OLD_HEADER + 2 * SLOT;
/// A table written before the other half had a slot ends here.
const OLD_HOSTS_ONLY: usize = OLD_HEADER + SLOT;

const _: () = assert!(TABLE <= PAGE_SIZE as usize && TABLE.is_multiple_of(4) && OLD_TABLE <= TABLE);

pub struct Bonds<'a> {
    flash: &'a Flash,
    slots: [Option<BondInformation>; SLOTS],
    active: usize,
    /// Page and sequence number of the newest valid table.
    current: Option<(u32, u32)>,
}

impl<'a> Bonds<'a> {
    /// Read the newest valid table; without one, no profile is bonded and
    /// the first is in use.
    pub fn load(mut flash: &'a Flash) -> Self {
        let mut newest: Option<(u32, u32, [u8; TABLE])> = None;
        for page in 0..2 {
            let mut table = [0u8; TABLE];
            if flash.read(BONDS_OFFSET + page * PAGE_SIZE, &mut table).is_err() {
                continue;
            }
            let word = |i: usize| u32::from_le_bytes(bytes(&table, i));
            let (magic, seq, crc) = (word(0), word(4), word(8));
            let valid = match magic {
                MAGIC => crc == crc32(&table[CHECKED..]),
                OLD_MAGIC => {
                    crc == crc32(&table[OLD_HEADER..OLD_TABLE]) || crc == crc32(&table[OLD_HEADER..OLD_HOSTS_ONLY])
                }
                _ => false,
            };
            if valid && newest.as_ref().is_none_or(|(_, newest_seq, _)| seq > *newest_seq) {
                newest = Some((page, seq, table));
            }
        }
        let mut slots = [const { None }; SLOTS];
        let Some((page, seq, table)) = newest else {
            return Self { flash, slots, active: 0, current: None };
        };
        let slot = |at: usize| decode(&bytes(&table, at));
        let mut active = 0;
        if table[0..4] == OLD_MAGIC.to_le_bytes() {
            // Behind a table without the other half the flash is erased,
            // which reads as an unused slot.
            slots[0] = slot(OLD_HEADER);
            slots[PARTNER] = slot(OLD_HEADER + SLOT);
        } else {
            for (index, bond) in slots.iter_mut().enumerate() {
                *bond = slot(HEADER + index * SLOT);
            }
            active = (table[12] as usize).min(PROFILES - 1);
        }
        Self { flash, slots, active, current: Some((page, seq)) }
    }

    pub fn profiles(&self) -> &[Option<BondInformation>] {
        &self.slots[..PROFILES]
    }

    /// The profile in use, counted from 0.
    pub fn active(&self) -> usize {
        self.active
    }

    /// The host of the profile in use, if one is paired there.
    pub fn active_host(&self) -> Option<&BondInformation> {
        self.slots[self.active].as_ref()
    }

    /// Use another profile from now on, and remember it across restarts.
    pub fn set_active(&mut self, profile: usize) -> Result<(), FlashError> {
        if profile >= PROFILES || profile == self.active {
            return Ok(());
        }
        self.active = profile;
        self.write()
    }

    /// The other half of a split linked over Bluetooth, once paired.
    pub fn partner(&self) -> Option<&BondInformation> {
        self.slots[PARTNER].as_ref()
    }

    /// Remember the other half, or forget it, and write the table to flash.
    pub fn set_partner(&mut self, bond: Option<BondInformation>) -> Result<(), FlashError> {
        self.slots[PARTNER] = bond;
        self.write()
    }

    /// Store the host of the profile in use, or forget it, and write the
    /// table to flash. This blocks for as long as erasing one page takes
    /// (about 0.1 s, longer while a connection is active).
    ///
    /// A host that paired anew here leaves the profile it was in before:
    /// its keys there are gone on its side.
    pub fn set_active_host(&mut self, bond: Option<BondInformation>) -> Result<(), FlashError> {
        if let Some(bond) = &bond {
            for slot in &mut self.slots[..PROFILES] {
                if slot.as_ref().is_some_and(|host| host.identity.match_identity(&bond.identity)) {
                    *slot = None;
                }
            }
        }
        self.slots[self.active] = bond;
        self.write()
    }

    fn write(&mut self) -> Result<(), FlashError> {
        let (page, seq) = match self.current {
            Some((page, seq)) => (1 - page, seq.wrapping_add(1)),
            None => (0, 1),
        };
        let mut table = [0u8; TABLE];
        for (bond, slot) in self.slots.iter().zip(table[HEADER..].as_chunks_mut::<SLOT>().0) {
            if let Some(bond) = bond {
                encode(bond, slot);
            }
        }
        table[12] = self.active as u8;
        let crc = crc32(&table[CHECKED..]);
        table[0..4].copy_from_slice(&MAGIC.to_le_bytes());
        table[4..8].copy_from_slice(&seq.to_le_bytes());
        table[8..12].copy_from_slice(&crc.to_le_bytes());

        let start = BONDS_OFFSET + page * PAGE_SIZE;
        let mut flash = self.flash;
        flash.erase(start, start + PAGE_SIZE)?;
        flash.write(start, &table)?;
        self.current = Some((page, seq));
        Ok(())
    }
}

// Slot layout: used (1), address kind, address (6), has IRK, security level,
// two unused bytes, IRK (16), LTK (16).

fn encode(bond: &BondInformation, slot: &mut [u8; SLOT]) {
    slot[0] = 1;
    slot[1] = bond.identity.addr.kind.into_inner();
    slot[2..8].copy_from_slice(&bond.identity.addr.addr.into_inner());
    if let Some(irk) = bond.identity.irk {
        slot[8] = 1;
        slot[12..28].copy_from_slice(&irk.to_le_bytes());
    }
    slot[9] = match bond.security_level {
        SecurityLevel::NoEncryption => 0,
        SecurityLevel::Encrypted => 1,
        SecurityLevel::EncryptedAuthenticated => 2,
    };
    slot[28..44].copy_from_slice(&bond.ltk.to_le_bytes());
}

fn decode(slot: &[u8; SLOT]) -> Option<BondInformation> {
    if slot[0] != 1 {
        return None;
    }
    let addr = Address::new(AddrKind::new(slot[1]), BdAddr::new(bytes(slot, 2)));
    let irk = match slot[8] {
        0 => None,
        _ => Some(IdentityResolvingKey::from_le_bytes(bytes(slot, 12))?),
    };
    let security_level = match slot[9] {
        1 => SecurityLevel::Encrypted,
        2 => SecurityLevel::EncryptedAuthenticated,
        _ => return None,
    };
    let ltk = LongTermKey::from_le_bytes(bytes(slot, 28));
    Some(BondInformation::new(Identity { addr, irk }, ltk, security_level, true))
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
