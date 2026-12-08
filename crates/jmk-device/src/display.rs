//! What an OLED display shows, drawn into a picture of its pixels.
//!
//! The firmware draws a few widgets the user picks in the app (see
//! [`DisplayConfig::widgets`]); nothing is compiled in per keyboard. The
//! port sends the picture to the display; see `jmk_embassy::display`. It is
//! drawn here, apart from any chip, so that it can be tested on a computer
//! and shown by the app as the keyboard would show it.

use core::fmt::Write;

use heapless::String;
use jmk_proto::{
    DisplayConfig,
    DisplayLook,
    DisplayPicture,
    MAX_DISPLAY_NAME,
};
use serde::{
    Deserialize,
    Serialize,
};

/// Pixels across every display the firmware drives.
pub const WIDTH: usize = 128;
/// Rows of eight pixels (pages) on the tallest one.
pub const MAX_PAGES: usize = 8;

/// What the display has to show; a new picture is drawn when it changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Screen {
    /// Off while the computer sleeps or no key was touched for the
    /// display's or the board's sleep time, which spares the battery and the
    /// pixels.
    pub on: bool,
    /// How bright lit pixels are now, 0 to 255 (the controller's
    /// contrast): [`DisplayLook::brightness`], or a quarter of it once dimmed.
    #[serde(default = "full")]
    pub brightness: u8,
    /// [`DisplayLook::text_size`].
    #[serde(default = "usual_size")]
    pub text_size: u8,
    /// [`DisplayLook::portrait`].
    #[serde(default)]
    pub portrait: bool,
    /// The picture shows in place of the widgets, now
    /// ([`DisplayLook::picture_after_s`]).
    #[serde(default)]
    pub picture: bool,
    /// The highest active layer.
    pub layer: u8,
    /// The modifiers held, as in a keyboard report.
    pub mods: u8,
    pub caps_lock: bool,
    /// On a split: whether this is the first half (left), and whether the
    /// other half is connected.
    pub half: Option<Half>,
}

impl Default for Screen {
    fn default() -> Self {
        Self::DARK
    }
}

impl Screen {
    /// Off, at the usual look, before the keyboard says anything.
    pub const DARK: Self = Self {
        on: false,
        brightness: DisplayLook::DEFAULT.brightness,
        text_size: DisplayLook::DEFAULT.text_size,
        portrait: false,
        picture: false,
        layer: 0,
        mods: 0,
        caps_lock: false,
        half: None,
    };
}

fn full() -> u8 {
    DisplayLook::DEFAULT.brightness
}

fn usual_size() -> u8 {
    DisplayLook::DEFAULT.text_size
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Half {
    pub first: bool,
    pub connected: bool,
}

/// The pixels of a display as the controller keeps them: page after page,
/// each a row of [`WIDTH`] bytes, each byte a column of eight pixels with the
/// top one in bit 0. Only as many pages as the display has are used.
#[derive(Clone, PartialEq, Eq)]
pub struct Frame(pub [[u8; WIDTH]; MAX_PAGES]);

impl Default for Frame {
    fn default() -> Self {
        Self::new()
    }
}

impl Frame {
    pub const fn new() -> Self {
        Frame([[0; WIDTH]; MAX_PAGES])
    }

    pub fn clear(&mut self) {
        self.0 = [[0; WIDTH]; MAX_PAGES];
    }

    /// Whether the pixel at `x`, `y` is lit.
    pub fn get(&self, x: usize, y: usize) -> bool {
        x < WIDTH && y < MAX_PAGES * 8 && self.0[y / 8][x] >> (y % 8) & 1 != 0
    }

    fn set(&mut self, x: isize, y: isize, on: bool) {
        let (Ok(x), Ok(y)) = (usize::try_from(x), usize::try_from(y)) else { return };
        if x < WIDTH && y < MAX_PAGES * 8 {
            let bit = 1 << (y % 8);
            if on {
                self.0[y / 8][x] |= bit;
            } else {
                self.0[y / 8][x] &= !bit;
            }
        }
    }

    /// Write `text` as [`Canvas::text`] does, the display lying wide.
    #[cfg(test)]
    fn text(&mut self, x: isize, y: isize, text: &str, scale: isize, inverted: bool) -> isize {
        Canvas { frame: self, portrait: false, width: WIDTH as isize, height: (MAX_PAGES * 8) as isize }
            .text(x, y, text, scale, inverted)
    }
}

/// A frame as the widgets are laid out on it: lying wide, or turned a
/// quarter round for a display mounted upright, when it is as wide as the
/// display is high and 128 pixels high.
struct Canvas<'a> {
    frame: &'a mut Frame,
    portrait: bool,
    width: isize,
    height: isize,
}

