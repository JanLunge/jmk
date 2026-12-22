//! The pins the port runs a driver on: the cable of a split, the chain of
//! lights, the pointing devices and the display. They can be changed while the keyboard
//! runs. The main loop tells here what is configured, and the port's task
//! for each waits for it. The pointing devices' drivers hand their movement
//! back here, each through its own [`Report`]. The display's driver finds
//! here what to show.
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
use jmk_device::gesture::Movement;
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
    /// What each pointing device reported, by its place in the list.
    reports: [Reported; MAX_POINTERS],
    battery: Signal<NoopRawMutex, Battery>,
    /// What the display shows and how; a change wakes its driver.
    display: RefCell<Option<DisplayConfig>>,
    picture: RefCell<DisplayPicture>,
    screen: Cell<Screen>,
    screen_changed: Signal<NoopRawMutex, ()>,
    display_found: Cell<bool>,
}

/// What one pointing device's driver reported.
struct Reported {
    /// Movement the main loop has not taken yet.
    motion: Cell<Movement>,
    /// Mouse buttons it holds, such as a trackpad's tap.
    buttons: Cell<u8>,
    found: Cell<bool>,
    /// Whether a finger is on it; `None` until its driver says, and for one
    /// that cannot tell.
    touching: Cell<Option<bool>>,
}

impl Reported {
    const fn new() -> Self {
        Self {
            motion: Cell::new(Movement { x: 0, y: 0, scroll: false }),
            buttons: Cell::new(0),
            found: Cell::new(false),
            touching: Cell::new(None),
        }
    }
}

/// Where one pointing device's driver hands what it reads: its half of the
/// interface every pointing device has. The other half is the bus it is
/// given to read from.
#[derive(Clone, Copy)]
pub struct Report<'a> {
    reported: &'a Reported,
}

impl Report<'_> {
    /// It moved this far, in its own counts and axes.
    pub fn moved(&self, x: i32, y: i32) {
        self.add(Movement { x, y, scroll: false });
    }

    /// Add movement that says itself whether it scrolls.
    pub fn add(&self, movement: Movement) {
        let mut sum = self.reported.motion.get();
        sum.add(movement);
        self.reported.motion.set(sum);
    }

    /// The mouse buttons it holds now, one bit each as in a mouse report.
    pub fn set_buttons(&self, buttons: u8) {
        self.reported.buttons.set(buttons);
    }

    /// Whether it answers on its pins.
    pub fn set_found(&self, found: bool) {
        self.reported.found.set(found);
    }

    /// Whether a finger is on it, for a device that can tell (a trackpad).
    /// Only such a device glides on after a flick.
    pub fn set_touching(&self, touching: bool) {
        self.reported.touching.set(Some(touching));
    }
}

impl Wiring {
    pub const fn new() -> Self {
        Self {
            link: Signal::new(),
            light: Signal::new(),
            parts: Signal::new(),
            reports: [const { Reported::new() }; MAX_POINTERS],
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

    /// Where the driver of the pointing device at `index` reports.
    pub fn report(&self, index: usize) -> Report<'_> {
        Report { reported: &self.reports[index] }
    }

    /// Forget what the drivers reported: they are about to start afresh.
    /// Nothing stays held or found meanwhile.
    pub(crate) fn forget_reports(&self) {
        for reported in &self.reports {
            reported.buttons.set(0);
            reported.found.set(false);
            reported.motion.set(Movement::default());
            reported.touching.set(None);
        }
    }

    /// The mouse buttons all pointing devices hold.
    pub(crate) fn buttons(&self) -> u8 {
        self.reports.iter().fold(0, |buttons, reported| buttons | reported.buttons.get())
    }

    pub(crate) fn take_motion(&self, index: usize) -> Movement {
        self.reports[index].motion.take()
    }

    /// Which pointing devices answer, by their place in the list.
    pub(crate) fn found(&self) -> [bool; MAX_POINTERS] {
        core::array::from_fn(|index| self.reports[index].found.get())
    }

    /// Whether a finger is on each pointing device, by its place in the list.
    pub(crate) fn touching(&self) -> [Option<bool>; MAX_POINTERS] {
        core::array::from_fn(|index| self.reports[index].touching.get())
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
