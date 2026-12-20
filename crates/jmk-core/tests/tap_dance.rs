//! Keys that do different things when tapped once, twice or more, and when held.

use jmk_core::keycode::{
    self as kc,
    mods,
};
use jmk_core::{
    Action,
    Basic,
    Combo,
    Engine,
    KeyboardReport,
    Keymap,
    Output,
    TapDance,
};

struct Map {
    layers: Vec<Vec<Action>>,
    dances: Vec<TapDance>,
    combos: Vec<Combo>,
}

impl Keymap for Map {
    fn layer_count(&self) -> u8 {
        self.layers.len() as u8
    }
    fn action(&self, layer: u8, pos: u16) -> Action {
        self.layers[layer as usize].get(pos as usize).copied().unwrap_or_default()
    }
    fn tap_dance(&self, index: u8) -> TapDance {
        self.dances.get(index as usize).copied().unwrap_or_default()
    }
    fn combos(&self) -> &[Combo] {
        &self.combos
    }
}

/// Records each keyboard report as "mods:keys".
#[derive(Default)]
struct Log(Vec<String>);

impl Output for Log {
    fn keyboard(&mut self, report: &KeyboardReport) {
        let keys: Vec<String> = report.keys.iter().map(|k| format!("{k:02x}")).collect();
        self.0.push(format!("{:02x}:{}", report.mods, keys.join(",")));
    }
}

struct Rig {
    map: Map,
    engine: Engine,
    log: Log,
}

impl Rig {
    /// Key 0 dances `dance`, key 1 is B and key 2 is C.
    fn new(dance: TapDance) -> Self {
        let layers = vec![vec![Action::TapDance(0), Action::key(kc::B), Action::key(kc::C)]];
        Rig { map: Map { layers, dances: vec![dance], combos: vec![] }, engine: Engine::new(), log: Log::default() }
    }
    fn press(&mut self, pos: u16, t: u64) {
        self.engine.key_event(&self.map, &mut self.log, pos, true, t);
    }
    fn release(&mut self, pos: u16, t: u64) {
        self.engine.key_event(&self.map, &mut self.log, pos, false, t);
    }
    fn tap(&mut self, pos: u16, t: u64) {
        self.press(pos, t);
        self.release(pos, t + 30);
    }
    fn tick(&mut self, t: u64) {
        self.engine.tick(&self.map, &mut self.log, t);
    }
    fn deadline(&self) -> Option<u64> {
        self.engine.next_deadline(&self.map)
    }
    fn out(&mut self) -> Vec<String> {
        std::mem::take(&mut self.log.0)
    }
}

const ESC: Basic = Basic::Key(kc::ESCAPE);
const CAPS: Basic = Basic::Key(0x39);
const F1: Basic = Basic::Key(kc::F1);
const CTRL: Basic = Basic::Mods(mods::LCTRL);

/// Escape once, Caps Lock twice, F1 three times.
fn three() -> TapDance {
    TapDance { taps: [ESC, CAPS, F1, Basic::None], ..TapDance::EMPTY }
}

#[test]
fn one_tap_waits_for_a_second_then_types() {
    let mut rig = Rig::new(three());
    rig.tap(0, 0);
    assert!(rig.out().is_empty());
    // The wait runs from the release.
    assert_eq!(rig.deadline(), Some(230));
    rig.tick(229);
    assert!(rig.out().is_empty());
    rig.tick(230);
    assert_eq!(rig.out(), ["00:29", "00:"]);
    assert_eq!(rig.deadline(), None);
}

#[test]
fn two_and_three_taps_do_their_own() {
    let mut rig = Rig::new(three());
    rig.tap(0, 0);
    rig.tap(0, 100);
    rig.tick(330);
    assert_eq!(rig.out(), ["00:39", "00:"]);

    // The last thing the dance knows happens at once, without waiting.
    rig.tap(0, 1000);
    rig.tap(0, 1100);
    rig.press(0, 1200);
    assert_eq!(rig.out(), ["00:3a"]);
    rig.release(0, 1230);
    assert_eq!(rig.out(), ["00:"]);
    assert_eq!(rig.deadline(), None);
}

#[test]
fn a_tap_too_late_starts_over() {
    let mut rig = Rig::new(three());
    rig.tap(0, 0);
    rig.tap(0, 300);
    assert_eq!(rig.out(), ["00:29", "00:"]);
    rig.tick(530);
    assert_eq!(rig.out(), ["00:29", "00:"]);
}