impl Canvas<'_> {
    fn set(&mut self, x: isize, y: isize, on: bool) {
        if x < 0 || y < 0 || x >= self.width || y >= self.height {
            return;
        }
        if self.portrait {
            // The top of the column is the display's right-hand end.
            self.frame.set(WIDTH as isize - 1 - y, x, on);
        } else {
            self.frame.set(x, y, on);
        }
    }

    /// Write `text` with the top left corner of its first letter at `x`,
    /// `y`, each pixel of the font `scale` pixels square. Inverted, the
    /// letters are dark on a lit box one pixel larger all round. Returns
    /// where the next character would start.
    fn text(&mut self, x: isize, y: isize, text: &str, scale: isize, inverted: bool) -> isize {
        if inverted {
            for bx in x - 1..x + text_width(text, scale) + 1 {
                for by in y - 1..y + 7 * scale + 1 {
                    self.set(bx, by, true);
                }
            }
        }
        let mut x = x;
        for c in text.chars() {
            for (column, bits) in (0..).zip(glyph(c)) {
                for row in 0..7 {
                    if bits >> row & 1 == 0 {
                        continue;
                    }
                    for dx in 0..scale {
                        for dy in 0..scale {
                            self.set(x + column * scale + dx, y + row * scale + dy, !inverted);
                        }
                    }
                }
            }
            x += 6 * scale;
        }
        x
    }

    /// Draw `picture` in the middle.
    fn picture(&mut self, picture: &DisplayPicture) {
        let left = (self.width - picture.width as isize) / 2;
        let top = (self.height - picture.height as isize) / 2;
        for y in 0..picture.height as usize {
            for x in 0..picture.width as usize {
                if picture.get(x, y) {
                    self.set(left + x as isize, top + y as isize, true);
                }
            }
        }
    }
}

/// Pixels across `text` takes, without the gap after the last character.
fn text_width(text: &str, scale: isize) -> isize {
    (text.chars().count() as isize * 6 - 1).max(0) * scale
}

/// The largest size up to `wanted` that `text` fits across `width` at; 0 if
/// it does not fit even at the font's own size.
fn fitting(text: &str, wanted: u8, width: isize) -> isize {
    let mut scale = wanted.clamp(1, 3) as isize;
    while scale > 0 && text_width(text, scale) > width {
        scale -= 1;
    }
    scale
}

