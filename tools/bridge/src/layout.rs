//! Text to key presses for the keyboard layout the target computer uses.
//!
//! The bridge types HID usages, which name key positions, not characters:
//! the target's layout decides what a position types. So to type "z" on a
//! computer set to German, the key in the position of the US "y" has to be
//! pressed. Each layout here is the table of what the target types for a
//! key and modifiers, read backwards.

use std::collections::HashMap;

/// Modifier bits of the boot report's first byte.
pub const CTRL: u8 = 0x01;
pub const SHIFT: u8 = 0x02;
pub const ALT: u8 = 0x04;
pub const GUI: u8 = 0x08;
/// Right Alt, which German and most other European layouts on Windows take
/// as AltGr.
pub const ALTGR: u8 = 0x40;

/// One key press with modifiers held around it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stroke {
    pub mods: u8,
    pub key: u8,
}

const fn s(mods: u8, key: u8) -> Stroke {
    Stroke { mods, key }
}

// HID usages of the keys used below, by their US labels.
pub const ENTER: u8 = 0x28;
pub const ESCAPE: u8 = 0x29;
pub const BACKSPACE: u8 = 0x2A;
pub const TAB: u8 = 0x2B;
pub const SPACE: u8 = 0x2C;
pub const MINUS: u8 = 0x2D;
pub const EQUAL: u8 = 0x2E;
pub const LEFT_BRACKET: u8 = 0x2F;
pub const RIGHT_BRACKET: u8 = 0x30;
pub const BACKSLASH: u8 = 0x31;
/// The key left of Enter on ISO keyboards ("#" on German ones).
pub const NON_US_HASH: u8 = 0x32;
pub const SEMICOLON: u8 = 0x33;
pub const QUOTE: u8 = 0x34;
pub const GRAVE: u8 = 0x35;
pub const COMMA: u8 = 0x36;
pub const PERIOD: u8 = 0x37;
pub const SLASH: u8 = 0x38;
pub const CAPS_LOCK: u8 = 0x39;
pub const NUM_LOCK: u8 = 0x53;
/// The key left of Z on ISO keyboards ("<" on German ones).
pub const NON_US_BACKSLASH: u8 = 0x64;

/// The usage of a letter key by its US label.
pub const fn letter(c: u8) -> u8 {
    0x04 + (c - b'a')
}

/// The usage of a digit key on the top row.
pub const fn digit(d: u8) -> u8 {
    if d == 0 {
        0x27
    } else {
        0x1E + d - 1
    }
}

/// Keypad digits, for Alt codes.
pub const fn keypad_digit(d: u8) -> u8 {
    if d == 0 {
        0x62
    } else {
        0x59 + d - 1
    }
}

pub struct Layout {
    pub name: &'static str,
    pub description: &'static str,
    table: HashMap<char, Vec<Stroke>>,
}

impl Layout {
    /// The key presses that type `c`, or None if this layout cannot.
    pub fn strokes(&self, c: char) -> Option<&[Stroke]> {
        self.table.get(&c).map(Vec::as_slice)
    }

    /// The key a letter or digit is on, for shortcuts such as ctrl+z.
    pub fn key_of(&self, c: char) -> Option<u8> {
        match self.strokes(c)? {
            [Stroke { mods: 0, key }] => Some(*key),
            _ => None,
        }
    }
}

pub fn names() -> &'static [&'static str] {
    &["de-win", "us"]
}

pub fn by_name(name: &str) -> Option<Layout> {
    match name {
        "de-win" | "de" | "de-DE" => Some(german_windows()),
        "us" | "en-US" => Some(us()),
        _ => None,
    }
}

/// Entries both layouts share: letters (apart from Y and Z), digits,
/// whitespace.
fn common() -> HashMap<char, Vec<Stroke>> {
    let mut table = HashMap::new();
    for c in b'a'..=b'z' {
        table.insert(c as char, vec![s(0, letter(c))]);
        table.insert(c.to_ascii_uppercase() as char, vec![s(SHIFT, letter(c))]);
    }
    for d in 0..=9u8 {
        table.insert((b'0' + d) as char, vec![s(0, digit(d))]);
    }
    table.insert('\n', vec![s(0, ENTER)]);
    table.insert('\t', vec![s(0, TAB)]);
    table.insert(' ', vec![s(0, SPACE)]);
    table
}

