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
    FoundSensor,
    LinkConfig,
    Pin,
    Pointer,
    MAX_FOUND_SENSORS,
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

/// The configured attachments on I2C: the pointing devices and the display.
pub type ConfiguredOnI2c = Vec<FoundSensor, { MAX_POINTERS + 1 }>;

pub struct Wiring {
    link: Signal<NoopRawMutex, Option<LinkConfig>>,
    light: Signal<NoopRawMutex, Option<Pin>>,
    parts: Signal<NoopRawMutex, Parts>,
    /// Whether pins were let go of that the keyboard wiring may use now.
    pins_freed: Cell<bool>,
    bus_search: Signal<NoopRawMutex, ConfiguredOnI2c>,
    found_on_buses: Signal<NoopRawMutex, Vec<FoundSensor, MAX_FOUND_SENSORS>>,
    battery: Signal<NoopRawMutex, Battery>,
}

impl Wiring {
    pub const fn new() -> Self {
        Self {
            link: Signal::new(),
            light: Signal::new(),
            parts: Signal::new(),
            pins_freed: Cell::new(false),
            bus_search: Signal::new(),
            found_on_buses: Signal::new(),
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

    /// Look for attachments on the I2C buses in use, besides the `configured` ones.
    /// The main loop gets them from [`Wiring::take_found_on_buses`].
    pub(crate) fn search_buses(&self, configured: ConfiguredOnI2c) {
        // Those of an earlier search that answered without them.
        self.found_on_buses.reset();
        self.bus_search.signal(configured);
    }

    /// The configured attachments, once a search is wanted.
    pub(crate) async fn bus_search(&self) -> ConfiguredOnI2c {
        self.bus_search.wait().await
    }

    pub(crate) fn set_found_on_buses(&self, found: Vec<FoundSensor, MAX_FOUND_SENSORS>) {
        self.found_on_buses.signal(found);
    }

    /// What the search on the buses found, once it is done.
    pub(crate) fn take_found_on_buses(&self) -> Option<Vec<FoundSensor, MAX_FOUND_SENSORS>> {
        self.found_on_buses.try_take()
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
