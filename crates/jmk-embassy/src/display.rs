//! A small OLED display (SSD1306 or SH1106, 128 pixels wide) on I2C.
//!
//! What it shows is drawn by `jmk_device::display` from the keyboard's state,
//! which the main loop hands over through [`DisplayChannel`]. This driver only sends
//! the picture: after a change, at most every [`FRAME`], and only the rows of
//! eight pixels (pages) that changed, a quarter of a page per transfer so
//! that a trackpad on the same bus never waits long. The key scan, which runs
//! beside this task, never waits for it.
//!
//! The commands are in [`ssd1306`].

pub mod ssd1306;

use core::cell::{
    Cell,
    RefCell,
};
use core::future::Future;

use embassy_futures::select::select;
use embassy_sync::blocking_mutex::raw::NoopRawMutex;
use embassy_sync::signal::Signal;
use embassy_time::{
    with_timeout,
    Duration,
    Instant,
    Timer,
};
use embedded_hal_async::i2c::I2c;
use heapless::Vec;
use jmk_device::display::{
    draw,
    Frame,
    Screen,
};
use jmk_proto::{
    DisplayConfig,
    DisplayPicture,
};
use ssd1306::{
    go_to,
    setup,
    COMMANDS,
    CONTRAST,
    DISPLAY_OFF,
    DISPLAY_ON,
    NO_STATUS,
    PIXELS,
    STATUS_OFF,
};

use crate::attachment::{
    Attachment,
    Category,
    Created,
};
use crate::buses::{
    Buses,
    SharedI2c,
};
use crate::pointers::{
    BusStuck,
    PointerPort,
};

/// Shortest time between two pictures: at most 20 a second.
const FRAME: Duration = Duration::from_millis(50);
/// How long to wait before trying a display that did not answer again.
const RETRY: Duration = Duration::from_secs(1);
/// How long a display gets after power-up before it is set up. One powered
/// through the cable between the halves can come up slower than its chip.
const POWER_UP: Duration = Duration::from_millis(500);
/// How often a display that should be on is asked whether it is. One that
/// does not say so is set up and sent its whole picture again: it was not
/// ready for its setup, or restarted since, and is off. It still answers on
/// the bus.
#[cfg(not(test))]
const REFRESH: Duration = Duration::from_secs(5);
#[cfg(test)]
const REFRESH: Duration = Duration::from_millis(300);
/// Longest wait for one transfer, the bus's other users' turns included.
const TRANSFER: Duration = Duration::from_millis(100);

/// Columns sent in one transfer: 33 bytes, about 3 ms at 100 kHz, which a
/// trackpad on the same bus waits at most.
const CHUNK: usize = 32;

/// The display that runs, if there is one.
pub type DisplayAttachments<'a, P> = Category<'a, P, Oled<SharedI2c<'a, P>>, 1>;

/// What a display is to show, from the main loop, and whether it answers.
pub struct DisplayChannel {
    found: Cell<bool>,
    screen: Cell<Screen>,
    picture: RefCell<DisplayPicture>,
    /// Which picture that is; `None` before the first.
    picture_revision: Cell<Option<u32>>,
    /// Wakes the driver when any of what it shows changed.
    changed: Signal<NoopRawMutex, ()>,
}

impl Default for DisplayChannel {
    fn default() -> Self {
        Self {
            found: Cell::new(false),
            screen: Cell::new(Screen::DARK),
            picture: RefCell::new(DisplayPicture::NONE),
            picture_revision: Cell::new(None),
            changed: Signal::new(),
        }
    }
}

impl DisplayChannel {
    /// Whether the display answers.
    pub(crate) fn found(&self) -> bool {
        self.found.get()
    }

    /// Show this from now on.
    pub(crate) fn set_screen(&self, screen: Screen) {
        if self.screen.replace(screen) != screen {
            self.changed.signal(());
        }
    }

