//! The pins the port runs a driver on: the cable of a split, the chain of
//! lights, the pointing devices and the display. They can be changed while the keyboard
//! runs. The main loop tells here what is configured, and the port's task
//! for each waits for it. The display's driver finds here what to show.
//!
//! A task must let go of its old pins as soon as it is woken with a new
//! setting, before it waits for anything else: the main loop hands those
//! pins to the keyboard wiring one pass later.

use core::cell::{
    Cell,
    RefCell,
};

use embassy_sync::blocking_mutex::raw::NoopRawMutex;
use embassy_sync::signal::Signal;
use heapless::Vec;
use jmk_device::display::Screen;
use jmk_proto::{
    Battery,
    DisplayConfig,
    DisplayPicture,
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
    /// What the display shows and how; a change wakes its driver.
    display: RefCell<Option<DisplayConfig>>,
    picture: RefCell<DisplayPicture>,
    screen: Cell<Screen>,
    screen_changed: Signal<NoopRawMutex, ()>,
    display_found: Cell<bool>,
}

impl Wiring {
    pub const fn new() -> Self {
        Self {
            link: Signal::new(),
            light: Signal::new(),
            parts: Signal::new(),
            pins_freed: Cell::new(false),
            battery: Signal::new(),
            display: RefCell::new(None),
            picture: RefCell::new(DisplayPicture::NONE),
            screen: Cell::new(Screen::DARK),
            screen_changed: Signal::new(),
            display_found: Cell::new(false),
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

    /// The pointing devices and the display as they are wired from now on.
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

    /// What the display is to show now.
    pub fn screen(&self) -> Screen {
        self.screen.get()
    }

    /// Returns once what the display shows has changed since the last call.
    pub async fn screen_changed(&self) {
        self.screen_changed.wait().await
    }

    /// Call `draw` with the display's settings and its picture, if there is
    /// a display.
    pub fn with_display(&self, draw: impl FnOnce(&DisplayConfig, &DisplayPicture)) {
        if let Some(config) = self.display.borrow().as_ref() {
            draw(config, &self.picture.borrow());
        }
    }

    /// The display's picture changed.
    pub(crate) fn set_picture(&self, picture: &DisplayPicture) {
        self.picture.borrow_mut().clone_from(picture);
        self.screen_changed.signal(());
    }

    pub(crate) fn set_screen(&self, screen: Screen) {
        if self.screen.replace(screen) != screen {
            self.screen_changed.signal(());
        }
    }

    /// The display's settings changed, e.g. which widgets it shows.
    pub(crate) fn set_display(&self, display: Option<DisplayConfig>) {
        *self.display.borrow_mut() = display;
        self.screen_changed.signal(());
    }

    /// Whether the display answers.
    pub fn set_display_found(&self, found: bool) {
        self.display_found.set(found);
    }

    pub(crate) fn display_found(&self) -> bool {
        self.display_found.get()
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