/// US English (QWERTY), as on Windows, macOS and Linux.
pub fn us() -> Layout {
    let mut table = common();
    let keys: &[(char, u8, u8)] = &[
        ('!', SHIFT, digit(1)),
        ('@', SHIFT, digit(2)),
        ('#', SHIFT, digit(3)),
        ('$', SHIFT, digit(4)),
        ('%', SHIFT, digit(5)),
        ('^', SHIFT, digit(6)),
        ('&', SHIFT, digit(7)),
        ('*', SHIFT, digit(8)),
        ('(', SHIFT, digit(9)),
        (')', SHIFT, digit(0)),
        ('-', 0, MINUS),
        ('_', SHIFT, MINUS),
        ('=', 0, EQUAL),
        ('+', SHIFT, EQUAL),
        ('[', 0, LEFT_BRACKET),
        ('{', SHIFT, LEFT_BRACKET),
        (']', 0, RIGHT_BRACKET),
        ('}', SHIFT, RIGHT_BRACKET),
        ('\\', 0, BACKSLASH),
        ('|', SHIFT, BACKSLASH),
        (';', 0, SEMICOLON),
        (':', SHIFT, SEMICOLON),
        ('\'', 0, QUOTE),
        ('"', SHIFT, QUOTE),
        ('`', 0, GRAVE),
        ('~', SHIFT, GRAVE),
        (',', 0, COMMA),
        ('<', SHIFT, COMMA),
        ('.', 0, PERIOD),
        ('>', SHIFT, PERIOD),
        ('/', 0, SLASH),
        ('?', SHIFT, SLASH),
    ];
    for &(c, mods, key) in keys {
        table.insert(c, vec![s(mods, key)]);
    }
    Layout { name: "us", description: "US English (QWERTY)", table }
}

/// German (Germany) as Windows has it (KBDGR): QWERTZ, AltGr for @ € { } [
/// ] \ ~ |, and dead keys for ^ ´ `, which type themselves when followed by
/// a space and accented vowels when followed by one.
pub fn german_windows() -> Layout {
    let mut table = common();
    // Y and Z swap places.
    table.insert('z', vec![s(0, letter(b'y'))]);
    table.insert('Z', vec![s(SHIFT, letter(b'y'))]);
    table.insert('y', vec![s(0, letter(b'z'))]);
    table.insert('Y', vec![s(SHIFT, letter(b'z'))]);
    let keys: &[(char, u8, u8)] = &[
        ('!', SHIFT, digit(1)),
        ('"', SHIFT, digit(2)),
        ('§', SHIFT, digit(3)),
        ('$', SHIFT, digit(4)),
        ('%', SHIFT, digit(5)),
        ('&', SHIFT, digit(6)),
        ('/', SHIFT, digit(7)),
        ('(', SHIFT, digit(8)),
        (')', SHIFT, digit(9)),
        ('=', SHIFT, digit(0)),
        ('²', ALTGR, digit(2)),
        ('³', ALTGR, digit(3)),
        ('{', ALTGR, digit(7)),
        ('[', ALTGR, digit(8)),
        (']', ALTGR, digit(9)),
        ('}', ALTGR, digit(0)),
        ('ß', 0, MINUS),
        ('?', SHIFT, MINUS),
        ('\\', ALTGR, MINUS),
        ('ü', 0, LEFT_BRACKET),
        ('Ü', SHIFT, LEFT_BRACKET),
        ('+', 0, RIGHT_BRACKET),
        ('*', SHIFT, RIGHT_BRACKET),
        ('~', ALTGR, RIGHT_BRACKET),
        ('ö', 0, SEMICOLON),
        ('Ö', SHIFT, SEMICOLON),
        ('ä', 0, QUOTE),
        ('Ä', SHIFT, QUOTE),
        ('#', 0, NON_US_HASH),
        ('\'', SHIFT, NON_US_HASH),
        ('°', SHIFT, GRAVE),
        (',', 0, COMMA),
        (';', SHIFT, COMMA),
        ('.', 0, PERIOD),
        (':', SHIFT, PERIOD),
        ('-', 0, SLASH),
        ('_', SHIFT, SLASH),
        ('<', 0, NON_US_BACKSLASH),
        ('>', SHIFT, NON_US_BACKSLASH),
        ('|', ALTGR, NON_US_BACKSLASH),
        ('@', ALTGR, letter(b'q')),
        ('€', ALTGR, letter(b'e')),
        ('µ', ALTGR, letter(b'm')),
    ];
    for &(c, mods, key) in keys {
        table.insert(c, vec![s(mods, key)]);
    }
    // Dead keys: alone they need a space after them.
    let circumflex = s(0, GRAVE);
    let acute = s(0, EQUAL);
    let grave = s(SHIFT, EQUAL);
    table.insert('^', vec![circumflex, s(0, SPACE)]);
    table.insert('´', vec![acute, s(0, SPACE)]);
    table.insert('`', vec![grave, s(0, SPACE)]);
    let accented: &[(Stroke, &str, &str)] = &[
        (circumflex, "aeiou", "âêîôû"),
        (circumflex, "AEIOU", "ÂÊÎÔÛ"),
        (acute, "aeiouy", "áéíóúý"),
        (acute, "AEIOUY", "ÁÉÍÓÚÝ"),
        (grave, "aeiou", "àèìòù"),
        (grave, "AEIOU", "ÀÈÌÒÙ"),
    ];
    for (dead, plain, marked) in accented {
        for (base, c) in plain.chars().zip(marked.chars()) {
            // The base letter as this layout types it (y and z swapped).
            let mut strokes = vec![*dead];
            strokes.extend_from_slice(&table[&base]);
            table.insert(c, strokes);
        }
    }
    Layout { name: "de-win", description: "German (Germany), Windows: QWERTZ with AltGr and dead keys", table }
}