    /// Have this picture from now on. One of the same revision is the same.
    pub(crate) fn set_picture(&self, revision: u32, picture: &DisplayPicture) {
        if self.picture_revision.replace(Some(revision)) != Some(revision) {
            self.picture.borrow_mut().clone_from(picture);
            self.changed.signal(());
        }
    }
}

/// A display on its I2C bus, which it may share.
pub struct Oled<B> {
    /// Used by `run` alone.
    bus: RefCell<B>,
    config: RefCell<DisplayConfig>,
    /// Wakes `run` when the configuration changed, e.g. which widgets it shows.
    configured: Signal<NoopRawMutex, ()>,
}

impl<'a, P: PointerPort> Attachment<'a, P> for Oled<SharedI2c<'a, P>> {
    type Settings = DisplayConfig;
    type Channel = DisplayChannel;

    fn create(config: &DisplayConfig, buses: &'a Buses<P>) -> Created<Self> {
        let Some((sda, scl)) = config.i2c() else { return Created::NotMine };
        match buses.i2c(sda, scl) {
            Ok(bus) => Created::Device(Self {
                bus: RefCell::new(bus),
                config: RefCell::new(config.clone()),
                configured: Signal::new(),
            }),
            Err(why) => Created::Failed(why),
        }
    }

    /// On the same pins at the same address, and set up the same way. What it
    /// shows may differ.
    fn matches(&self, config: &DisplayConfig) -> bool {
        let own = self.config.borrow();
        own.bus == config.bus
            && own.address == config.address
            && own.controller == config.controller
            && own.height == config.height
            && own.flip == config.flip
    }

    fn configure(&self, config: &DisplayConfig, _: &DisplayChannel) {
        if *self.config.borrow() != *config {
            self.config.borrow_mut().clone_from(config);
            self.configured.signal(());
        }
    }

    /// Keep the display showing what `channel` says. A display that does not
    /// answer is tried again every second. Ends only when a transfer does not
    /// end: retrying on that bus would not help.
    #[allow(clippy::await_holding_refcell_ref)]
    async fn run(&self, channel: &DisplayChannel) -> BusStuck {
        let bus = &mut *self.bus.borrow_mut();
        // A display needs a moment after power-up before it listens.
        Timer::after(POWER_UP).await;
        loop {
            let Err(problem) = self.show(bus, channel).await;
            channel.found.set(false);
            match problem {
                Problem::Timeout => return BusStuck,
                Problem::Bus => log::warn!("no display answers at 0x{:02x}", self.config.borrow().address),
            }
            Timer::after(RETRY).await;
        }
    }
}

