//! The pins the port runs a driver on: the cable of a split, the chain of
//! lights, the pointing devices and the display. They can be changed while the
//! keyboard runs. The main loop tells here what is configured, and the port's
//! task for each waits for it.
//!
//! A task must let go of its old pins as soon as it is woken with a new
//! setting, before it waits for anything else: the main loop hands those
//! pins to the keyboard wiring one pass later.

use core::cell::Cell;

use embassy_sync::blocking_mutex::raw::NoopRawMutex;
use embassy_sync::signal::Signal;
use heapless::Vec;
use jmk_proto::{
    Battery,
    DisplayConfig,
    LinkConfig,
    Pin,
    Pointer,
    MAX_POINTERS,
};

/// The pointing devices as configured.
pub type Pointers = Vec<Pointer, MAX_POINTERS>;

/// The parts on I2C and the trackballs, which one task drives because they
/// may share a bus: the pointing devices and the display.
#[derive(Clone, Default, PartialEq)]
pub struct Parts {
    pub pointers: Pointers,
    pub display: Option<DisplayConfig>,
}

pub struct Wiring {
    link: Signal<NoopRawMutex, Option<LinkConfig>>,
    light: Signal<NoopRawMutex, Option<Pin>>,
    parts: Signal<NoopRawMutex, Parts>,
    /// Whether pins were let go of that the keyboard wiring may use now.
    pins_freed: Cell<bool>,
    battery: Signal<NoopRawMutex, Battery>,
}

impl Wiring {
    pub const fn new() -> Self {
        Self {
            link: Signal::new(),
            light: Signal::new(),
            parts: Signal::new(),
            pins_freed: Cell::new(false),
            battery: Signal::new(),
        }
    }

    /// The cable between the halves as it is configured from now on. The
    /// first call returns once the saved configuration is known.
    pub async fn link(&self) -> Option<LinkConfig> {
        self.link.wait().await
    }

    /// The data pin of the lights as it is configured from now on.
    pub async fn light(&self) -> Option<Pin> {
        self.light.wait().await
    }

    /// The pointing devices and the display as they are configured from now on.
    pub async fn parts(&self) -> Parts {
        self.parts.wait().await
    }

    pub(crate) fn set_parts(&self, parts: Parts) {
        self.parts.signal(parts);
    }

    /// The parts that are gone let go of their pins.
    pub(crate) fn set_pins_freed(&self) {
        self.pins_freed.set(true);
    }

    /// Whether pins were let go of since the last call.
    pub(crate) fn take_pins_freed(&self) -> bool {
        self.pins_freed.take()
    }

    /// How the battery is measured from now on. The first call returns once
    /// the saved configuration is known.
    pub async fn battery(&self) -> Battery {
        self.battery.wait().await
    }

    pub(crate) fn set_battery(&self, battery: Battery) {
        self.battery.signal(battery);
    }

    pub(crate) fn set_link(&self, link: Option<LinkConfig>) {
        self.link.signal(link);
    }

    pub(crate) fn set_light(&self, pin: Option<Pin>) {
        self.light.signal(pin);
    }
}

impl Default for Wiring {
    fn default() -> Self {
        Self::new()
    }
}
