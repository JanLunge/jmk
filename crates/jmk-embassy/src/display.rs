//! A small OLED display (SSD1306 or SH1106, 128 pixels wide) on I2C.
//!
//! What it shows is drawn by `jmk_device::display` from the keyboard's state,
//! which the main loop hands over through [`Wiring`]. This driver only sends
//! the picture: after a change, at most every [`FRAME`], and only the rows of
//! eight pixels (pages) that changed, a quarter of a page per transfer so
//! that a trackpad on the same bus never waits long. The key scan, which runs
//! beside this task, never waits for it.
//!
//! Commands as in the SSD1306 and SH1106 datasheets. Every transfer starts
//! with a control byte: 0x00 for commands, 0x40 for pixels.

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
const COMMANDS: u8 = 0x00;
const PIXELS: u8 = 0x40;
const DISPLAY_OFF: u8 = 0xAE;
const DISPLAY_ON: u8 = 0xAF;
const CONTRAST: u8 = 0x81;

/// The commands that set the display up, dark; [`DISPLAY_ON`] follows once
/// it holds a picture.
pub fn setup(config: &DisplayConfig) -> Vec<u8, 32> {
    let rows = config.height.saturating_sub(1);
    // Turned round: columns and rows in the other order.
    let (columns, scan) = if config.flip { (0xA0, 0xC0) } else { (0xA1, 0xC8) };
    // How the rows are wired to the glass: in turn on a 128 by 32 SSD1306,
    // alternately on the larger ones.
    let pins = if config.height == 32 { 0x02 } else { 0x12 };
    #[rustfmt::skip]
    let commands: &[u8] = match config.controller {
        DisplayController::Ssd1306 => &[
            DISPLAY_OFF,
            0xD5, 0x80, // clock
            0xA8, rows, // rows in use
            0xD3, 0x00, // no vertical shift
            0x40,       // start at row 0
            0x8D, 0x14, // charge pump on
            0x20, 0x02, // page addressing, as the SH1106 has it
            columns,
            scan,
            0xDA, pins,
            CONTRAST, 0x8F,
            0xD9, 0xF1, // precharge
            0xDB, 0x40, // deselect level
            0x2E,       // no scrolling
            0xA4,       // show the memory
            0xA6,       // lit pixels are on
        ],
        DisplayController::Sh1106 => &[
            DISPLAY_OFF,
            0xD5, 0x80,
            0xA8, rows,
            0xD3, 0x00,
            0x40,
            0xAD, 0x8B, // its own charge pump on
            columns,
            scan,
            0xDA, pins,
            CONTRAST, 0x80,
            0xD9, 0x22,
            0xDB, 0x35,
            0xA4,
            0xA6,
        ],
    };
    Vec::from_slice(commands).unwrap_or_default()
}

/// The commands that point the display at the start of `page`. The SH1106
/// keeps 132 columns, and the glass shows those from 2 on.
pub fn go_to(controller: DisplayController, page: u8) -> [u8; 3] {
    let column = match controller {
        DisplayController::Ssd1306 => 0,
        DisplayController::Sh1106 => 2,
    };
    [0xB0 | page, column & 0x0F, 0x10 | column >> 4]
}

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_turned_display_scans_the_other_way() {
        let upright = setup(&DisplayConfig::new(2, 3));
        let turned = setup(&DisplayConfig { flip: true, ..DisplayConfig::new(2, 3) });
        assert!(upright.contains(&0xA1) && upright.contains(&0xC8));
        assert!(turned.contains(&0xA0) && turned.contains(&0xC0));
        assert_eq!(upright[0], DISPLAY_OFF);
    }

    #[test]
    fn the_rows_follow_the_height() {
        let short = setup(&DisplayConfig::new(2, 3));
        let tall = setup(&DisplayConfig { height: 64, ..DisplayConfig::new(2, 3) });
        let after = |commands: &[u8], command: u8| commands[commands.iter().position(|c| *c == command).unwrap() + 1];
        assert_eq!((after(&short, 0xA8), after(&short, 0xDA)), (31, 0x02));
        assert_eq!((after(&tall, 0xA8), after(&tall, 0xDA)), (63, 0x12));
    }

    #[test]
    fn an_sh1106_starts_two_columns_in() {
        assert_eq!(go_to(DisplayController::Ssd1306, 3), [0xB3, 0x00, 0x10]);
        assert_eq!(go_to(DisplayController::Sh1106, 7), [0xB7, 0x02, 0x10]);
    }
}