impl<B: I2c> Oled<B> {
    async fn show(&self, bus: &mut B, channel: &DisplayChannel) -> Result<core::convert::Infallible, Problem> {
        // These stay the same while it runs: see `matches`.
        let (address, controller, pages, setup) = {
            let config = self.config.borrow();
            (config.address, config.controller, config.height as usize / 8, setup(&config))
        };
        send_commands(bus, address, &setup).await?;
        log::info!("display found at 0x{address:02x}");
        channel.found.set(true);
        // What the display holds: unknown at first, so every page is sent.
        let mut shown: Option<Frame> = None;
        let mut lit = false;
        let mut brightness: Option<u8> = None;
        let mut frame = Frame::new();
        let mut set_up = Instant::now();
        loop {
            let screen = channel.screen.get();
            if lit && set_up.elapsed() >= REFRESH {
                // One that restarted is off, and is switched on again below.
                lit = is_on(bus, address).await;
                set_up = Instant::now();
            }
            draw(&self.config.borrow(), &screen, &channel.picture.borrow(), &mut frame);
            for page in 0..pages {
                if shown.as_ref().is_some_and(|shown| shown.0[page] == frame.0[page]) {
                    continue;
                }
                send_commands(bus, address, &go_to(controller, page as u8)).await?;
                // The display moves on to the next column by itself.
                for part in frame.0[page].chunks(CHUNK) {
                    let mut bytes = [PIXELS; CHUNK + 1];
                    bytes[1..].copy_from_slice(part);
                    transfer(bus.write(address, &bytes)).await?;
                }
            }
            shown = Some(frame.clone());
            if lit && brightness != Some(screen.brightness) {
                brightness = Some(screen.brightness);
                send_commands(bus, address, &[CONTRAST, screen.brightness]).await?;
            }
            // Dark while the keyboard sleeps: an OLED draws current for every
            // lit pixel, and pixels lit for long wear.
            if lit && !screen.on {
                send_commands(bus, address, &[DISPLAY_OFF]).await?;
                lit = false;
            } else if screen.on && !lit {
                // Together with its settings, in case it restarted since it
                // got them. Without them it would be on, but show nothing.
                let mut switch_on = setup.clone();
                switch_on.remove(0); // turning it off
                let _ = switch_on.extend_from_slice(&[CONTRAST, screen.brightness, DISPLAY_ON]);
                send_commands(bus, address, &switch_on).await?;
                (lit, brightness) = (true, Some(screen.brightness));
                // A restart lost the picture, too: send it again.
                shown = None;
            }
            Timer::after(FRAME).await;
            if shown.is_some() {
                // Woken by a change, or in time to ask whether it is still on.
                let _ = with_timeout(REFRESH, select(channel.changed.wait(), self.configured.wait())).await;
            }
        }
    }
}

async fn send_commands(bus: &mut impl I2c, address: u8, commands: &[u8]) -> Result<(), Problem> {
    let mut bytes: Vec<u8, 33> = Vec::new();
    let _ = bytes.push(COMMANDS);
    let _ = bytes.extend_from_slice(commands);
    transfer(bus.write(address, &bytes)).await
}

/// Whether the display is on, as far as it says. One that answers without a
/// status is left as it is: setting it up again each time would make it blink.
/// One that cannot be read counts as off.
async fn is_on(bus: &mut impl I2c, address: u8) -> bool {
    let mut status = [0u8];
    let answered = transfer(bus.read(address, &mut status)).await.is_ok();
    answered && (status[0] == NO_STATUS || status[0] & STATUS_OFF == 0)
}

enum Problem {
    /// Nothing acknowledged, or the bus reported an error.
    Bus,
    /// A transfer did not end within [`TRANSFER`].
    Timeout,
}

async fn transfer<E>(bus: impl Future<Output = Result<(), E>>) -> Result<(), Problem> {
    match with_timeout(TRANSFER, bus).await {
        Ok(done) => done.map_err(|_| Problem::Bus),
        Err(_) => Err(Problem::Timeout),
    }
}

#[cfg(test)]
mod tests {
    use embassy_futures::block_on;
    use embedded_hal_async::i2c::{
        ErrorKind,
        ErrorType,
        Operation,
    };
    use jmk_proto::{
        Pin,
        SpiPins,
    };

    use super::*;
    use crate::spi::{
        Mode,
        Spi,
    };