/// Draw what `screen` says, with the widgets `config` turns on, into
/// `frame`; or `picture` in their place while [`Screen::picture`] says so.
///
/// Lying wide, from the top: the layer's name in large letters (see
/// [`DisplayLook::text_size`]), then Caps Lock on the left and the half on
/// the right, then the modifiers held. Upright ([`Screen::portrait`]) each
/// has lines of its own, the name broken over lines when it is too long. A
/// widget that is off leaves its line out and the lines below move up.
pub fn draw(config: &DisplayConfig, screen: &Screen, picture: &DisplayPicture, frame: &mut Frame) {
    frame.clear();
    if !screen.on {
        return;
    }
    let high = config.height as isize;
    let mut canvas = if screen.portrait {
        Canvas { frame, portrait: true, width: high, height: WIDTH as isize }
    } else {
        Canvas { frame, portrait: false, width: WIDTH as isize, height: high }
    };
    if screen.picture && !picture.is_empty() {
        canvas.picture(picture);
        return;
    }
    let has = |widget: u8| config.widgets & widget != 0;
    let mut name: String<{ MAX_DISPLAY_NAME + 6 }> = String::new();
    match config.layer_names.get(screen.layer as usize).filter(|name| !name.is_empty()) {
        Some(given) => {
            let _ = name.push_str(given);
        }
        None => {
            let _ = write!(name, "Layer {}", screen.layer);
        }
    }
    let caps = has(DisplayConfig::CAPS) && screen.caps_lock;
    let half = screen.half.filter(|_| has(DisplayConfig::HALF));
    // Left and right hand together, in a report's order.
    let held = screen.mods | screen.mods >> 4;
    let mods = ["CTRL", "SHFT", "ALT", "GUI"].into_iter().enumerate().filter(move |(bit, _)| held >> bit & 1 != 0);
    if screen.portrait {
        let mut y = 2;
        if has(DisplayConfig::LAYER) {
            match fitting(&name, screen.text_size, high) {
                0 => {
                    // At the font's own size, as many letters to a line as fit.
                    let per_line = ((high + 1) / 6).max(1) as usize;
                    let mut rest = name.as_str();
                    while !rest.is_empty() {
                        let cut = rest.char_indices().nth(per_line).map_or(rest.len(), |(at, _)| at);
                        canvas.text(0, y, &rest[..cut], 1, false);
                        rest = &rest[cut..];
                        y += 9;
                    }
                }
                scale => {
                    canvas.text(0, y, &name, scale, false);
                    y += 7 * scale + 2;
                }
            }
            y += 6;
        }
        if has(DisplayConfig::CAPS) {
            if caps {
                canvas.text(1, y, "CAPS", 1, true);
            }
            y += 11;
        }
        if let Some(half) = half {
            // The word alone; lit from behind while the other half is away.
            canvas.text(1, y, if half.first { "LEFT" } else { "RIGHT" }, 1, !half.connected);
            y += 11;
        }
        if has(DisplayConfig::MODS) {
            for (_, mod_name) in mods {
                canvas.text(1, y, mod_name, 1, true);
                y += 10;
            }
        }
        return;
    }
    let tall = high >= 64;
    // Where the next line starts, and the room each kind takes.
    let (mut y, gap, small) = if tall { (4, 8, 14) } else { (0, 2, 9) };
    if has(DisplayConfig::LAYER) {
        // The size asked for, or the largest the name fits at.
        let scale = fitting(&name, screen.text_size, WIDTH as isize).max(1);
        canvas.text(0, y, &name, scale, false);
        y += 7 * scale + gap;
    } else {
        // Room above for the box of a lit word.
        y += 1;
    }
    if has(DisplayConfig::CAPS) || half.is_some() {
        if caps {
            canvas.text(1, y, "CAPS", 1, true);
        }
        if let Some(half) = half {
            let side = if half.first { "LEFT" } else { "RIGHT" };
            let link = if half.connected { "+" } else { "alone" };
            let mut text: String<12> = String::new();
            let _ = write!(text, "{side} {link}");
            canvas.text(WIDTH as isize - text_width(&text, 1), y, &text, 1, false);
        }
        y += small;
    }
    if has(DisplayConfig::MODS) {
        let mut x = 1;
        for (_, mod_name) in mods {
            x = canvas.text(x, y, mod_name, 1, true) + 3;
        }
    }
}

/// The 5 by 7 picture of a printable ASCII character, a column per byte with
/// the top pixel in bit 0; "?" for any other.
fn glyph(c: char) -> &'static [u8; 5] {
    let index = match c {
        ' '..='~' => c as usize - ' ' as usize,
        _ => '?' as usize - ' ' as usize,
    };
    &FONT[index]
}

