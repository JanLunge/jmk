//! Keeps the devices that run the same as the ones that are configured.
//!
//! Each kind of device is an [`AttachedDevice`], in a file of its own. The
//! kinds that are set up with the same settings make a [`Category`], such as
//! the pointing devices. A category has a list of its kinds, which
//! [`OneOf`] writes; a new kind takes its place there.
//!
//! When the configuration changes, and at boot, when nothing runs yet:
//! 1. [`Category::clear_removed`], for every category
//! 2. [`Buses::close_unused`]
//! 3. [`Category::ensure_configured`], for every category
//!
//! Clearing comes first, so that a new device can have the pins of one that is gone.
//!
//! Every running device has a channel, through which it and the main loop
//! exchange data: [`Category::channel_for`]. It comes and goes with the
//! device.

use core::cell::{
    Cell,
    Ref,
    RefCell,
};

use embassy_futures::select::{
    select,
    select_array,
    Either,
};
use embassy_futures::yield_now;
use embassy_sync::blocking_mutex::raw::NoopRawMutex;
use embassy_sync::signal::Signal;

use crate::buses::{
    Buses,
    NoBus,
};
use crate::pointers::{
    BusStuck,
    PointerPort,
};

/// A device wired to the keyboard. `'a` is how long the buses are there.
///
/// Dropping it stops it and lets go of its bus.
///
/// The methods take `&self`, because a device is asked and configured while
/// it runs: settings that can change are kept in a `Cell`.
// Only one thread runs the keyboard; see `PointingDevice`.
#[allow(async_fn_in_trait)]
pub trait AttachedDevice<'a, P: PointerPort>: Sized {
    /// What one such device is configured with.
    type Settings;
    /// How it and the main loop exchange data, such as movement one way or
    /// a picture to show the other. A new device gets a new one.
    type Channel: Default;

    /// Make the device these settings are for, if it is of this kind.
    fn create(settings: &Self::Settings, buses: &'a Buses<P>) -> Created<Self>;
    /// Whether these settings are for this very device.
    fn matches(&self, settings: &Self::Settings) -> bool;
    /// Take on these settings, which match.
    fn configure(&self, settings: &Self::Settings);
    /// Drive the device, for as long as its bus works.
    async fn run(&self, channel: &Self::Channel) -> BusStuck;
}

/// What came of asking a kind of device to make one.
pub enum Created<D> {
    Device(D),
    /// The settings are for another kind.
    NotMine,
    Failed(NoBus),
}

impl<D> Created<D> {
    fn map<E>(self, wrap: impl FnOnce(D) -> E) -> Created<E> {
        match self {
            Created::Device(device) => Created::Device(wrap(device)),
            Created::NotMine => Created::NotMine,
            Created::Failed(why) => Created::Failed(why),
        }
    }
}

/// A device of one of two kinds. Either may be a `OneOf` again, which makes
/// a list: `OneOf<Trackball, OneOf<Cirque, Azoteq>>`.
pub enum OneOf<A, B> {
    A(A),
    B(B),
}

impl<'a, P, A, B> AttachedDevice<'a, P> for OneOf<A, B>
where
    P: PointerPort,
    A: AttachedDevice<'a, P>,
    B: AttachedDevice<'a, P, Settings = A::Settings, Channel = A::Channel>,
{
    type Settings = A::Settings;
    type Channel = A::Channel;

    fn create(settings: &Self::Settings, buses: &'a Buses<P>) -> Created<Self> {
        match A::create(settings, buses) {
            Created::NotMine => B::create(settings, buses).map(OneOf::B),
            created => created.map(OneOf::A),
        }
    }

    fn matches(&self, settings: &Self::Settings) -> bool {
        match self {
            OneOf::A(device) => device.matches(settings),
            OneOf::B(device) => device.matches(settings),
        }
    }

    fn configure(&self, settings: &Self::Settings) {
        match self {
            OneOf::A(device) => device.configure(settings),
            OneOf::B(device) => device.configure(settings),
        }
    }

    async fn run(&self, channel: &Self::Channel) -> BusStuck {
        match self {
            OneOf::A(device) => device.run(channel).await,
            OneOf::B(device) => device.run(channel).await,
        }
    }
}

/// The running devices of one category, at most `N`.
pub struct Category<'a, P: PointerPort, D: AttachedDevice<'a, P>, const N: usize> {
    buses: &'a Buses<P>,
    slots: [Slot<D, D::Channel>; N],
}