/// Windows Alt codes: Alt held, a 0 and the character's number in the
/// Windows-1252 code page typed on the keypad. For characters the layout
/// has no key for; needs Num Lock on.
pub fn alt_code(c: char) -> Option<Vec<Stroke>> {
    let code = windows_1252(c)?;
    let digits = format!("0{code}");
    Some(digits.bytes().map(|d| s(ALT, keypad_digit(d - b'0'))).collect())
}

fn windows_1252(c: char) -> Option<u8> {
    let u = c as u32;
    // Where Windows-1252 differs from Latin-1, in 0x80..=0x9F.
    const HIGH: [(u32, u8); 27] = [
        (0x20AC, 0x80),
        (0x201A, 0x82),
        (0x0192, 0x83),
        (0x201E, 0x84),
        (0x2026, 0x85),
        (0x2020, 0x86),
        (0x2021, 0x87),
        (0x02C6, 0x88),
        (0x2030, 0x89),
        (0x0160, 0x8A),
        (0x2039, 0x8B),
        (0x0152, 0x8C),
        (0x017D, 0x8E),
        (0x2018, 0x91),
        (0x2019, 0x92),
        (0x201C, 0x93),
        (0x201D, 0x94),
        (0x2022, 0x95),
        (0x2013, 0x96),
        (0x2014, 0x97),
        (0x02DC, 0x98),
        (0x2122, 0x99),
        (0x0161, 0x9A),
        (0x203A, 0x9B),
        (0x0153, 0x9C),
        (0x017E, 0x9E),
        (0x0178, 0x9F),
    ];
    match u {
        0x20..=0x7E | 0xA0..=0xFF => Some(u as u8),
        _ => HIGH.iter().find(|(from, _)| *from == u).map(|(_, to)| *to),
    }
}

/// A named key or a modifier, for shortcuts.
pub fn named_key(name: &str) -> Option<u8> {
    let key = match name {
        "enter" | "return" => ENTER,
        "esc" | "escape" => ESCAPE,
        "backspace" => BACKSPACE,
        "tab" => TAB,
        "space" => SPACE,
        "capslock" => CAPS_LOCK,
        "printscreen" | "print" => 0x46,
        "scrolllock" => 0x47,
        "pause" => 0x48,
        "insert" | "ins" => 0x49,
        "home" => 0x4A,
        "pageup" | "pgup" => 0x4B,
        "delete" | "del" => 0x4C,
        "end" => 0x4D,
        "pagedown" | "pgdn" => 0x4E,
        "right" => 0x4F,
        "left" => 0x50,
        "down" => 0x51,
        "up" => 0x52,
        "numlock" => NUM_LOCK,
        "menu" | "app" | "apps" => 0x65,
        _ => {
            let n: u8 = name.strip_prefix('f')?.parse().ok()?;
            return match n {
                1..=12 => Some(0x3A + n - 1),
                13..=24 => Some(0x68 + n - 13),
                _ => None,
            };
        }
    };
    Some(key)
}