/// The classic 5 by 7 font of small displays, from space to tilde.
const FONT: [[u8; 5]; 95] = [
    [0x00, 0x00, 0x00, 0x00, 0x00], // space
    [0x00, 0x00, 0x5F, 0x00, 0x00], // !
    [0x00, 0x07, 0x00, 0x07, 0x00], // "
    [0x14, 0x7F, 0x14, 0x7F, 0x14], // #
    [0x24, 0x2A, 0x7F, 0x2A, 0x12], // $
    [0x23, 0x13, 0x08, 0x64, 0x62], // %
    [0x36, 0x49, 0x55, 0x22, 0x50], // &
    [0x00, 0x05, 0x03, 0x00, 0x00], // '
    [0x00, 0x1C, 0x22, 0x41, 0x00], // (
    [0x00, 0x41, 0x22, 0x1C, 0x00], // )
    [0x08, 0x2A, 0x1C, 0x2A, 0x08], // *
    [0x08, 0x08, 0x3E, 0x08, 0x08], // +
    [0x00, 0x50, 0x30, 0x00, 0x00], // ,
    [0x08, 0x08, 0x08, 0x08, 0x08], // -
    [0x00, 0x60, 0x60, 0x00, 0x00], // .
    [0x20, 0x10, 0x08, 0x04, 0x02], // /
    [0x3E, 0x51, 0x49, 0x45, 0x3E], // 0
    [0x00, 0x42, 0x7F, 0x40, 0x00], // 1
    [0x42, 0x61, 0x51, 0x49, 0x46], // 2
    [0x21, 0x41, 0x45, 0x4B, 0x31], // 3
    [0x18, 0x14, 0x12, 0x7F, 0x10], // 4
    [0x27, 0x45, 0x45, 0x45, 0x39], // 5
    [0x3C, 0x4A, 0x49, 0x49, 0x30], // 6
    [0x01, 0x71, 0x09, 0x05, 0x03], // 7
    [0x36, 0x49, 0x49, 0x49, 0x36], // 8
    [0x06, 0x49, 0x49, 0x29, 0x1E], // 9
    [0x00, 0x36, 0x36, 0x00, 0x00], // :
    [0x00, 0x56, 0x36, 0x00, 0x00], // ;
    [0x08, 0x14, 0x22, 0x41, 0x00], // <
    [0x14, 0x14, 0x14, 0x14, 0x14], // =
    [0x00, 0x41, 0x22, 0x14, 0x08], // >
    [0x02, 0x01, 0x51, 0x09, 0x06], // ?
    [0x32, 0x49, 0x79, 0x41, 0x3E], // @
    [0x7E, 0x11, 0x11, 0x11, 0x7E], // A
    [0x7F, 0x49, 0x49, 0x49, 0x36], // B
    [0x3E, 0x41, 0x41, 0x41, 0x22], // C
    [0x7F, 0x41, 0x41, 0x22, 0x1C], // D
    [0x7F, 0x49, 0x49, 0x49, 0x41], // E
    [0x7F, 0x09, 0x09, 0x09, 0x01], // F
    [0x3E, 0x41, 0x49, 0x49, 0x7A], // G
    [0x7F, 0x08, 0x08, 0x08, 0x7F], // H
    [0x00, 0x41, 0x7F, 0x41, 0x00], // I
    [0x20, 0x40, 0x41, 0x3F, 0x01], // J
    [0x7F, 0x08, 0x14, 0x22, 0x41], // K
    [0x7F, 0x40, 0x40, 0x40, 0x40], // L
    [0x7F, 0x02, 0x0C, 0x02, 0x7F], // M
    [0x7F, 0x04, 0x08, 0x10, 0x7F], // N
    [0x3E, 0x41, 0x41, 0x41, 0x3E], // O
    [0x7F, 0x09, 0x09, 0x09, 0x06], // P
    [0x3E, 0x41, 0x51, 0x21, 0x5E], // Q
    [0x7F, 0x09, 0x19, 0x29, 0x46], // R
    [0x46, 0x49, 0x49, 0x49, 0x31], // S
    [0x01, 0x01, 0x7F, 0x01, 0x01], // T
    [0x3F, 0x40, 0x40, 0x40, 0x3F], // U
    [0x1F, 0x20, 0x40, 0x20, 0x1F], // V
    [0x3F, 0x40, 0x38, 0x40, 0x3F], // W
    [0x63, 0x14, 0x08, 0x14, 0x63], // X
    [0x07, 0x08, 0x70, 0x08, 0x07], // Y
    [0x61, 0x51, 0x49, 0x45, 0x43], // Z
    [0x00, 0x7F, 0x41, 0x41, 0x00], // [
    [0x02, 0x04, 0x08, 0x10, 0x20], // backslash
    [0x00, 0x41, 0x41, 0x7F, 0x00], // ]
    [0x04, 0x02, 0x01, 0x02, 0x04], // ^
    [0x40, 0x40, 0x40, 0x40, 0x40], // _
    [0x00, 0x01, 0x02, 0x04, 0x00], // `
    [0x20, 0x54, 0x54, 0x54, 0x78], // a
    [0x7F, 0x48, 0x44, 0x44, 0x38], // b
    [0x38, 0x44, 0x44, 0x44, 0x20], // c
    [0x38, 0x44, 0x44, 0x48, 0x7F], // d
    [0x38, 0x54, 0x54, 0x54, 0x18], // e
    [0x08, 0x7E, 0x09, 0x01, 0x02], // f
    [0x0C, 0x52, 0x52, 0x52, 0x3E], // g
    [0x7F, 0x08, 0x04, 0x04, 0x78], // h
    [0x00, 0x44, 0x7D, 0x40, 0x00], // i
    [0x20, 0x40, 0x44, 0x3D, 0x00], // j
    [0x7F, 0x10, 0x28, 0x44, 0x00], // k
    [0x00, 0x41, 0x7F, 0x40, 0x00], // l
    [0x7C, 0x04, 0x18, 0x04, 0x78], // m
    [0x7C, 0x08, 0x04, 0x04, 0x78], // n
    [0x38, 0x44, 0x44, 0x44, 0x38], // o
    [0x7C, 0x14, 0x14, 0x14, 0x08], // p
    [0x08, 0x14, 0x14, 0x18, 0x7C], // q
    [0x7C, 0x08, 0x04, 0x04, 0x08], // r
    [0x48, 0x54, 0x54, 0x54, 0x20], // s
    [0x04, 0x3F, 0x44, 0x40, 0x20], // t
    [0x3C, 0x40, 0x40, 0x20, 0x7C], // u
    [0x1C, 0x20, 0x40, 0x20, 0x1C], // v
    [0x3C, 0x40, 0x30, 0x40, 0x3C], // w
    [0x44, 0x28, 0x10, 0x28, 0x44], // x
    [0x0C, 0x50, 0x50, 0x50, 0x3C], // y
    [0x44, 0x64, 0x54, 0x4C, 0x44], // z
    [0x00, 0x08, 0x36, 0x41, 0x00], // {
    [0x00, 0x00, 0x7F, 0x00, 0x00], // |
    [0x00, 0x41, 0x36, 0x08, 0x00], // }
    [0x08, 0x04, 0x08, 0x10, 0x08], // ~
];

