//! Pointing devices in the shape JMK2 saves (and JMK1 saves of development
//! builds) hold them: up to protocol 30, a pointer's chip and bus were one
//! enum. Frozen: only read, to turn an old save's pointers into today's
//! [`Pointer`]s; nothing else uses this shape.

use heapless::Vec;
use jmk_proto::{
    Bus,
    Chip,
    I2cPins,
    Pin,
    Pointer,
    PointerWiring,
    SpiPins,
};
use serde::{
    Deserialize,
    Serialize,
};

/// What a pointing device was and how it was wired.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum OldPointerWiring {
    Pmw33xx(SpiPins),
    Cirque { sda: Pin, scl: Pin },
}

/// A [`Pointer`] as JMK2 saved it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct OldPointer {
    wiring: OldPointerWiring,
    cpi: u16,
    swap_xy: bool,
    invert_x: bool,
    invert_y: bool,
    scroll: bool,
    scroll_counts: u8,
}

impl From<OldPointer> for Pointer {
    fn from(old: OldPointer) -> Self {
        let OldPointer { wiring, cpi, swap_xy, invert_x, invert_y, scroll, scroll_counts } = old;
        let wiring = match wiring {
            OldPointerWiring::Pmw33xx(sensor) => PointerWiring::new(Chip::Pmw33xx, Bus::Spi(sensor)),
            OldPointerWiring::Cirque { sda, scl } => PointerWiring::new(Chip::Cirque, Bus::I2c(I2cPins { sda, scl })),
        };
        // JMK2 had no settings beyond the fields: all at their defaults.
        Pointer { wiring, cpi, swap_xy, invert_x, invert_y, scroll, scroll_counts, settings: Vec::new() }
    }
}

/// The pointer as JMK2 would have saved it, for writing old saves in tests;
/// `None` for one that shape could not hold.
#[cfg(test)]
pub(super) fn old(pointer: &Pointer) -> Option<OldPointer> {
    let Pointer { wiring, cpi, swap_xy, invert_x, invert_y, scroll, scroll_counts, .. } = *pointer;
    let wiring = match wiring {
        PointerWiring { chip: Chip::Pmw33xx, bus: Bus::Spi(sensor), ready: None } => OldPointerWiring::Pmw33xx(sensor),
        PointerWiring { chip: Chip::Cirque, bus: Bus::I2c(I2cPins { sda, scl }), ready: None } => {
            OldPointerWiring::Cirque { sda, scl }
        }
        _ => return None,
    };
    Some(OldPointer { wiring, cpi, swap_xy, invert_x, invert_y, scroll, scroll_counts })
}
