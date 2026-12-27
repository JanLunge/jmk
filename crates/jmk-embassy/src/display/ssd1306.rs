//! The commands of the SSD1306 and the SH1106, which take nearly the same.
//!
//! As in their datasheets. Every transfer starts with a control byte: 0x00
//! for commands, 0x40 for pixels.

use heapless::Vec;
use jmk_proto::{
    DisplayConfig,
    DisplayController,
};

pub const COMMANDS: u8 = 0x00;
pub const PIXELS: u8 = 0x40;
pub const DISPLAY_OFF: u8 = 0xAE;
pub const DISPLAY_ON: u8 = 0xAF;
pub const CONTRAST: u8 = 0x81;
/// Set in the status, the one byte that can be read, while the display is
/// off. It is off after a restart.
pub const STATUS_OFF: u8 = 0b100_0000;
/// Read when nothing answers with a status: the data line stays high. Seen
/// next to a trackpad that was not set up.
pub const NO_STATUS: u8 = 0xFF;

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
