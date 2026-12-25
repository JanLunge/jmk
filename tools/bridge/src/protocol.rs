//! The bridge's packets and status, as `firmware/nrf52840/src/bridge.rs`
//! describes them.

use uuid::Uuid;

use crate::layout::Stroke;

pub const SERVICE: Uuid = Uuid::from_u128(0x4a4d4b10_2c1f_4e7b_9d53_6b1f0a7c5e01);
pub const INPUT: Uuid = Uuid::from_u128(0x4a4d4b11_2c1f_4e7b_9d53_6b1f0a7c5e01);
pub const STATUS: Uuid = Uuid::from_u128(0x4a4d4b12_2c1f_4e7b_9d53_6b1f0a7c5e01);

/// The largest packet the firmware takes.
pub const PACKET_MAX: usize = 64;
/// What fits a write without a larger ATT MTU: the default packet size.
pub const PACKET_DEFAULT: usize = 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    Tap(Stroke),
    Hold(Stroke),
    LetGo(Stroke),
    ReleaseAll,
    Wait(u16),
    Pace { press_ms: u8, gap_ms: u8 },
}

impl Op {
    fn encode(self, out: &mut Vec<u8>) {
        match self {
            Op::Tap(k) => out.extend([1, k.mods, k.key]),
            Op::Hold(k) => out.extend([2, k.mods, k.key]),
            Op::LetGo(k) => out.extend([3, k.mods, k.key]),
            Op::ReleaseAll => out.push(4),
            Op::Wait(ms) => {
                out.push(5);
                out.extend(ms.to_le_bytes());
            }
            Op::Pace { press_ms, gap_ms } => out.extend([6, press_ms, gap_ms]),
        }
    }

    fn len(self) -> usize {
        match self {
            Op::ReleaseAll => 1,
            _ => 3,
        }
    }

    /// Roughly how long the firmware takes to play it, for timeouts.
    pub fn millis(self, press_ms: u32, gap_ms: u32) -> u32 {
        match self {
            Op::Tap(k) => press_ms + gap_ms * if k.mods != 0 { 3 } else { 1 },
            Op::Hold(_) | Op::LetGo(_) => gap_ms,
            Op::ReleaseAll | Op::Pace { .. } => 0,
            Op::Wait(ms) => ms as u32,
        }
    }
}

/// Split operations into packets of at most `size` bytes, numbered from
/// `first`. Returns the packets and the number of the last one.
pub fn packets(ops: &[Op], size: usize, first: u16) -> Vec<(u16, Vec<u8>)> {
    let size = size.clamp(5, PACKET_MAX);
    let mut out = Vec::new();
    let mut seq = first;
    let mut current: Vec<u8> = Vec::new();
    for &op in ops {
        if !current.is_empty() && current.len() + op.len() > size {
            out.push((seq, std::mem::take(&mut current)));
            seq = seq.wrapping_add(1);
        }
        if current.is_empty() {
            current.extend(seq.to_le_bytes());
        }
        op.encode(&mut current);
    }
    if !current.is_empty() {
        out.push((seq, current));
    }
    out
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Status {
    pub pairing_open: bool,
    pub holding: bool,
    pub lost: bool,
    pub trusted: bool,
    pub num_lock: bool,
    pub caps_lock: bool,
    pub scroll_lock: bool,
    /// 0 no computer, 1 asleep, 2 listening.
    pub usb: u8,
    pub done: u16,
    pub queued: u8,
}

impl Status {
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        let [1, flags, locks, usb, done_low, done_high, queued, ..] = *bytes else { return None };
        Some(Status {
            pairing_open: flags & 1 != 0,
            holding: flags & 2 != 0,
            lost: flags & 4 != 0,
            trusted: flags & 8 != 0,
            num_lock: locks & 1 != 0,
            caps_lock: locks & 2 != 0,
            scroll_lock: locks & 4 != 0,
            usb,
            done: u16::from_le_bytes([done_low, done_high]),
            queued,
        })
    }

    pub fn usb_text(&self) -> &'static str {
        match self.usb {
            0 => "no computer on USB",
            1 => "computer asleep",
            _ => "computer listening",
        }
    }
}

impl std::fmt::Display for Status {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "usb: {}; caps lock {}, num lock {}; {}{}{}",
            self.usb_text(),
            if self.caps_lock { "on" } else { "off" },
            if self.num_lock { "on" } else { "off" },
            if self.holding { "keys held; " } else { "" },
            if self.pairing_open { "pairing window open; " } else { "" },
            if self.lost { "some keys were lost (USB not listening)" } else { "ok" },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::Stroke;

    #[test]
    fn packets_respect_the_size() {
        let ops: Vec<Op> = (0..10).map(|k| Op::Tap(Stroke { mods: 0, key: 4 + k })).collect();
        let packets = packets(&ops, 20, 7);
        // 2 bytes of number, then 6 taps of 3 bytes.
        assert_eq!(packets.len(), 2);
        assert_eq!(packets[0].0, 7);
        assert_eq!(packets[0].1.len(), 20);
        assert_eq!(&packets[1].1[..2], &8u16.to_le_bytes());
        assert!(packets.iter().all(|(_, p)| p.len() <= 20));
    }

    #[test]
    fn status_parses() {
        let status = Status::parse(&[1, 0b1001, 0b10, 2, 5, 1, 3, 0]).unwrap();
        assert!(status.pairing_open && status.trusted && status.caps_lock && !status.num_lock);
        assert_eq!((status.usb, status.done, status.queued), (2, 261, 3));
        assert_eq!(Status::parse(&[2, 0, 0, 0, 0, 0, 0, 0]), None);
    }
}