#[cfg(test)]
mod tests {
    extern crate std;
    use std::string::String as Text;
    use std::vec::Vec as List;

    use jmk_proto::Vec;

    use super::*;

    /// The lit pixels of the top `height` rows, as rows of '#' and '.',
    /// cut at the last column that has any.
    fn picture(frame: &Frame, height: usize) -> List<Text> {
        let right = (0..WIDTH).rev().find(|x| (0..height).any(|y| frame.get(*x, y))).map_or(0, |x| x + 1);
        (0..height).map(|y| (0..right).map(|x| if frame.get(x, y) { '#' } else { '.' }).collect()).collect()
    }

    fn display(widgets: u8) -> DisplayConfig {
        DisplayConfig { widgets, ..DisplayConfig::new(2, 3) }
    }

    fn on() -> Screen {
        Screen { on: true, ..Screen::default() }
    }

    #[test]
    fn a_layer_without_a_name_shows_its_number() {
        let mut frame = Frame::new();
        draw(&display(DisplayConfig::LAYER), &Screen { layer: 1, ..on() }, &DisplayPicture::NONE, &mut frame);
        let rows = picture(&frame, 16);
        // Twice the font's size: 14 rows, and "Layer 1" is seven letters of
        // twelve pixels less the gap after the last.
        assert!(rows[13].starts_with("##########.."), "the foot of the L: {}", rows[13]);
        assert_eq!(rows[14].trim_end_matches('.'), "");
        assert_eq!(rows[0].len(), 7 * 12 - 2 - 2);
    }