impl<'a, P: PointerPort, D: AttachedDevice<'a, P>, const N: usize> Category<'a, P, D, N> {
    pub fn new(buses: &'a Buses<P>) -> Self {
        Self { buses, slots: core::array::from_fn(|_| Slot::new()) }
    }

    /// Stop the devices that none of the `wanted` settings are for.
    pub async fn clear_removed(&self, wanted: &[D::Settings]) {
        for slot in &self.slots {
            let removed = slot.is(|device| !wanted.iter().any(|settings| device.matches(settings)));
            if removed {
                slot.clear().await;
            }
        }
    }

    /// Have a device running for each of the `wanted` settings: the one
    /// that has them already, or a new one. Call it after
    /// [`clear_removed`](Self::clear_removed), which makes room.
    pub fn ensure_configured(&self, wanted: &[D::Settings]) {
        for (number, settings) in wanted.iter().enumerate() {
            if let Some(slot) = self.slots.iter().find(|slot| slot.is(|device| device.matches(settings))) {
                slot.with(|device| device.configure(settings));
                continue;
            }
            let Some(free) = self.slots.iter().find(|slot| slot.is_free()) else {
                log::warn!("no room for device {number}");
                continue;
            };
            match D::create(settings, self.buses) {
                Created::Device(device) => free.start(device),
                Created::NotMine => log::warn!("no driver for device {number}"),
                Created::Failed(why) => log::warn!("device {number}: {why}"),
            }
        }
    }

    /// The channel of the device these settings are for, if it runs. Do not
    /// keep it across an `await`: the device cannot be stopped meanwhile.
    pub fn channel_for(&self, settings: &D::Settings) -> Option<Ref<'_, D::Channel>> {
        let slot = self.slots.iter().find(|slot| slot.is(|device| device.matches(settings)))?;
        slot.channel()
    }

    /// Run the devices, also those that come later.
    ///
    /// Ends when a bus is stuck, and all devices of this category stand
    /// still. Before calling this again, clear every category and close the
    /// buses: opening them again is what frees one that is stuck.
    pub async fn run(&self) -> BusStuck {
        let runs: [_; N] = core::array::from_fn(|index| self.slots[index].run());
        select_array(runs).await.0
    }
}

/// Room for one running device.
struct Slot<D, C> {
    /// Borrowed for as long as the device runs.
    running: RefCell<Option<Running<D, C>>>,
    stopping: Cell<bool>,
    /// Wakes `run` when a device was added, or has to stop.
    changed: Signal<NoopRawMutex, ()>,
}

/// A device and its channel.
struct Running<D, C> {
    device: D,
    channel: C,
}

impl<D, C: Default> Slot<D, C> {
    fn new() -> Self {
        Self { running: RefCell::new(None), stopping: Cell::new(false), changed: Signal::new() }
    }

    fn with<R>(&self, ask: impl FnOnce(&D) -> R) -> Option<R> {
        self.running.borrow().as_ref().map(|running| ask(&running.device))
    }

    /// Whether there is a device here for which `ask` says yes.
    fn is(&self, ask: impl FnOnce(&D) -> bool) -> bool {
        self.with(ask).unwrap_or(false)
    }

    fn is_free(&self) -> bool {
        self.running.borrow().is_none()
    }