    /// A bus with a display that takes everything.
    #[derive(Clone, Copy)]
    struct Recorder<'a> {
        /// What it was sent.
        sent: &'a RefCell<std::vec::Vec<std::vec::Vec<u8>>>,
        /// What its status reads; `None` if it cannot be read.
        status: &'a Cell<Option<u8>>,
    }

    impl ErrorType for Recorder<'_> {
        type Error = ErrorKind;
    }

    impl I2c for Recorder<'_> {
        async fn transaction(&mut self, _: u8, operations: &mut [Operation<'_>]) -> Result<(), ErrorKind> {
            for operation in operations {
                match operation {
                    Operation::Write(bytes) => self.sent.borrow_mut().push(bytes.to_vec()),
                    Operation::Read(into) => into.fill(self.status.get().ok_or(ErrorKind::Other)?),
                }
            }
            Ok(())
        }
    }

    struct NoSpi;

    impl Spi for NoSpi {
        fn select(&mut self, _: bool) {}
        fn exchange(&mut self, _: u8) -> u8 {
            0
        }
    }

    impl PointerPort for Recorder<'_> {
        type SpiDevice = NoSpi;
        type I2c = Self;
        fn open_spi(&mut self, _: SpiPins, _: Mode) -> NoSpi {
            unreachable!("a display is on I2C")
        }
        fn open_i2c(&mut self, _: Pin, _: Pin) -> Option<Self> {
            Some(*self)
        }
    }

    #[test]
    fn a_display_is_set_up_once_and_drawn_again_after_a_change() {
        let (sent, status) = (RefCell::new(vec![]), Cell::new(Some(0x28)));
        let buses = Buses::new(Recorder { sent: &sent, status: &status });
        let config = DisplayConfig::new(2, 3);
        let Created::Device(display) = Oled::create(&config, &buses) else { panic!("not created") };
        let channel = DisplayChannel::default();
        let count = |kind: u8, command: Option<u8>| {
            let sent = sent.borrow();
            sent.iter().filter(|bytes| bytes[0] == kind && command.is_none_or(|command| bytes[1] == command)).count()
        };
        let lit = Screen { on: true, ..Screen::DARK };
        block_on(select(display.run(&channel), async {
            channel.set_screen(lit);
            Timer::after(POWER_UP + FRAME * 3).await;
            assert!(channel.found());
            assert_eq!(sent.borrow().iter().filter(|bytes| bytes.ends_with(&[DISPLAY_ON])).count(), 1);
            let drawn = count(PIXELS, None);

            // The same again is no change.
            channel.set_screen(lit);
            display.configure(&config, &channel);
            Timer::after(FRAME * 2).await;
            assert_eq!(count(PIXELS, None), drawn);

            display.configure(&DisplayConfig { widgets: 0, ..config.clone() }, &channel);
            Timer::after(FRAME * 2).await;
            assert!(count(PIXELS, None) > drawn);
            // The setup starts with this, and the screen stayed on.
            assert_eq!(count(COMMANDS, Some(DISPLAY_OFF)), 1);
        }));
    }

    #[test]
    fn a_display_is_set_up_again_unless_it_says_it_is_on() {
        let (sent, status) = (RefCell::new(vec![]), Cell::new(Some(0x28)));
        let buses = Buses::new(Recorder { sent: &sent, status: &status });
        let config = DisplayConfig::new(2, 3);
        let Created::Device(display) = Oled::create(&config, &buses) else { panic!("not created") };
        let channel = DisplayChannel::default();
        // Every setup sets the clock.
        let setups = || sent.borrow().iter().filter(|bytes| bytes.contains(&0xD5)).count();
        block_on(select(display.run(&channel), async {
            channel.set_screen(Screen { on: true, ..Screen::DARK });
            Timer::after(POWER_UP + REFRESH * 4).await;
            // At the start, and when it was switched on.
            assert_eq!(setups(), 2);
            let switched_on = |bytes: &std::vec::Vec<u8>| bytes[0] == COMMANDS && bytes.ends_with(&[DISPLAY_ON]);
            // Never without its settings.
            assert!(sent.borrow().iter().filter(|bytes| switched_on(bytes)).all(|bytes| bytes.contains(&0xD5)));

            // It does not say.
            status.set(Some(NO_STATUS));
            Timer::after(REFRESH * 2).await;
            assert_eq!(setups(), 2);

            // It restarted, and so it is off.
            status.set(Some(0x68));
            Timer::after(REFRESH * 2).await;
            let after_restart = setups();
            assert!(after_restart > 2);

            // One that cannot be read may be off.
            status.set(None);
            Timer::after(REFRESH * 2).await;
            assert!(setups() > after_restart);
        }));
    }
}