pub fn modifier(name: &str) -> Option<u8> {
    Some(match name {
        "ctrl" | "control" => CTRL,
        "shift" => SHIFT,
        "alt" => ALT,
        "altgr" | "ralt" => ALTGR,
        "win" | "gui" | "super" | "cmd" | "meta" => GUI,
        "rctrl" => 0x10,
        "rshift" => 0x20,
        "rwin" => 0x80,
        _ => return None,
    })
}

/// A shortcut such as "ctrl+alt+del", "win+r" or "f5": modifiers and at
/// most one key. Letters and digits are looked up in the layout, so
/// "ctrl+z" presses the key that types z there.
pub fn chord(layout: &Layout, text: &str) -> Result<Stroke, String> {
    let mut mods = 0;
    let mut key = None;
    for part in text.split('+').map(str::trim) {
        let lower = part.to_lowercase();
        if let Some(bit) = modifier(&lower) {
            mods |= bit;
            continue;
        }
        let found = named_key(&lower).or_else(|| {
            let mut chars = lower.chars();
            match (chars.next(), chars.next()) {
                (Some(c), None) => layout.key_of(c),
                _ => None,
            }
        });
        match (found, key) {
            (Some(found), None) => key = Some(found),
            (Some(_), Some(_)) => return Err(format!("{text}: more than one key")),
            (None, _) => return Err(format!("{text}: unknown key {part:?}")),
        }
    }
    Ok(s(mods, key.unwrap_or(0)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn german_swaps_y_and_z_and_uses_altgr() {
        let de = german_windows();
        assert_eq!(de.strokes('z'), Some(&[s(0, letter(b'y'))][..]));
        assert_eq!(de.strokes('@'), Some(&[s(ALTGR, letter(b'q'))][..]));
        assert_eq!(de.strokes('\\'), Some(&[s(ALTGR, MINUS)][..]));
        assert_eq!(de.strokes('ä'), Some(&[s(0, QUOTE)][..]));
    }

    #[test]
    fn german_dead_keys() {
        let de = german_windows();
        assert_eq!(de.strokes('^'), Some(&[s(0, GRAVE), s(0, SPACE)][..]));
        assert_eq!(de.strokes('ê'), Some(&[s(0, GRAVE), s(0, letter(b'e'))][..]));
        assert_eq!(de.strokes('Ý'), Some(&[s(0, EQUAL), s(SHIFT, letter(b'z'))][..]));
    }

    #[test]
    fn every_printable_ascii_character_is_typable() {
        for layout in [german_windows(), us()] {
            for c in (0x20u8..0x7F).map(char::from) {
                assert!(layout.strokes(c).is_some(), "{} cannot type {c:?}", layout.name);
            }
        }
    }

    #[test]
    fn chords_follow_the_layout() {
        let de = german_windows();
        assert_eq!(chord(&de, "ctrl+z"), Ok(s(CTRL, letter(b'y'))));
        assert_eq!(chord(&de, "win+r"), Ok(s(GUI, letter(b'r'))));
        assert_eq!(chord(&de, "ctrl+alt+del"), Ok(s(CTRL | ALT, 0x4C)));
        assert_eq!(chord(&de, "f5"), Ok(s(0, 0x3E)));
        assert_eq!(chord(&de, "win"), Ok(s(GUI, 0)));
        assert!(chord(&de, "ctrl+a+b").is_err());
    }

    #[test]
    fn alt_codes_use_windows_1252() {
        assert_eq!(alt_code('é').map(|v| v.len()), Some(4)); // 0233
        assert_eq!(
            alt_code('€').unwrap()[1..],
            [s(ALT, keypad_digit(1)), s(ALT, keypad_digit(2)), s(ALT, keypad_digit(8))]
        );
        assert_eq!(alt_code('✓'), None);
    }
}
