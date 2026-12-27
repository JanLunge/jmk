//! A small OLED display (SSD1306 or SH1106, 128 pixels wide) on I2C.
//!
//! What it shows is drawn by `jmk_device::display` from the keyboard's state,
//! which the main loop hands over through [`Wiring`]. This driver only sends
//! the picture: after a change, at most every [`FRAME`], and only the rows of
//! eight pixels (pages) that changed, a quarter of a page per transfer so
//! that a trackpad on the same bus never waits long. The key scan, which runs
//! beside this task, never waits for it.
//!
//! The commands are in [`ssd1306`].

pub mod ssd1306;

use core::future::Future;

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
};
use jmk_proto::{
    DisplayConfig,
    DisplayController,
};
use ssd1306::{
    go_to,
    setup,
    COMMANDS,
    CONTRAST,
    DISPLAY_OFF,
    DISPLAY_ON,
    PIXELS,
};

use crate::pointers::BusStuck;
use crate::wiring::Wiring;

/// Shortest time between two pictures: at most 20 a second.
const FRAME: Duration = Duration::from_millis(50);
/// How long to wait before trying a display that did not answer again.
const RETRY: Duration = Duration::from_secs(1);
/// How long a display gets after power-up before it is set up. One powered
/// through the cable between the halves can come up slower than its chip.
const POWER_UP: Duration = Duration::from_millis(500);
/// How often a display that is on is set up and sent its whole picture
/// again, unasked. A display that was not ready for its setup still answers
/// on the bus but shows nothing; nothing else would tell.
const REFRESH: Duration = Duration::from_secs(5);
/// Longest wait for one transfer, the bus's other users' turns included.
const TRANSFER: Duration = Duration::from_millis(100);

/// Columns sent in one transfer: 33 bytes, about 3 ms at 100 kHz, which a
/// trackpad on the same bus waits at most.
const CHUNK: usize = 32;

/// A display on its I2C bus, which it may share.
pub struct Oled<B> {
    bus: B,
    address: u8,
    controller: DisplayController,
    pages: usize,
    setup: Vec<u8, 32>,
}

impl<B: I2c> Oled<B> {
    pub fn new(bus: B, config: &DisplayConfig) -> Self {
        Self {
            bus,
            address: config.address,
            controller: config.controller,
            pages: config.height as usize / 8,
            setup: setup(config),
        }
    }

    /// Keep the display showing what `wiring` says. A display that does
    /// not answer is tried again every second. Ends only when a transfer
    /// does not end: retrying on that bus would not help.
    pub async fn run(&mut self, wiring: &Wiring) -> BusStuck {
        // A display needs a moment after power-up before it listens.
        Timer::after(POWER_UP).await;
        loop {
            let Err(problem) = self.show(wiring).await;
            wiring.set_display_found(false);
            match problem {
                Problem::Timeout => return BusStuck,
                Problem::Bus => log::warn!("no display answers at 0x{:02x}", self.address),
            }
            Timer::after(RETRY).await;
        }
    }

    async fn show(&mut self, wiring: &Wiring) -> Result<core::convert::Infallible, Problem> {
        let setup = self.setup.clone();
        self.commands(&setup).await?;
        log::info!("display found at 0x{:02x}", self.address);
        wiring.set_display_found(true);
        // What the display holds: unknown at first, so every page is sent.
        let mut shown: Option<Frame> = None;
        let mut lit = false;
        // The contrast the setup left it at differs by chip; set it once at least.
        let mut brightness: Option<u8> = None;
        let mut frame = Frame::new();
        let mut set_up = Instant::now();
        loop {
            let screen = wiring.screen();
            if lit && set_up.elapsed() >= REFRESH {
                // Everything but turning it off first, so that nothing flickers.
                let again = setup[1..].iter().copied().collect::<Vec<u8, 32>>();
                self.commands(&again).await?;
                (shown, brightness, lit) = (None, None, false);
                set_up = Instant::now();
            }
            wiring.with_display(|config, picture| draw(config, &screen, picture, &mut frame));
            for page in 0..self.pages {
                if shown.as_ref().is_some_and(|shown| shown.0[page] == frame.0[page]) {
                    continue;
                }
                self.commands(&go_to(self.controller, page as u8)).await?;
                // The display moves on to the next column by itself.
                for part in frame.0[page].chunks(CHUNK) {
                    let mut bytes = [PIXELS; CHUNK + 1];
                    bytes[1..].copy_from_slice(part);
                    transfer(self.bus.write(self.address, &bytes)).await?;
                }
            }
            shown = Some(frame.clone());
            if brightness != Some(screen.brightness) {
                brightness = Some(screen.brightness);
                self.commands(&[CONTRAST, screen.brightness]).await?;
            }
            // Dark while the keyboard sleeps: an OLED draws current for every
            // lit pixel, and pixels lit for long wear.
            if screen.on != lit {
                lit = screen.on;
                self.commands(&[if lit { DISPLAY_ON } else { DISPLAY_OFF }]).await?;
            }
            Timer::after(FRAME).await;
            // Woken by a change, or in time to set it up again.
            let _ = with_timeout(REFRESH, wiring.screen_changed()).await;
        }
    }

    async fn commands(&mut self, commands: &[u8]) -> Result<(), Problem> {
        let mut bytes: Vec<u8, 33> = Vec::new();
        let _ = bytes.push(COMMANDS);
        let _ = bytes.extend_from_slice(commands);
        transfer(self.bus.write(self.address, &bytes)).await
    }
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
