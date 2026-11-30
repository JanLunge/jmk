//! The pins the port runs a driver on: the cable of a split, the chain of
//! lights and the trackball's sensor. They can be changed while the keyboard
//! runs. The main loop tells here what is configured, and the port's task
//! for each waits for it. The sensor's task hands its movement back here.
//!
//! A task must let go of its old pins as soon as it is woken with a new
//! setting, before it waits for anything else: the main loop hands those
//! pins to the keyboard wiring one pass later.

use core::cell::Cell;

use embassy_sync::blocking_mutex::raw::NoopRawMutex;
use embassy_sync::signal::Signal;
use jmk_proto::{
    Battery,
    LinkConfig,
    Pin,
    SensorModel,
    SensorWiring,
};

/// A trackball's sensor and the sensitivity to set it to.
pub type SensorSetting = Option<(SensorWiring, u16)>;

pub struct Wiring {
    link: Signal<NoopRawMutex, Option<LinkConfig>>,
    light: Signal<NoopRawMutex, Option<Pin>>,
    sensor: Signal<NoopRawMutex, SensorSetting>,
    /// Sensor movement the main loop has not taken yet.
    motion: Cell<(i32, i32)>,
    found: Cell<Option<SensorModel>>,
    battery: Signal<NoopRawMutex, Battery>,
}

impl Wiring {
    pub const fn new() -> Self {
        Self {
            link: Signal::new(),
            light: Signal::new(),
            sensor: Signal::new(),
            motion: Cell::new((0, 0)),
            found: Cell::new(None),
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

    /// The trackball's sensor as it is configured from now on.
    pub async fn sensor(&self) -> SensorSetting {
        self.sensor.wait().await
    }

    /// The sensor moved this far, in its own counts and axes.
    pub fn moved(&self, x: i32, y: i32) {
        let (sum_x, sum_y) = self.motion.get();
        self.motion.set((sum_x.saturating_add(x), sum_y.saturating_add(y)));
    }

    /// The sensor answering on the configured pins, or none.
    pub fn set_found(&self, model: Option<SensorModel>) {
        self.found.set(model);
    }

    pub(crate) fn set_sensor(&self, sensor: SensorSetting) {
        self.found.set(None);
        self.sensor.signal(sensor);
    }

    pub(crate) fn take_motion(&self) -> (i32, i32) {
        self.motion.replace((0, 0))
    }

    pub(crate) fn found(&self) -> Option<SensorModel> {
        self.found.get()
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