    fn channel(&self) -> Option<Ref<'_, C>> {
        Ref::filter_map(self.running.borrow(), |running| running.as_ref().map(|running| &running.channel)).ok()
    }

    fn start(&self, device: D) {
        self.running.replace(Some(Running { device, channel: C::default() }));
        self.changed.signal(());
    }

    /// Stop the device and drop it, and its channel with it.
    async fn clear(&self) {
        self.stopping.set(true);
        self.changed.signal(());
        loop {
            if let Ok(mut running) = self.running.try_borrow_mut() {
                *running = None;
                break;
            }
            // `run` lets go of the device when it gets its turn.
            yield_now().await;
        }
        self.stopping.set(false);
    }

    // The borrow is held while the device runs, on purpose: others only
    // borrow it to ask something, and `clear` waits until it ends.
    #[allow(clippy::await_holding_refcell_ref)]
    async fn run<'a, P: PointerPort>(&self) -> BusStuck
    where
        D: AttachedDevice<'a, P, Channel = C>,
    {
        loop {
            // What it told of is seen to below.
            self.changed.reset();
            if !self.stopping.get() {
                if let Some(Running { device, channel }) = self.running.borrow().as_ref() {
                    match select(device.run(channel), self.changed.wait()).await {
                        Either::First(stuck) => return stuck,
                        Either::Second(()) => continue,
                    }
                }
            }
            self.changed.wait().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use core::future::Future;
    use std::collections::BTreeSet;

    use embassy_futures::block_on;
    use embedded_hal_async::i2c::{
        ErrorKind,
        ErrorType,
        I2c,
        Operation,
    };
    use jmk_proto::{
        Pin,
        SpiPins,
    };

    use super::*;
    use crate::buses::SharedI2c;
    use crate::spi::{
        Mode,
        Spi,
    };

    type Wires = (Pin, Pin);

    const BUS: Wires = (2, 3);
    const OTHER_BUS: Wires = (4, 5);
    /// Pins that no I2C block of the pretend chip reaches.
    const NO_BUS: Wires = (6, 7);

    // The keyboard's chip, one for each test.
    thread_local! {
        static PINS_IN_USE: RefCell<BTreeSet<Pin>> = RefCell::default();
        static HAPPENED: RefCell<Vec<String>> = RefCell::default();
        /// The device whose bus is stuck.
        static STUCK: Cell<Option<char>> = Cell::default();
    }

    fn note(what: impl Into<String>) {
        HAPPENED.with_borrow_mut(|happened| happened.push(what.into()));
    }

    /// What happened since the last call.
    fn news() -> Vec<String> {
        HAPPENED.take()
    }

    struct Board;

    impl PointerPort for Board {
        type SpiDevice = NoSpi;
        type I2c = Bus;
        fn open_spi(&mut self, _: SpiPins, _: Mode) -> NoSpi {
            unreachable!("no test has an SPI device")
        }
        fn open_i2c(&mut self, sda: Pin, scl: Pin) -> Option<Bus> {
            if (sda, scl) == NO_BUS {
                return None;
            }
            for pin in [sda, scl] {
                assert!(PINS_IN_USE.with_borrow_mut(|pins| pins.insert(pin)), "pin {pin} is still in use");
            }
            note(format!("open {sda}"));
            Some(Bus { pins: (sda, scl), stuck: false })
        }
    }

    struct NoSpi;

    impl Spi for NoSpi {
        fn select(&mut self, _: bool) {}
        fn exchange(&mut self, _: u8) -> u8 {
            0
        }
    }

    struct Bus {
        pins: Wires,
        /// Whether a transfer was cut off.
        stuck: bool,
    }

    impl Drop for Bus {
        fn drop(&mut self) {
            note(format!("close {}", self.pins.0));
            PINS_IN_USE.with_borrow_mut(|pins| pins.retain(|pin| ![self.pins.0, self.pins.1].contains(pin)));
        }
    }

    impl ErrorType for Bus {
        type Error = ErrorKind;
    }

    impl I2c for Bus {
        async fn transaction(&mut self, _: u8, _: &mut [Operation<'_>]) -> Result<(), ErrorKind> {
            assert!(!self.stuck, "a transfer on a stuck bus");
            self.stuck = true;
            for _ in 0..5 {
                yield_now().await;
            }
            // Not reached if the transfer is cut off.
            self.stuck = false;
            Ok(())
        }
    }

    #[derive(Clone, Copy)]
    struct Settings {
        kind: char,
        wires: Wires,
        speed: u32,
    }

    fn settings(kind: char, wires: Wires) -> Settings {
        Settings { kind, wires, speed: 1 }
    }

    /// How far a pretend device moved.
    #[derive(Default)]
    struct Moved(Cell<u32>);

    /// A pretend device of the kind `KIND`. It moves by its speed with every
    /// transfer.
    struct Pretend<'a, const KIND: char> {
        bus: RefCell<SharedI2c<'a, Board>>,
        wires: Wires,
        speed: Cell<u32>,
    }

    impl<'a, const KIND: char> AttachedDevice<'a, Board> for Pretend<'a, KIND> {
        type Settings = Settings;
        type Channel = Moved;

        fn create(settings: &Settings, buses: &'a Buses<Board>) -> Created<Self> {
            if settings.kind != KIND {
                return Created::NotMine;
            }
            match buses.i2c(settings.wires.0, settings.wires.1) {
                Ok(bus) => Created::Device(Self {
                    bus: RefCell::new(bus),
                    wires: settings.wires,
                    speed: Cell::new(settings.speed),
                }),
                Err(why) => Created::Failed(why),
            }
        }

        fn matches(&self, settings: &Settings) -> bool {
            settings.kind == KIND && settings.wires == self.wires
        }

        fn configure(&self, settings: &Settings) {
            self.speed.set(settings.speed);
        }

        #[allow(clippy::await_holding_refcell_ref)]
        async fn run(&self, Moved(moved): &Moved) -> BusStuck {
            note(format!("{KIND} starts"));
            let _stops = Stops { kind: KIND };
            loop {
                self.bus.borrow_mut().write(0, &[0]).await.unwrap();
                moved.set(moved.get() + self.speed.get());
                if STUCK.get() == Some(KIND) {
                    return BusStuck;
                }
                yield_now().await;
            }
        }
    }

    struct Stops {
        kind: char,
    }

    impl Drop for Stops {
        fn drop(&mut self) {
            note(format!("{} stops", self.kind));
        }
    }

    /// Another kind takes its place in this list, and nothing else.
    type Pointer<'a> = OneOf<Pretend<'a, 'A'>, OneOf<Pretend<'a, 'B'>, Pretend<'a, 'C'>>>;
    type Display<'a> = Pretend<'a, 'D'>;

    /// The categories of the pretend keyboard.
    struct Attached<'a> {
        buses: &'a Buses<Board>,
        pointers: Category<'a, Board, Pointer<'a>, 3>,
        display: Category<'a, Board, Display<'a>, 1>,
    }

    impl Attached<'_> {
        /// How far the pointer with these settings moved.
        fn moved(&self, pointer: &Settings) -> u32 {
            self.pointers.channel_for(pointer).unwrap().0.get()
        }

        async fn update(&self, pointers: &[Settings], display: Option<Settings>) {
            self.pointers.clear_removed(pointers).await;
            self.display.clear_removed(display.as_slice()).await;
            self.buses.close_unused();
            self.pointers.ensure_configured(pointers);
            self.display.ensure_configured(display.as_slice());
            some_time().await;
        }
    }

    /// Enough for every device to get a few turns on its bus.
    async fn some_time() {
        for _ in 0..100 {
            yield_now().await;
        }
    }

    /// Run the devices next to `test`, until it is done.
    fn with_devices(test: impl AsyncFnOnce(&Attached<'_>)) {
        // Tests may run one after the other on one thread.
        PINS_IN_USE.take();
        HAPPENED.take();
        STUCK.take();
        let buses = Buses::new(Board);
        let attached = Attached { buses: &buses, pointers: Category::new(&buses), display: Category::new(&buses) };
        // As the firmware will: a stuck bus takes all devices down, and they
        // go on once the test has set them up again.
        let running = async {
            loop {
                select(attached.pointers.run(), attached.display.run()).await;
                note("a bus is stuck");
                STUCK.take();
                attached.pointers.clear_removed(&[]).await;
                attached.display.clear_removed(&[]).await;
                buses.close_unused();
            }
        };
        ends(select(running, test(&attached)));
    }

    /// Fails instead of waiting forever.
    fn ends(test: impl Future) {
        let too_long = async {
            for _ in 0..100_000 {
                yield_now().await;
            }
            panic!("the test does not end");
        };
        block_on(select(test, too_long));
    }

    #[test]
    fn at_boot_every_device_starts() {
        with_devices(async |attached| {
            attached.update(&[settings('A', BUS), settings('C', OTHER_BUS)], Some(settings('D', BUS))).await;
            assert_eq!(news(), ["open 2", "open 4", "A starts", "C starts", "D starts"]);
        });
    }

    #[test]
    fn an_added_device_leaves_the_others_running() {
        with_devices(async |attached| {
            attached.update(&[settings('A', BUS)], None).await;
            news();
            attached.update(&[settings('A', BUS), settings('B', OTHER_BUS)], None).await;
            assert_eq!(news(), ["open 4", "B starts"]);
        });
    }

    #[test]
    fn a_removed_device_lets_go_of_its_pins() {
        with_devices(async |attached| {
            attached.update(&[settings('A', BUS), settings('B', OTHER_BUS)], None).await;
            news();
            attached.update(&[settings('B', OTHER_BUS)], None).await;
            assert_eq!(news(), ["A stops", "close 2"]);
            assert_eq!(PINS_IN_USE.take(), [4, 5].into());
        });
    }

    #[test]
    fn a_rewired_device_starts_again() {
        with_devices(async |attached| {
            attached.update(&[settings('A', BUS)], None).await;
            news();
            attached.update(&[settings('A', OTHER_BUS)], None).await;
            assert_eq!(news(), ["A stops", "close 2", "open 4", "A starts"]);
        });
    }

    #[test]
    fn another_order_changes_nothing() {
        with_devices(async |attached| {
            // Only A moves.
            let (a, b) = (settings('A', BUS), Settings { speed: 0, ..settings('B', OTHER_BUS) });
            attached.update(&[a, b], None).await;
            news();
            let moved = attached.moved(&a);
            attached.update(&[b, a], None).await;
            assert!(news().is_empty());
            assert!(attached.moved(&a) > moved);
            assert_eq!(attached.moved(&b), 0);
        });
    }

    #[test]
    fn a_device_leaves_nothing_in_its_channel_for_the_next() {
        with_devices(async |attached| {
            let a = settings('A', BUS);
            attached.update(&[a], None).await;
            assert_ne!(attached.moved(&a), 0);
            attached.update(&[], None).await;
            assert!(attached.pointers.channel_for(&a).is_none());
            let again = Settings { speed: 0, ..a };
            attached.update(&[again], None).await;
            assert_eq!(attached.moved(&again), 0);
        });
    }

    #[test]
    fn new_settings_reach_a_device_while_it_runs() {
        with_devices(async |attached| {
            let a = settings('A', BUS);
            attached.update(&[a], None).await;
            news();
            attached.update(&[Settings { speed: 0, ..a }], None).await;
            let moved = attached.moved(&a);
            assert_ne!(moved, 0);
            some_time().await;
            assert_eq!(attached.moved(&a), moved);
            assert!(news().is_empty());
        });
    }

    #[test]
    fn two_devices_swap_pins() {
        with_devices(async |attached| {
            attached.update(&[settings('A', BUS), settings('B', OTHER_BUS)], None).await;
            news();
            attached.update(&[settings('A', OTHER_BUS), settings('B', BUS)], None).await;
            let news = news();
            assert_eq!(news[..4], ["A stops", "B stops", "close 2", "close 4"]);
            assert_eq!(news[4..], ["open 4", "open 2", "A starts", "B starts"]);
        });
    }

    #[test]
    fn a_device_leaves_a_shared_bus_to_the_others() {
        with_devices(async |attached| {
            let (a, b) = (settings('A', BUS), settings('B', BUS));
            attached.update(&[a, b], None).await;
            assert_eq!(news(), ["open 2", "A starts", "B starts"]);
            // At any moment of its transfer, or of the other's.
            let mut opened_again = 0;
            for wait in 0..20 {
                for _ in 0..wait {
                    yield_now().await;
                }
                attached.update(&[b], None).await;
                let news_of_a = news();
                if news_of_a.len() > 1 {
                    assert_eq!(news_of_a, ["A stops", "close 2", "open 2"]);
                    opened_again += 1;
                } else {
                    assert_eq!(news_of_a, ["A stops"]);
                }
                let moved = attached.moved(&b);
                some_time().await;
                assert!(attached.moved(&b) > moved, "the other one stands still");
                attached.update(&[a, b], None).await;
                assert_eq!(news(), ["A starts"]);
            }
            // Only when A was in the middle of a transfer.
            assert!((1..20).contains(&opened_again), "opened again {opened_again} times");
        });
    }

    #[test]
    fn a_display_takes_the_pins_of_a_removed_pointer() {
        with_devices(async |attached| {
            // The same data pin on another bus: the old one has to go first.
            attached.update(&[settings('A', BUS)], None).await;
            news();
            attached.update(&[], Some(settings('D', (2, 5)))).await;
            assert_eq!(news(), ["A stops", "close 2", "open 2", "D starts"]);
        });
    }

    #[test]
    fn a_device_that_cannot_start_leaves_the_others_running() {
        with_devices(async |attached| {
            let unknown = settings('X', BUS);
            attached.update(&[unknown, settings('A', NO_BUS), settings('B', OTHER_BUS)], None).await;
            assert_eq!(news(), ["open 4", "B starts"]);
        });
    }

    #[test]
    fn devices_start_again_after_a_stuck_bus() {
        with_devices(async |attached| {
            let pointers = [settings('A', BUS), settings('B', OTHER_BUS)];
            attached.update(&pointers, None).await;
            news();
            STUCK.set(Some('A'));
            some_time().await;
            assert!(news().ends_with(&["a bus is stuck".into(), "close 2".into(), "close 4".into()]));
            attached.update(&pointers, None).await;
            assert_eq!(news(), ["open 2", "open 4", "A starts", "B starts"]);
        });
    }
}