#[test]
fn another_key_ends_the_count_and_comes_after() {
    let mut rig = Rig::new(three());
    rig.tap(0, 0);
    rig.tap(0, 100);
    rig.press(1, 150);
    assert_eq!(rig.out(), ["00:39", "00:", "00:05"]);
    rig.release(1, 170);
    assert_eq!(rig.out(), ["00:"]);
}

#[test]
fn held_does_its_hold_and_lets_go_on_release() {
    let mut rig = Rig::new(TapDance { holds: [CTRL, Basic::None, Basic::None, Basic::None], ..three() });
    rig.press(0, 0);
    assert_eq!(rig.deadline(), Some(200));
    rig.tick(200);
    assert_eq!(rig.out(), ["01:"]);
    rig.tap(1, 250);
    rig.release(0, 400);
    assert_eq!(rig.out(), ["01:05", "01:", "00:"]);
}

#[test]
fn tap_then_hold_is_its_own() {
    let shift = Basic::Mods(mods::LSHIFT);
    let mut rig = Rig::new(TapDance { holds: [CTRL, shift, Basic::None, Basic::None], ..three() });
    rig.tap(0, 0);
    rig.press(0, 100);
    rig.tick(300);
    assert_eq!(rig.out(), ["02:"]);
    rig.release(0, 350);
    assert_eq!(rig.out(), ["00:"]);
}

#[test]
fn without_a_hold_a_held_key_holds_its_tap() {
    let mut rig = Rig::new(three());
    rig.press(0, 0);
    rig.tick(250);
    assert_eq!(rig.out(), ["00:29"]);
    rig.release(0, 400);
    assert_eq!(rig.out(), ["00:"]);
}

#[test]
fn a_key_tapped_inside_a_held_dance_makes_it_a_hold() {
    let mut rig = Rig::new(TapDance { holds: [CTRL, Basic::None, Basic::None, Basic::None], ..three() });
    rig.press(0, 0);
    rig.press(1, 50);
    assert!(rig.out().is_empty());
    rig.release(1, 80);
    assert_eq!(rig.out(), ["01:", "01:05", "01:"]);
    rig.release(0, 120);
    assert_eq!(rig.out(), ["00:"]);
}

#[test]
fn rolling_out_of_a_dance_types_both_in_order() {
    let mut rig = Rig::new(TapDance { holds: [CTRL, Basic::None, Basic::None, Basic::None], ..three() });
    rig.press(0, 0);
    rig.press(1, 50);
    rig.release(0, 80);
    rig.release(1, 100);
    assert_eq!(rig.out(), ["00:29", "00:29,05", "00:05", "00:"]);
}

#[test]
fn a_dance_with_only_one_tap_is_instant() {
    let mut rig = Rig::new(TapDance { taps: [ESC, Basic::None, Basic::None, Basic::None], ..TapDance::EMPTY });
    rig.press(0, 0);
    assert_eq!(rig.out(), ["00:29"]);
    rig.release(0, 30);
    assert_eq!(rig.out(), ["00:"]);
}

#[test]
fn four_taps_then_a_fifth_starts_again() {
    let mut rig = Rig::new(TapDance { taps: [ESC, CAPS, F1, Basic::Key(0x3b)], ..TapDance::EMPTY });
    for n in 0..4 {
        rig.tap(0, n * 100);
    }
    assert_eq!(rig.out(), ["00:3b", "00:"]);
    rig.tap(0, 400);
    rig.tick(630);
    assert_eq!(rig.out(), ["00:29", "00:"]);
}

#[test]
fn keys_typed_fast_after_a_dance_stay_in_order() {
    let mut rig = Rig::new(three());
    rig.tap(0, 0);
    rig.tap(1, 40);
    rig.tap(2, 80);
    assert_eq!(rig.out(), ["00:29", "00:", "00:05", "00:", "00:06", "00:"]);
}

#[test]
fn a_dance_on_a_combo_counts_the_combo() {
    let mut rig = Rig::new(three());
    rig.map.layers[0][0] = Action::key(kc::A);
    rig.map.combos = vec![Combo { keys: [1, 2].into_iter().collect(), action: Action::TapDance(0), timeout_ms: 30 }];
    for t in [0, 100] {
        rig.press(1, t);
        rig.press(2, t + 5);
        rig.release(1, t + 40);
        rig.release(2, t + 45);
    }
    rig.tick(400);
    assert_eq!(rig.out(), ["00:39", "00:"]);
}