    #[test]
    fn a_named_layer_shows_its_name() {
        let names: Vec<_, 8> = ["Base", "Nav"].into_iter().map(|name| name.try_into().unwrap()).collect();
        let config = DisplayConfig { layer_names: names, ..display(DisplayConfig::LAYER) };
        let mut frame = Frame::new();
        draw(&config, &Screen { layer: 1, ..on() }, &DisplayPicture::NONE, &mut frame);
        let mut alone = Frame::new();
        alone.text(0, 0, "Nav", 2, false);
        assert!(frame == alone);
    }

    #[test]
    fn the_layers_name_takes_the_size_asked_for_while_it_fits() {
        let names: Vec<_, 8> = ["Base", "Navigation"].into_iter().map(|name| name.try_into().unwrap()).collect();
        let config = DisplayConfig { layer_names: names, ..display(DisplayConfig::LAYER) };
        let drawn = |layer, text_size| {
            let mut frame = Frame::new();
            draw(&config, &Screen { layer, text_size, ..on() }, &DisplayPicture::NONE, &mut frame);
            frame
        };
        let alone = |text: &str, scale| {
            let mut frame = Frame::new();
            frame.text(0, 0, text, scale, false);
            frame
        };
        assert!(drawn(0, 1) == alone("Base", 1));
        assert!(drawn(0, 3) == alone("Base", 3));
        // Ten letters are 177 pixels at three times the size: too wide, so twice.
        assert!(drawn(1, 3) == alone("Navigation", 2));
    }

    #[test]
    fn upright_the_widgets_stack_in_a_column() {
        let names: Vec<_, 8> = ["Base", "Navigation"].into_iter().map(|name| name.try_into().unwrap()).collect();
        let config = DisplayConfig { layer_names: names, ..display(DisplayConfig::ALL_WIDGETS) };
        let upright = |layer, mods| {
            let mut frame = Frame::new();
            let screen = Screen {
                layer,
                mods,
                portrait: true,
                caps_lock: true,
                half: Some(Half { first: true, connected: false }),
                ..on()
            };
            draw(&config, &screen, &DisplayPicture::NONE, &mut frame);
            frame
        };
        // The same drawn wide and turned a quarter round by hand: the column's
        // top is the display's right-hand end.
        let column = |frame: &Frame| -> List<Text> {
            (0..WIDTH).map(|y| (0..32).map(|x| if frame.get(WIDTH - 1 - y, x) { '#' } else { '.' }).collect()).collect()
        };
        let base = column(&upright(0, 0));
        // "Base" fits at twice the size across 32 pixels? No: 46 pixels. At the
        // font's own size: 23.
        assert!(base[2].starts_with("####.."), "the top of the B: {}", base[2]);
        assert!(base.iter().all(|row| row.len() == 32));
        // "Navigation" breaks after five letters.
        let navigation = column(&upright(1, 0));
        assert_ne!(navigation[11].trim_end_matches('.'), "", "a second line of the name");
        // The modifiers held come one under the other at the bottom.
        let held = column(&upright(0, 0x01 | 0x08));
        let lit = |rows: &List<Text>| rows.iter().filter(|row| row.contains('#')).count();
        assert!(lit(&held) > lit(&base) + 14);
    }

    #[test]
    fn a_picture_shows_in_place_of_the_widgets_in_the_middle() {
        // Two by two, lit on the diagonal.
        let picture = DisplayPicture { width: 2, height: 2, bits: [0x80, 0x40].into_iter().collect() };
        let mut frame = Frame::new();
        draw(
            &display(DisplayConfig::ALL_WIDGETS),
            &Screen { picture: true, caps_lock: true, ..on() },
            &picture,
            &mut frame,
        );
        let lit: List<(usize, usize)> =
            (0..WIDTH).flat_map(|x| (0..32).map(move |y| (x, y))).filter(|(x, y)| frame.get(*x, *y)).collect();
        assert_eq!(lit, [(63, 15), (64, 16)]);
        // Without a picture the widgets show after all.
        draw(
            &display(DisplayConfig::CAPS),
            &Screen { picture: true, caps_lock: true, ..on() },
            &DisplayPicture::NONE,
            &mut frame,
        );
        assert!(frame.get(1, 1));
    }

    #[test]
    fn caps_lock_and_the_half_share_a_line() {
        let mut frame = Frame::new();
        let screen = Screen { caps_lock: true, half: Some(Half { first: false, connected: true }), ..on() };
        draw(&display(DisplayConfig::CAPS | DisplayConfig::HALF), &screen, &DisplayPicture::NONE, &mut frame);
        assert_eq!(picture(&frame, 9), PICTURE);
    }

    /// "CAPS" lit from behind on the left, "RIGHT +" on the right.
    const PICTURE: [&str; 9] = [
        "#########################.......................................................................................................",
        "##...###...##....###....#..............................................................####...###...###..#...#.#####............",
        "#.###.#.###.#.###.#.#####..............................................................#...#...#...#...#.#...#...#...........#..",
        "#.#####.###.#.###.#.#####..............................................................#...#...#...#.....#...#...#...........#..",
        "#.#####.###.#....###...##..............................................................####....#...#.###.#####...#.........#####",
        "#.#####.....#.#########.#..............................................................#.#.....#...#...#.#...#...#...........#..",
        "#.###.#.###.#.#########.#..............................................................#..#....#...#...#.#...#...#...........#..",
        "##...##.###.#.#####....##..............................................................#...#..###...####.#...#...#..............",
        "#########################.......................................................................................................",
    ];

    #[test]
    fn held_modifiers_show_left_and_right_alike() {
        let mut frame = Frame::new();
        // Left Shift and right GUI.
        draw(&display(DisplayConfig::MODS), &Screen { mods: 0x02 | 0x80, ..on() }, &DisplayPicture::NONE, &mut frame);
        let mut expected = Frame::new();
        let x = expected.text(1, 1, "SHFT", 1, true) + 3;
        expected.text(x, 1, "GUI", 1, true);
        assert!(frame == expected);
    }

    #[test]
    fn a_display_that_is_off_is_dark() {
        let mut frame = Frame::new();
        draw(
            &display(DisplayConfig::ALL_WIDGETS),
            &Screen { caps_lock: true, ..Screen::default() },
            &DisplayPicture::NONE,
            &mut frame,
        );
        assert!(frame == Frame::new());
    }

    #[test]
    fn widgets_that_are_off_leave_their_line_out() {
        let mut frame = Frame::new();
        draw(
            &display(DisplayConfig::LAYER | DisplayConfig::MODS),
            &Screen { mods: 1, ..on() },
            &DisplayPicture::NONE,
            &mut frame,
        );
        // The modifiers come right below the layer on a short display, on
        // the line where Caps Lock would be.
        let mut expected = Frame::new();
        expected.text(0, 0, "Layer 0", 2, false);
        expected.text(1, 16, "CTRL", 1, true);
        assert!(frame == expected);
    }
}
