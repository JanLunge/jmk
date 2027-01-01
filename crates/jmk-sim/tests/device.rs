//! The device logic against simulated wiring, flash and split cable.

use jmk_core::{
    keycode as kc,
    Action,
    Basic,
    Direction,
    MacroStep,
    PointingKey,
};
use jmk_proto::frame::{
    self,
    Assembler,
};
use jmk_proto::{
    Battery,
    Bus,
    Chip,
    ColorOrder,
    Contact,
    DeviceMessage,
    DiodeDirection,
    DisplayConfig,
    DisplayController,
    DisplayLook,
    DisplayStatus,
    Effect,
    Encoder,
    EncoderConfig,
    Error,
    Event,
    FoundSensor,
    HardwareConfig,
    I2cPins,
    Indicator,
    Indicators,
    KeyGeometry,
    KeyPart,
    LayerLight,
    LayerLights,
    Led,
    LightZone,
    LightingConfig,
    LinkConfig,
    MatrixConfig,
    Meta,
    Pin,
    Pointer,
    PointerSetting,
    PointerWiring,
    PointingConfig,
    PowerConfig,
    Request,
    Response,
    ScanConfig,
    Shows,
    SpiPins,
    SplitConfig,
    SplitStatus,
    SplitSync,
    PICTURE_CHUNK,
};
use jmk_sim::{
    HostEvent,
    VirtualKeyboard,
    Wire,
    Wiring,
};

/// Polls that are certain to contain one complete probe pass in these tests.
const PASS: u64 = 40;

struct Rig {
    kb: VirtualKeyboard,
}

impl Rig {
    fn new(wiring: Wiring) -> Self {
        Rig { kb: VirtualKeyboard::new(wiring, [1; 8]) }
    }

    fn wires(wires: &[Wire]) -> Self {
        Self::new(Wiring { switches: wires.to_vec(), encoders: vec![], trackpads: vec![] })
    }

    fn ok(&mut self, request: Request) {
        assert_eq!(self.kb.request(request), Response::Ok);
    }

    fn refused(&mut self, request: Request, error: Error) {
        assert_eq!(self.kb.request(request), Response::Error(error));
    }

    fn run(&mut self, ms: u64) {
        self.kb.advance(ms);
    }

    /// Keyboard reports since the last call, as "mods:keys".
    fn out(&mut self) -> Vec<String> {
        self.kb.take_host_events().iter().map(show).collect()
    }

    fn events(&mut self) -> Vec<Event> {
        let mut assembler = jmk_proto::frame::Assembler::new();
        let mut events = vec![];
        for report in self.kb.take_reports() {
            if let Some(Ok(jmk_proto::DeviceMessage::Event(event))) = assembler.push(&report) {
                events.push(event);
            }
        }
        events
    }

    fn set_keys(&mut self, layer: u8, keys: &[u8]) {
        let actions = keys.iter().map(|k| Action::key(*k)).collect();
        self.ok(Request::SetActions { layer, pos: 0, actions });
    }

    fn first_actions(&mut self, layer: u8) -> Vec<Action> {
        match self.kb.request(Request::GetActions { layer, pos: 0 }) {
            Response::Actions(actions) => actions.to_vec(),
            other => panic!("expected actions, got {other:?}"),
        }
    }
}

fn show(event: &HostEvent) -> String {
    match event {
        HostEvent::Keyboard { mods, keys } => {
            let keys: Vec<String> = keys.iter().map(|k| format!("{k:02x}")).collect();
            format!("{mods:02x}:{}", keys.join(","))
        }
        HostEvent::Consumer(usage) => format!("consumer {usage:x}"),
        HostEvent::Mouse { buttons, x, y, wheel, pan } => format!("mouse {buttons} {x},{y} {wheel},{pan}"),
    }
}

fn pins<const N: usize>(list: &[Pin]) -> jmk_proto::Vec<Pin, N> {
    list.iter().copied().collect()
}

fn direct(list: &[Pin]) -> HardwareConfig {
    hardware(MatrixConfig::Direct { pins: pins(list), active_high: false })
}

fn hardware(matrix: MatrixConfig) -> HardwareConfig {
    HardwareConfig { matrix, debounce_ms: 5, ..Default::default() }
}

fn matrix_2x2(diodes: DiodeDirection) -> HardwareConfig {
    hardware(MatrixConfig::Matrix { rows: pins(&[2, 3]), cols: pins(&[4, 5]), diodes })
}

/// 2x2 matrix, rows on 2 and 3, columns on 4 and 5, diodes column to row.
fn wired_2x2() -> Wiring {
    Wiring::matrix(&[2, 3], &[4, 5], true)
}

#[test]
fn unconfigured_device_touches_no_pins() {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    rig.kb.set_key(0, true);
    rig.run(20);
    assert!(rig.kb.pins().touched().is_empty());
    assert!(rig.out().is_empty());
}

#[test]
fn direct_wiring_types_keys() {
    let mut rig = Rig::new(Wiring::direct(&[7, 9]));
    rig.ok(Request::SetHardware(direct(&[7, 9])));
    rig.set_keys(0, &[kc::A, kc::B]);
    rig.kb.set_key(1, true);
    rig.run(2);
    rig.kb.set_key(1, false);
    rig.run(10);
    assert_eq!(rig.out(), ["00:05", "00:"]);
    assert_eq!(rig.kb.pins().touched(), [7, 9]);
}

#[test]
fn mouse_keys_click_and_move_the_cursor() {
    let mut rig = Rig::new(Wiring::direct(&[7, 9]));
    rig.ok(Request::SetHardware(direct(&[7, 9])));
    let actions = [Action::Basic(Basic::MouseButtons(1)), Action::Basic(Basic::MouseMove(Direction::Right))]
        .into_iter()
        .collect();
    rig.ok(Request::SetActions { layer: 0, pos: 0, actions });
    rig.kb.set_key(0, true);
    rig.run(2);
    rig.kb.set_key(0, false);
    rig.run(10);
    assert_eq!(rig.out(), ["mouse 1 0,0 0,0", "mouse 0 0,0 0,0"]);
    rig.kb.set_key(1, true);
    rig.run(25);
    rig.kb.set_key(1, false);
    rig.run(10);
    let moves = rig.out();
    assert_eq!(moves.len(), 3, "{moves:?}");
    assert!(moves.iter().all(|m| m.starts_with("mouse 0 2,0")), "{moves:?}");
}

/// Settings that start the engine afresh while a mouse key is held let go
/// of it everywhere: no button stays pressed and the cursor stops.
#[test]
fn mouse_keys_let_go_when_the_settings_change() {
    let mut rig = Rig::new(Wiring::direct(&[7, 9]));
    rig.ok(Request::SetHardware(direct(&[7, 9])));
    let actions = [Action::Basic(Basic::MouseButtons(1)), Action::Basic(Basic::MouseMove(Direction::Right))]
        .into_iter()
        .collect();
    rig.ok(Request::SetActions { layer: 0, pos: 0, actions });
    rig.kb.set_key(0, true);
    rig.kb.set_key(1, true);
    rig.run(5);
    let held = rig.out();
    assert!(held.first().is_some_and(|m| m.starts_with("mouse 1 ")), "{held:?}");
    rig.ok(Request::SetLayerCount(2));
    rig.kb.set_key(0, false);
    rig.kb.set_key(1, false);
    rig.run(10);
    let after = rig.out();
    assert_eq!(after.last().map(String::as_str), Some("mouse 0 0,0 0,0"), "{after:?}");
    rig.run(200);
    assert!(rig.out().is_empty(), "the cursor keeps moving");
}

#[test]
fn active_high_direct_wiring() {
    let mut rig = Rig::wires(&[Wire::Supply(7)]);
    rig.ok(Request::SetHardware(hardware(MatrixConfig::Direct { pins: pins(&[7]), active_high: true })));
    rig.set_keys(0, &[kc::A]);
    rig.run(5);
    assert!(rig.out().is_empty());
    rig.kb.set_key(0, true);
    rig.run(2);
    assert_eq!(rig.out(), ["00:04"]);
}

#[test]
fn diode_matrix_scans_in_the_configured_direction() {
    let mut rig = Rig::new(wired_2x2());
    rig.ok(Request::SetHardware(matrix_2x2(DiodeDirection::Col2Row)));
    rig.set_keys(0, &[kc::A, kc::B, kc::C, kc::D]);
    // Three keys of a square: with diodes the fourth must not ghost.
    for key in [0, 1, 2] {
        rig.kb.set_key(key, true);
    }
    rig.run(2);
    assert_eq!(rig.out(), ["00:04", "00:04,05", "00:04,05,06"]);

    // Scanning against the diodes sees nothing.
    rig.ok(Request::SetHardware(matrix_2x2(DiodeDirection::Row2Col)));
    assert_eq!(rig.out(), ["00:"]);
    rig.run(10);
    assert!(rig.out().is_empty());
}

/// Sensor keys that read closed at rest, like the centre key of a Svalboard
/// finger cluster, type when they open and stay quiet while they rest.
#[test]
fn inverted_keys_type_when_they_open() {
    let mut rig = Rig::new(wired_2x2());
    // Key 1 conducts at rest.
    rig.kb.set_key(1, true);
    rig.ok(Request::SetHardware(matrix_2x2(DiodeDirection::Col2Row)));
    rig.set_keys(0, &[kc::A, kc::B, kc::C, kc::D]);
    rig.run(2);
    assert_eq!(rig.out(), ["00:05"], "without being told, it reads as held");

    let scan = ScanConfig { inverted: [1].into_iter().collect(), ..Default::default() };
    rig.ok(Request::SetScan(scan.clone()));
    rig.run(10);
    assert_eq!(rig.out(), ["00:"], "told, it is at rest");
    rig.kb.set_key(1, false);
    rig.run(2);
    rig.kb.set_key(0, true);
    rig.run(2);
    assert_eq!(rig.out(), ["00:05", "00:05,04"]);
    rig.kb.set_key(1, true);
    rig.kb.set_key(0, false);
    rig.run(10);
    assert_eq!(rig.out(), ["00:04", "00:"]);

    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetScan), Response::Scan(scan));
    rig.run(10);
    assert!(rig.out().is_empty(), "still at rest after a restart");
}

/// Rows that switch power to sensor clusters, like the Svalboard's: a
/// pull-up cannot switch a cluster off, so all of them answer on every row
/// until the rows not being read are held high.
#[test]
fn sensor_rows_held_high_keep_their_clusters_apart() {
    // Two clusters powered from rows 8 and 7, sharing columns 12 and 13.
    let wires = [(8, 12), (8, 13), (7, 12), (7, 13)].map(|(power, out)| Wire::Sensor { power, out });
    let mut rig = Rig::wires(&wires);
    rig.ok(Request::SetHardware(hardware(MatrixConfig::Matrix {
        rows: pins(&[8, 7]),
        cols: pins(&[12, 13]),
        diodes: DiodeDirection::Col2Row,
    })));
    rig.set_keys(0, &[kc::A, kc::B, kc::C, kc::D]);
    rig.kb.set_key(0, true);
    rig.run(2);
    assert_eq!(rig.out(), ["00:04", "00:04,06"], "left to the pull-ups, both clusters answer");
    rig.kb.set_key(0, false);
    rig.run(10);
    rig.out();

    rig.ok(Request::SetScan(ScanConfig { drive_idle_high: true, ..Default::default() }));
    rig.kb.set_key(0, true);
    rig.run(2);
    rig.kb.set_key(3, true);
    rig.run(2);
    assert_eq!(rig.out(), ["00:04", "00:04,07"]);
}

#[test]
fn scan_settings_are_checked() {
    let mut rig = Rig::new(wired_2x2());
    let unsorted = ScanConfig { inverted: [3, 1].into_iter().collect(), ..Default::default() };
    rig.refused(Request::SetScan(unsorted), Error::OutOfRange);
    let slow = ScanConfig { settle_us: ScanConfig::MAX_SETTLE_US + 1, ..Default::default() };
    rig.refused(Request::SetScan(slow), Error::OutOfRange);
    assert_eq!(rig.kb.request(Request::GetScan), Response::Scan(ScanConfig::default()));
}

/// Keys powered through their row wait the set time for each line.
#[test]
fn a_longer_settle_time_waits_longer_per_line() {
    let waits = |settle_us: u16| {
        let mut rig = Rig::new(wired_2x2());
        rig.ok(Request::SetHardware(matrix_2x2(DiodeDirection::Col2Row)));
        rig.ok(Request::SetScan(ScanConfig { settle_us, ..Default::default() }));
        let before = rig.kb.pins().settles();
        rig.run(10);
        rig.kb.pins().settles() - before
    };
    // Two rows: a wait after each pull, then a plain one after the last.
    // 90 us counts as 3 settles.
    assert_eq!(waits(0), 10 * 3);
    assert_eq!(waits(90), 10 * (2 * 3 + 1));
}

#[test]
fn bounce_is_ignored() {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    rig.ok(Request::SetHardware(direct(&[7])));
    rig.set_keys(0, &[kc::A]);
    for closed in [true, false, true, false, true] {
        rig.kb.set_key(0, closed);
        rig.run(1);
    }
    rig.run(10);
    assert_eq!(rig.out(), ["00:04"]);
}

/// One held key with a 5 ms debounce time.
fn one_key() -> Rig {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    rig.ok(Request::SetHardware(direct(&[7])));
    rig.set_keys(0, &[kc::A]);
    rig
}

#[test]
fn a_contact_that_lets_go_for_a_moment_does_not_type_twice() {
    let mut rig = one_key();
    rig.kb.set_key(0, true);
    rig.run(20);
    assert_eq!(rig.out(), ["00:04"]);
    // Open for less than the debounce time, well after the press settled.
    rig.kb.set_key(0, false);
    rig.run(4);
    rig.kb.set_key(0, true);
    rig.run(20);
    assert!(rig.out().is_empty());
}

#[test]
fn a_release_that_bounces_for_longer_than_the_debounce_time_is_one_release() {
    let mut rig = one_key();
    rig.kb.set_key(0, true);
    rig.run(20);
    assert_eq!(rig.out(), ["00:04"]);
    // Letting go: the contact flickers for 12 ms before it stays open.
    for closed in [false, true, false, false, true, false, false, false, true, false, false, true] {
        rig.kb.set_key(0, closed);
        rig.run(1);
    }
    rig.kb.set_key(0, false);
    assert!(rig.out().is_empty());
    rig.run(20);
    assert_eq!(rig.out(), ["00:"]);
}

#[test]
fn a_release_counts_after_the_debounce_time_and_a_press_at_once() {
    let mut rig = one_key();
    rig.kb.set_key(0, true);
    rig.run(1);
    assert_eq!(rig.out(), ["00:04"]);
    rig.run(20);
    rig.kb.set_key(0, false);
    rig.run(5);
    assert!(rig.out().is_empty());
    rig.run(2);
    assert_eq!(rig.out(), ["00:"]);
    rig.kb.set_key(0, true);
    rig.run(1);
    assert_eq!(rig.out(), ["00:04"]);
}

/// A 2x2 duplex matrix (rows 2 and 3, columns 4 and 5): four switches with
/// their diodes from column to row, then four with them from row to column.
fn duplex_wires() -> Vec<Wire> {
    let crossings = [(2, 4), (2, 5), (3, 4), (3, 5)];
    let first = crossings.iter().map(|(row, col)| Wire::Diode { anode: *col, cathode: *row });
    let second = crossings.iter().map(|(row, col)| Wire::Diode { anode: *row, cathode: *col });
    first.chain(second).collect()
}

#[test]
fn a_duplex_matrix_has_two_keys_per_crossing() {
    let mut rig = Rig::wires(&duplex_wires());
    rig.ok(Request::SetHardware(matrix_2x2(DiodeDirection::Both)));
    rig.set_keys(0, &[kc::A, kc::B, kc::C, kc::D, kc::E, kc::F, 0x0a, 0x0b]);
    // Both switches of the first crossing, then both of the last.
    for (key, report) in [(0, "00:04"), (4, "00:04,08"), (3, "00:04,08,07"), (7, "00:04,08,07,0b")] {
        rig.kb.set_key(key, true);
        rig.run(3);
        assert_eq!(rig.out(), [report]);
    }
    // Scanned one way only, half of the switches are not seen.
    rig.ok(Request::SetHardware(matrix_2x2(DiodeDirection::Col2Row)));
    rig.out();
    rig.run(3);
    assert_eq!(rig.out(), ["00:04", "00:04,07"]);
}

#[test]
fn one_board_mixes_a_matrix_with_keys_on_their_own_pins() {
    let mut wires = duplex_wires();
    wires.extend([Wire::Ground(7), Wire::Ground(8), Wire::Supply(9)]);
    let mut rig = Rig::wires(&wires);
    rig.ok(Request::SetHardware(matrix_2x2(DiodeDirection::Both)));
    let to_ground = MatrixConfig::Direct { pins: pins(&[7, 8]), active_high: false };
    let to_supply = MatrixConfig::Direct { pins: pins(&[9]), active_high: true };
    // A pin cannot be in two groups.
    let clash = MatrixConfig::Direct { pins: pins(&[4]), active_high: false };
    rig.refused(Request::SetMoreWiring([clash].into_iter().collect()), Error::DuplicatePin(4));
    rig.ok(Request::SetMoreWiring([to_ground.clone(), to_supply.clone()].into_iter().collect()));
    for layer_pos in 0..11u16 {
        rig.ok(Request::SetActions {
            layer: 0,
            pos: layer_pos,
            actions: [Action::key(kc::A + layer_pos as u8)].into_iter().collect(),
        });
    }
    // The groups take their positions one after the other: 8 in the matrix, 2 to ground, 1 to supply.
    for (key, report) in [(5, "00:09"), (8, "00:09,0c"), (9, "00:09,0c,0d"), (10, "00:09,0c,0d,0e")] {
        rig.kb.set_key(key, true);
        rig.run(3);
        assert_eq!(rig.out(), [report]);
    }
    for key in [5, 8, 9, 10] {
        rig.kb.set_key(key, false);
    }
    rig.run(20);
    rig.out();

    // It is kept through a restart.
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(
        rig.kb.request(Request::GetMoreWiring),
        Response::MoreWiring([to_ground, to_supply].into_iter().collect())
    );
    rig.kb.set_key(10, true);
    rig.run(3);
    assert_eq!(rig.out(), ["00:0e"]);

    // The first group may not take a pin of another either.
    rig.refused(Request::SetHardware(direct(&[9])), Error::DuplicatePin(9));
}

#[test]
fn a_switch_without_a_diode_in_a_duplex_matrix_is_one_key() {
    // The first crossing holds one switch without a diode instead of two with.
    let mut wires = duplex_wires();
    wires[0] = Wire::Plain(2, 4);
    wires.remove(4);
    let mut rig = Rig::wires(&wires);
    rig.ok(Request::SetHardware(matrix_2x2(DiodeDirection::Both)));
    rig.set_keys(0, &[kc::A, kc::B, kc::C, kc::D, kc::E, kc::F, 0x0a, 0x0b]);
    // Read in both directions it closes both positions of its crossing.
    rig.kb.set_key(0, true);
    rig.run(3);
    assert_eq!(rig.out(), ["00:04", "00:04,08"]);
    rig.kb.set_key(0, false);
    rig.run(20);
    rig.out();

    rig.refused(Request::SetDoubles([8].into_iter().collect()), Error::OutOfRange);
    rig.ok(Request::SetDoubles([4].into_iter().collect()));
    rig.kb.set_key(0, true);
    rig.run(3);
    assert_eq!(rig.out(), ["00:04"]);
    // The second switch of another crossing still reads.
    rig.kb.set_key(4, true);
    rig.run(3);
    assert_eq!(rig.out(), ["00:04,09"]);
    for key in [0, 4] {
        rig.kb.set_key(key, false);
    }
    rig.run(20);
    rig.out();

    // It is kept through a restart, and goes with the wiring it was counted in.
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetDoubles), Response::Doubles([4].into_iter().collect()));
    rig.kb.set_key(0, true);
    rig.run(3);
    assert_eq!(rig.out(), ["00:04"]);
    rig.ok(Request::SetHardware(matrix_2x2(DiodeDirection::Both)));
    assert_eq!(rig.kb.request(Request::GetDoubles), Response::Doubles(Default::default()));
}

#[test]
fn a_board_reads_a_diode_matrix_and_lone_switches_between_pins_of_their_own() {
    // A 2x2 matrix with diodes, and six switches without, each between two pins of its own.
    let lone: Vec<(Pin, Pin)> = (0..6).map(|n| (6 + 2 * n, 7 + 2 * n)).collect();
    let mut wiring = wired_2x2();
    wiring.switches.extend(lone.iter().map(|(a, b)| Wire::Plain(*a, *b)));
    let mut rig = Rig::new(wiring);
    rig.ok(Request::SetHardware(matrix_2x2(DiodeDirection::Col2Row)));
    let groups = lone.iter().map(|(a, b)| MatrixConfig::Matrix {
        rows: pins(&[*a]),
        cols: pins(&[*b]),
        diodes: DiodeDirection::Col2Row,
    });
    rig.ok(Request::SetMoreWiring(groups.collect()));
    for pos in 0..10u16 {
        rig.ok(Request::SetActions { layer: 0, pos, actions: [Action::key(kc::A + pos as u8)].into_iter().collect() });
    }
    for (key, report) in [(3, "00:07"), (4, "00:07,08"), (9, "00:07,08,0d")] {
        rig.kb.set_key(key, true);
        rig.run(3);
        assert_eq!(rig.out(), [report]);
    }
}

#[test]
fn watch_keys_reports_positions() {
    let mut rig = Rig::new(wired_2x2());
    rig.ok(Request::SetHardware(matrix_2x2(DiodeDirection::Col2Row)));
    rig.ok(Request::WatchKeys(true));
    rig.kb.set_key(3, true);
    rig.run(2);
    assert_eq!(
        rig.events(),
        [Event::Key { pos: 3, pressed: true }, Event::Resolved { pos: 3, layer: 0 }, Event::Layers(0b01)]
    );
}

#[test]
fn layer_hold_on_a_diode_matrix_reports_the_layer_used() {
    // Three rows of two keys with the diodes from row to column.
    let (rows, cols) = ([18, 19, 20], [16, 17]);
    let mut rig = Rig::new(Wiring::matrix(&rows, &cols, false));
    rig.ok(Request::SetHardware(hardware(MatrixConfig::Matrix {
        rows: rows.into_iter().collect(),
        cols: cols.into_iter().collect(),
        diodes: DiodeDirection::Row2Col,
    })));
    rig.ok(Request::SetLayerCount(2));
    rig.set_keys(0, &[kc::A, kc::B, kc::C, kc::D, kc::E, kc::F]);
    rig.ok(Request::SetActions {
        layer: 0,
        pos: 4,
        actions: [Action::Basic(Basic::MomentaryLayer(1))].into_iter().collect(),
    });
    rig.ok(Request::SetActions { layer: 1, pos: 0, actions: [Action::key(kc::N1)].into_iter().collect() });
    rig.ok(Request::WatchKeys(true));
    rig.run(2);
    assert_eq!(rig.events(), [Event::Layers(0b01)]);

    rig.kb.set_key(4, true);
    rig.run(10);
    assert_eq!(
        rig.events(),
        [Event::Key { pos: 4, pressed: true }, Event::Resolved { pos: 4, layer: 0 }, Event::Layers(0b11)]
    );
    // Same column as the layer key: layer 1 has its own key here.
    rig.kb.set_key(0, true);
    rig.run(10);
    assert_eq!(rig.events(), [Event::Key { pos: 0, pressed: true }, Event::Resolved { pos: 0, layer: 1 }]);
    // Other column: see-through on layer 1, so the base layer's key.
    rig.kb.set_key(1, true);
    rig.run(10);
    assert_eq!(rig.events(), [Event::Key { pos: 1, pressed: true }, Event::Resolved { pos: 1, layer: 0 }]);
    assert_eq!(rig.out(), ["00:1e", "00:1e,05"]);

    for key in [0, 1, 4] {
        rig.kb.set_key(key, false);
    }
    rig.run(10);
    assert_eq!(rig.events().last(), Some(&Event::Layers(0b01)));
    rig.kb.set_key(0, true);
    rig.run(10);
    assert_eq!(rig.out(), ["00:05", "00:", "00:04"]);
}

#[test]
fn probe_finds_matrix_links_and_diode_direction() {
    let mut rig = Rig::new(wired_2x2());
    rig.ok(Request::StartProbe(pins(&[2, 3, 4, 5, 6])));
    rig.run(PASS);
    assert!(rig.events().is_empty(), "nothing pressed yet");

    rig.kb.set_key(1, true); // column 5, row 2
    rig.run(PASS);
    let link = Contact::Link { driven: 2, sensed: 5 };
    assert_eq!(rig.events(), [Event::Probe([link].into_iter().collect())]);

    rig.kb.set_key(1, false);
    rig.run(PASS);
    assert_eq!(rig.events(), [Event::Probe(Default::default())]);
    assert!(rig.out().is_empty(), "probing must not type");
}

#[test]
fn probe_finds_direct_and_diodeless_switches() {
    let mut rig = Rig::wires(&[Wire::Ground(7), Wire::Supply(8), Wire::Plain(10, 11)]);
    rig.ok(Request::StartProbe(pins(&[7, 8, 10, 11])));
    for key in 0..3 {
        rig.kb.set_key(key, true);
    }
    rig.run(PASS);
    let expected = [
        Contact::Supply(8),
        Contact::Ground(7),
        Contact::Link { driven: 10, sensed: 11 },
        Contact::Link { driven: 11, sensed: 10 },
    ];
    assert_eq!(rig.events(), [Event::Probe(expected.into_iter().collect())]);
}

#[test]
fn a_switch_without_a_diode_never_shows_one_way_only() {
    // Whenever in a pass over the pins the switch closes.
    for delay in 0..20 {
        let mut rig = Rig::wires(&[Wire::Plain(10, 14)]);
        rig.ok(Request::StartProbe(pins(&[9, 10, 11, 12, 13, 14, 15])));
        rig.run(PASS + delay);
        rig.kb.set_key(0, true);
        rig.run(PASS);
        let both = [Contact::Link { driven: 10, sensed: 14 }, Contact::Link { driven: 14, sensed: 10 }];
        for event in rig.events() {
            let Event::Probe(contacts) = event else { panic!("unexpected {event:?}") };
            assert_eq!(contacts.len(), 2, "after {delay} ms: {contacts:?}");
            assert!(both.iter().all(|link| contacts.contains(link)));
        }
    }
}

#[test]
fn probe_catches_the_short_pulses_of_a_knob() {
    let mut rig = Rig::new(Wiring { encoders: vec![(10, 11)], ..Wiring::direct(&[7]) });
    rig.ok(Request::StartProbe((0..26).collect()));
    rig.run(PASS);
    for _ in 0..3 {
        rig.kb.turn_encoder(0, true);
    }
    rig.run(PASS);
    let mut grounded: Vec<Pin> = rig
        .events()
        .into_iter()
        .flat_map(|event| match event {
            Event::Probe(contacts) => contacts.to_vec(),
            _ => vec![],
        })
        .filter_map(|contact| match contact {
            Contact::Ground(pin) => Some(pin),
            _ => None,
        })
        .collect();
    grounded.sort();
    grounded.dedup();
    assert_eq!(grounded, [10, 11]);
}

#[test]
fn probing_many_pins_keeps_each_poll_short() {
    // Each poll may wait for levels to settle only a couple of times,
    // however many pins are probed; a long poll starves USB on real hardware.
    let mut rig = Rig::wires(&[]);
    rig.ok(Request::StartProbe((0..30).collect()));
    for _ in 0..100 {
        let before = rig.kb.pins().settles();
        rig.run(1);
        assert!(rig.kb.pins().settles() - before <= 2);
    }
}

#[test]
fn reserved_and_unusable_pins_are_never_touched() {
    let mut rig = Rig::wires(&[]);
    let mut hw = hardware(MatrixConfig::None);
    hw.reserved_pins = pins(&[16, 17]);
    rig.ok(Request::SetHardware(hw.clone()));

    rig.refused(Request::StartProbe(pins(&[2, 3, 17])), Error::ReservedPin(17));
    rig.refused(Request::StartProbe(pins(&[2, 30])), Error::UnusablePin(30));

    hw.matrix = MatrixConfig::Direct { pins: pins(&[4, 16]), active_high: false };
    rig.refused(Request::SetHardware(hw.clone()), Error::ReservedPin(16));
    hw.matrix = MatrixConfig::Direct { pins: pins(&[4, 4]), active_high: false };
    rig.refused(Request::SetHardware(hw.clone()), Error::DuplicatePin(4));
    hw.matrix = MatrixConfig::Direct { pins: pins(&[4]), active_high: false };
    hw.encoders = [EncoderConfig { a: 4, b: 5, steps_per_detent: 4 }].into_iter().collect();
    rig.refused(Request::SetHardware(hw), Error::DuplicatePin(4));

    rig.run(10);
    assert!(rig.kb.pins().touched().is_empty());
}

#[test]
fn stopping_a_probe_resumes_typing() {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    rig.ok(Request::SetHardware(direct(&[7])));
    rig.set_keys(0, &[kc::A]);
    rig.ok(Request::StartProbe(pins(&[7, 8])));
    rig.kb.set_key(0, true);
    rig.run(5);
    assert!(rig.out().is_empty());
    rig.ok(Request::StopProbe);
    rig.run(2);
    assert_eq!(rig.out(), ["00:04"]);
}

#[test]
fn everything_survives_reboot_after_save_only() {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    let hw = direct(&[7]);
    let hold_tap = Action::HoldTap { hold: Basic::MomentaryLayer(1), tap: Basic::Key(kc::SPACE), profile: 1 };
    let meta = Meta { name: "Test pad".try_into().unwrap(), controller: "pico".try_into().unwrap() };
    let shape = KeyGeometry { x: 0, y: 150, w: 100, h: 200, r: -150 };
    let steps = [MacroStep::Tap(kc::A), MacroStep::DelayMs(300)];
    let configure = |rig: &mut Rig| {
        rig.ok(Request::SetHardware(hw.clone()));
        rig.ok(Request::SetLayerCount(2));
        rig.ok(Request::SetActions { layer: 1, pos: 0, actions: [hold_tap].into_iter().collect() });
        rig.ok(Request::SetMeta(meta.clone()));
        rig.ok(Request::SetLayout { start: 0, keys: [shape].into_iter().collect() });
        rig.ok(Request::SetMacro { index: 3, start: 0, steps: steps.into_iter().collect() });
    };

    configure(&mut rig);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetHardware), Response::Hardware(hardware(MatrixConfig::None)));

    configure(&mut rig);
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetHardware), Response::Hardware(hw));
    assert_eq!(rig.kb.request(Request::GetLayerCount), Response::LayerCount(2));
    assert_eq!(rig.first_actions(1)[..2], [hold_tap, Action::Transparent]);
    assert_eq!(rig.kb.request(Request::GetMeta), Response::Meta(meta));
    assert_eq!(
        rig.kb.request(Request::GetLayout { start: 0 }),
        Response::Layout { total: 1, keys: [shape].into_iter().collect() }
    );
    assert_eq!(
        rig.kb.request(Request::GetMacro { index: 3, start: 0 }),
        Response::Macro { total: 2, steps: steps.into_iter().collect() }
    );
}

#[test]
fn power_cut_during_save_keeps_previous_configuration() {
    let mut rig = Rig::wires(&[]);
    rig.set_keys(0, &[kc::A]);
    rig.ok(Request::Save);
    rig.set_keys(0, &[kc::B]);
    rig.ok(Request::Save);

    rig.set_keys(0, &[kc::C]);
    rig.kb.flash().fail_after_writes(Some(0));
    rig.refused(Request::Save, Error::Storage);
    rig.kb.flash().fail_after_writes(None);

    rig.kb.reboot();
    assert_eq!(rig.first_actions(0)[0], Action::key(kc::B));

    // The next save must still work and win.
    rig.set_keys(0, &[kc::D]);
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.first_actions(0)[0], Action::key(kc::D));
}

#[test]
fn factory_reset_erases_everything() {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    rig.ok(Request::SetHardware(direct(&[7])));
    rig.ok(Request::Save);
    rig.ok(Request::FactoryReset);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetHardware), Response::Hardware(hardware(MatrixConfig::None)));
}

#[test]
fn macros_can_be_edited_independently() {
    let mut rig = Rig::wires(&[]);
    let taps = |keys: &[u8]| keys.iter().map(|k| MacroStep::Tap(*k)).collect::<jmk_proto::Vec<_, 32>>();
    let read = |rig: &mut Rig, index| match rig.kb.request(Request::GetMacro { index, start: 0 }) {
        Response::Macro { steps, .. } => steps,
        other => panic!("expected macro, got {other:?}"),
    };
    rig.ok(Request::SetMacro { index: 0, start: 0, steps: taps(&[1, 2, 3]) });
    rig.ok(Request::SetMacro { index: 2, start: 0, steps: taps(&[7, 8]) });
    rig.ok(Request::SetMacro { index: 1, start: 0, steps: taps(&[4, 5, 6]) });
    // Shrinking and growing one macro leaves its neighbours alone.
    rig.ok(Request::SetMacro { index: 0, start: 0, steps: taps(&[9]) });
    rig.ok(Request::SetMacro { index: 1, start: 3, steps: taps(&[10]) });
    assert_eq!(read(&mut rig, 0), taps(&[9]));
    assert_eq!(read(&mut rig, 1), taps(&[4, 5, 6, 10]));
    assert_eq!(read(&mut rig, 2), taps(&[7, 8]));
    rig.refused(Request::SetMacro { index: 0, start: 5, steps: taps(&[1]) }, Error::OutOfRange);
    rig.refused(Request::SetMacro { index: 16, start: 0, steps: taps(&[1]) }, Error::OutOfRange);

    // The pool is shared and bounded.
    let chunk = taps(&[1; 32]);
    for part in 0..15 {
        rig.ok(Request::SetMacro { index: 5, start: part * 32, steps: chunk.clone() });
    }
    rig.refused(Request::SetMacro { index: 5, start: 480, steps: chunk }, Error::Full);
}

#[test]
fn macro_key_types_text() {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    rig.ok(Request::SetHardware(direct(&[7])));
    rig.ok(Request::SetActions { layer: 0, pos: 0, actions: [Action::Basic(Basic::Macro(0))].into_iter().collect() });
    let steps = [MacroStep::Tap(kc::A), MacroStep::Tap(kc::B)];
    rig.ok(Request::SetMacro { index: 0, start: 0, steps: steps.into_iter().collect() });
    rig.kb.set_key(0, true);
    rig.run(30);
    assert_eq!(rig.out(), ["00:04", "00:", "00:05", "00:"]);
}

#[test]
fn macro_holds_a_modifier_waits_and_goes_on() {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    rig.ok(Request::SetHardware(direct(&[7])));
    rig.ok(Request::SetActions { layer: 0, pos: 0, actions: [Action::Basic(Basic::Macro(2))].into_iter().collect() });
    let steps = [
        MacroStep::Press(0xe1),
        MacroStep::DelayMs(30),
        MacroStep::Tap(0x0b),
        MacroStep::Release(0xe1),
        MacroStep::DelayMs(30),
        MacroStep::Tap(0x0c),
    ];
    rig.ok(Request::SetMacro { index: 2, start: 0, steps: steps.into_iter().collect() });
    rig.kb.set_key(0, true);
    rig.run(110);
    rig.kb.set_key(0, false);
    rig.run(100);
    assert_eq!(rig.out(), ["02:", "02:0b", "02:", "00:", "00:0c", "00:"]);
}

#[test]
fn encoder_clicks_tap_their_positions() {
    let mut rig = Rig::new(Wiring { encoders: vec![(10, 11)], ..Wiring::direct(&[7]) });
    let mut hw = direct(&[7]);
    hw.encoders = [EncoderConfig { a: 10, b: 11, steps_per_detent: 4 }].into_iter().collect();
    rig.ok(Request::SetHardware(hw));
    // Position 0 is the key, 1 counter-clockwise, 2 clockwise.
    rig.set_keys(0, &[kc::A, kc::J, kc::K]);
    rig.kb.turn_encoder(0, true);
    rig.kb.turn_encoder(0, true);
    rig.kb.turn_encoder(0, false);
    assert_eq!(rig.out(), ["00:0e", "00:", "00:0e", "00:", "00:0d", "00:"]);
}

/// The mock Cheapino's switches after its twelve keys: pressing the knob, and
/// the two contacts that turning it closes.
const PRESS: usize = 12;
const TURN_A: usize = 13;
const TURN_B: usize = 14;

const CHEAPINO_KNOB: Encoder = Encoder {
    a: Contact::Link { driven: 5, sensed: 0 },
    b: Contact::Link { driven: 4, sensed: 0 },
    steps_per_detent: 4,
};

/// A small Cheapino v2, with that board's pins: a duplex matrix of twelve keys,
/// and a knob whose contacts are crossings of the same columns with a row of its
/// own. Each position types its own key, from A on: the knob's press P (0x13), its
/// contacts Q (0x14) and R (0x15), a click counter-clockwise S (0x16) and clockwise
/// T (0x17).
fn cheapino() -> Rig {
    const COLS: [Pin; 3] = [6, 5, 4];
    const KNOB_ROW: Pin = 0;
    let mut wires = vec![];
    for row in [3, 1] {
        for col in COLS {
            wires.push(Wire::Diode { anode: col, cathode: row });
            wires.push(Wire::Diode { anode: row, cathode: col });
        }
    }
    wires.extend(COLS.map(|col| Wire::Diode { anode: KNOB_ROW, cathode: col }));
    let mut rig = Rig::wires(&wires);
    rig.ok(Request::SetHardware(hardware(MatrixConfig::Matrix {
        rows: pins(&[3, 1, KNOB_ROW]),
        cols: pins(&COLS),
        diodes: DiodeDirection::Both,
    })));
    rig.ok(Request::SetEncoders([CHEAPINO_KNOB].into_iter().collect()));
    for pos in 0..20u8 {
        let actions = [Action::key(kc::A + pos)].into_iter().collect();
        rig.ok(Request::SetActions { layer: 0, pos: pos.into(), actions });
    }
    // The first scan reads where the knob rests.
    rig.run(1);
    rig
}

/// Close (`true`) or open switches one after the other, `ms` apart. Returns what was typed.
fn play(rig: &mut Rig, ms: u64, steps: &[(usize, bool)]) -> Vec<String> {
    for (switch, closed) in steps {
        rig.kb.set_key(*switch, *closed);
        rig.run(ms);
    }
    rig.run(20);
    rig.out()
}

#[test]
fn a_cheapino_types_its_keys_and_the_press_of_its_knob() {
    let mut rig = cheapino();
    // Both keys at a crossing of a column that the knob uses too.
    assert_eq!(play(&mut rig, 20, &[(2, true), (2, false)]), ["00:05", "00:"]);
    assert_eq!(play(&mut rig, 20, &[(3, true), (3, false)]), ["00:0e", "00:"]);
    // The press is a key like any other: down for as long as it is held.
    assert_eq!(play(&mut rig, 300, &[(PRESS, true)]), ["00:13"]);
    assert_eq!(play(&mut rig, 20, &[(PRESS, false)]), ["00:"]);
}

#[test]
fn a_cheapino_knob_taps_once_per_click() {
    let mut rig = cheapino();
    // The contact that closes and opens first gives the direction, as on pins of their own.
    let click = [(TURN_A, true), (TURN_B, true), (TURN_A, false), (TURN_B, false)];
    assert_eq!(play(&mut rig, 10, &click), ["00:17", "00:"]);
    let click_back = [(TURN_B, true), (TURN_A, true), (TURN_B, false), (TURN_A, false)];
    assert_eq!(play(&mut rig, 10, &click_back), ["00:16", "00:"]);
}

#[test]
fn a_bouncing_cheapino_knob_still_taps_once_per_click() {
    let mut rig = cheapino();
    let bounces = [(TURN_A, true), (TURN_B, true), (TURN_A, false), (TURN_A, true), (TURN_A, false), (TURN_A, true)];
    assert_eq!(play(&mut rig, 1, &[&bounces[..], &[(TURN_A, false), (TURN_B, false)]].concat()), ["00:17", "00:"]);
}

#[test]
fn a_cheapino_knob_turned_half_a_click_and_back_types_nothing() {
    let mut rig = cheapino();
    let there_and_back = [(TURN_A, true), (TURN_B, true), (TURN_B, false), (TURN_A, false)];
    assert_eq!(play(&mut rig, 10, &there_and_back), [""; 0]);
}

#[test]
fn a_cheapino_knob_turns_while_a_key_in_its_column_is_held() {
    let mut rig = cheapino();
    // The keys at 2 and 3 share the columns of B and A.
    for (key, typed) in [(2, "05"), (3, "0e")] {
        assert_eq!(play(&mut rig, 20, &[(key, true)]), [format!("00:{typed}")]);
        let click = [(TURN_A, true), (TURN_B, true), (TURN_A, false), (TURN_B, false)];
        assert_eq!(play(&mut rig, 10, &click), [format!("00:{typed},17"), format!("00:{typed}")]);
        assert_eq!(play(&mut rig, 20, &[(key, false)]), ["00:"]);
    }
}

#[test]
fn a_knob_turned_too_fast_loses_no_click_and_stays_in_step() {
    let mut rig = cheapino();
    let click = [(TURN_A, true), (TURN_B, true), (TURN_A, false), (TURN_B, false)];
    let click_back = [(TURN_B, true), (TURN_A, true), (TURN_B, false), (TURN_A, false)];
    // It rests in two dents, so the keyboard knows where they are.
    for _ in 0..2 {
        play(&mut rig, 10, &click);
        rig.run(600);
    }
    // Both contacts close between two scans.
    rig.kb.set_key(TURN_A, true);
    assert_eq!(play(&mut rig, 10, &click[1..]), ["00:17", "00:"]);
    // The very next click back counts.
    assert_eq!(play(&mut rig, 10, &click_back), ["00:16", "00:"]);
    assert_eq!(play(&mut rig, 10, &click), ["00:17", "00:"]);
}

#[test]
fn a_knob_held_halfway_still_taps_once_per_click() {
    let mut rig = cheapino();
    let click = [(TURN_A, true), (TURN_B, true), (TURN_A, false), (TURN_B, false)];
    for _ in 0..3 {
        assert_eq!(play(&mut rig, 600, &click[..2]), [""; 0]);
        assert_eq!(play(&mut rig, 600, &click[2..]), ["00:17", "00:"]);
    }
}

#[test]
fn a_knob_in_the_matrix_with_two_steps_per_click_taps_at_each() {
    let mut rig = cheapino();
    let knob = Encoder { steps_per_detent: 2, ..CHEAPINO_KNOB };
    rig.ok(Request::SetEncoders([knob].into_iter().collect()));
    rig.run(1);
    // It rests with both contacts closed after one click, and open after the next.
    assert_eq!(play(&mut rig, 10, &[(TURN_A, true), (TURN_B, true)]), ["00:17", "00:"]);
    assert_eq!(play(&mut rig, 10, &[(TURN_A, false), (TURN_B, false)]), ["00:17", "00:"]);
}

#[test]
fn a_knob_in_the_matrix_that_rests_halfway_types_nothing_at_the_start() {
    let mut rig = cheapino();
    rig.kb.set_key(TURN_A, true);
    rig.run(20);
    let knob = Encoder { steps_per_detent: 1, ..CHEAPINO_KNOB };
    rig.ok(Request::SetEncoders([knob].into_iter().collect()));
    rig.run(20);
    assert_eq!(rig.out(), [""; 0]);
    assert_eq!(play(&mut rig, 10, &[(TURN_B, true)]), ["00:17", "00:"]);
}

#[test]
fn a_knob_needs_two_contacts_of_its_own() {
    let mut rig = cheapino();
    let knob = |a, b| Request::SetEncoders([Encoder { a, b, steps_per_detent: 4 }].into_iter().collect());
    let Encoder { a, b, .. } = CHEAPINO_KNOB;
    rig.refused(knob(a, Contact::Supply(9)), Error::OutOfRange);
    rig.refused(knob(a, Contact::Link { driven: 9, sensed: 0 }), Error::OutOfRange);
    rig.refused(knob(a, a), Error::OutOfRange);
    rig.refused(Request::SetEncoders([CHEAPINO_KNOB; 2].into_iter().collect()), Error::OutOfRange);
    let kept = Response::Encoders([CHEAPINO_KNOB].into_iter().collect());
    assert_eq!(rig.kb.request(Request::GetEncoders), kept);
    rig.ok(knob(b, a));
    // On pins of their own, those have to be free.
    rig.refused(knob(Contact::Ground(9), Contact::Ground(9)), Error::DuplicatePin(9));
    rig.refused(knob(Contact::Ground(9), Contact::Ground(4)), Error::DuplicatePin(4));
    rig.ok(knob(Contact::Ground(9), Contact::Ground(10)));
}

#[test]
fn encoders_set_with_the_hardware_go_into_the_list() {
    let mut rig = Rig::new(Wiring { encoders: vec![(10, 11)], ..Wiring::direct(&[7]) });
    let mut hw = direct(&[7]);
    hw.encoders = [EncoderConfig { a: 10, b: 11, steps_per_detent: 4 }].into_iter().collect();
    rig.ok(Request::SetHardware(hw));
    assert_eq!(rig.kb.request(Request::GetHardware), Response::Hardware(direct(&[7])));
    let knob = Encoder { a: Contact::Ground(10), b: Contact::Ground(11), steps_per_detent: 4 };
    let listed = Response::Encoders([knob].into_iter().collect());
    assert_eq!(rig.kb.request(Request::GetEncoders), listed);
    // Older configurators send the rest of the wiring after it.
    let more = [MatrixConfig::Direct { pins: pins(&[8]), active_high: false }].into_iter().collect();
    rig.ok(Request::SetMoreWiring(more));
    assert_eq!(rig.kb.request(Request::GetEncoders), listed);
}

#[test]
fn a_knob_turns_the_wheel_a_notch_a_click() {
    let mut rig = Rig::new(Wiring { encoders: vec![(10, 11)], ..Wiring::direct(&[7]) });
    let mut hw = direct(&[7]);
    hw.encoders = [EncoderConfig { a: 10, b: 11, steps_per_detent: 4 }].into_iter().collect();
    rig.ok(Request::SetHardware(hw));
    let wheel = |direction: Direction| Action::Basic(Basic::MouseWheel(direction));
    // Position 0 is the key, 1 counter-clockwise, 2 clockwise.
    let actions = [Action::key(kc::A), wheel(Direction::Down), wheel(Direction::Up)].into_iter().collect();
    rig.ok(Request::SetActions { layer: 0, pos: 0, actions });
    rig.kb.turn_encoder(0, true);
    rig.kb.turn_encoder(0, true);
    rig.kb.turn_encoder(0, false);
    rig.run(10);
    assert_eq!(rig.out(), ["mouse 0 0,0 1,0", "mouse 0 0,0 1,0", "mouse 0 0,0 -1,0"]);
}

#[test]
fn a_knob_on_the_other_half_turns_the_wheel() {
    let (mut left, mut right) = split_pair();
    run_both(&mut left, &mut right, 600);
    let wheel_up = Action::Basic(Basic::MouseWheel(Direction::Up));
    for half in [&mut left, &mut right] {
        half.ok(Request::SetActions { layer: 0, pos: 7, actions: [wheel_up].into_iter().collect() });
    }
    left.out();
    right.out();
    right.kb.turn_encoder(0, true);
    run_both(&mut left, &mut right, 10);
    assert_eq!(left.out(), ["mouse 0 0,0 1,0"]);
    assert!(right.out().is_empty());
}

#[test]
fn a_fast_knob_on_the_other_half_loses_no_notches() {
    let (mut left, mut right) = split_pair();
    run_both(&mut left, &mut right, 600);
    let wheel_up = Action::Basic(Basic::MouseWheel(Direction::Up));
    for half in [&mut left, &mut right] {
        half.ok(Request::SetActions { layer: 0, pos: 7, actions: [wheel_up].into_iter().collect() });
    }
    left.out();
    right.out();
    // Clicks made between two messages reach the typing half together.
    for _ in 0..3 {
        right.kb.turn_encoder(0, true);
    }
    run_both(&mut left, &mut right, 20);
    assert_eq!(left.out(), ["mouse 0 0,0 3,0"]);
}

/// Two halves of three direct-wired keys each, joined by a cable and both
/// plugged into the computer. Both hold the same keymap.
fn split_pair() -> (Rig, Rig) {
    let link = LinkConfig::Uart { tx: 0, rx: 1 };
    let mut left = Rig::new(Wiring::direct(&[2, 3, 4]));
    let mut right =
        Rig { kb: VirtualKeyboard::new(Wiring { encoders: vec![(10, 11)], ..Wiring::direct(&[2, 3, 4]) }, [2; 8]) };
    VirtualKeyboard::connect(&mut left.kb, &mut right.kb);
    left.ok(Request::SetHardware(HardwareConfig {
        split: SplitConfig::Half { link, offset: 0 },
        ..direct(&[2, 3, 4])
    }));
    right.ok(Request::SetHardware(HardwareConfig {
        split: SplitConfig::Half { link, offset: 3 },
        encoders: [EncoderConfig { a: 10, b: 11, steps_per_detent: 4 }].into_iter().collect(),
        ..direct(&[2, 3, 4])
    }));
    // Left keys are positions 0..3, right keys 3..6, right encoder 6 and 7.
    for half in [&mut left, &mut right] {
        half.set_keys(0, &[kc::A, kc::B, kc::C, kc::D, kc::E, kc::F, kc::J, kc::K]);
    }
    (left, right)
}

#[test]
fn a_cable_with_one_data_wire_is_a_link_of_its_own() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    let link = LinkConfig::Wire { pin: 5 };
    rig.ok(Request::SetHardware(HardwareConfig { split: SplitConfig::Half { link, offset: 0 }, ..direct(&[2, 3, 4]) }));
    // The wire's pin is taken like any other: no key can be on it.
    let clash = HardwareConfig { split: SplitConfig::Half { link, offset: 0 }, ..direct(&[2, 3, 5]) };
    assert!(matches!(rig.kb.request(Request::SetHardware(clash)), Response::Error(_)));
}

fn run_both(left: &mut Rig, right: &mut Rig, ms: u64) {
    for _ in 0..ms {
        right.run(1);
        left.run(1);
    }
}

fn split_status(rig: &mut Rig) -> SplitStatus {
    match rig.kb.request(Request::GetSplitStatus) {
        Response::SplitStatus(status) => status,
        other => panic!("unexpected reply {other:?}"),
    }
}

#[test]
fn with_both_halves_on_usb_only_the_first_one_types() {
    let (mut left, mut right) = split_pair();
    run_both(&mut left, &mut right, 600);
    let status = split_status(&mut left);
    assert_eq!(
        (status.connected, status.remote_positions, status.leading, status.sync, status.peer_uid),
        (true, 5, true, SplitSync::Same, [2; 8])
    );
    let status = split_status(&mut right);
    assert_eq!((status.connected, status.remote_positions, status.leading, status.peer_uid), (true, 3, false, [1; 8]));

    left.kb.set_key(0, true);
    right.kb.set_key(2, true);
    run_both(&mut left, &mut right, 5);
    right.kb.set_key(2, false);
    run_both(&mut left, &mut right, 10);
    assert_eq!(left.out(), ["00:04", "00:04,09", "00:04"]);
    assert!(right.out().is_empty(), "nothing is typed twice");

    right.kb.turn_encoder(0, true);
    run_both(&mut left, &mut right, 5);
    assert_eq!(left.out(), ["00:04,0e", "00:04"]);
    assert!(right.out().is_empty());
}

#[test]
fn a_half_whose_setup_was_just_changed_does_not_type_a_key_twice() {
    let (mut left, mut right) = split_pair();
    run_both(&mut left, &mut right, 600);
    // Setting the right half up again makes it start afresh. A key pressed
    // on it straight away is typed by the left half only, as before.
    let link = LinkConfig::Uart { tx: 0, rx: 1 };
    right.ok(Request::SetHardware(HardwareConfig {
        split: SplitConfig::Half { link, offset: 3 },
        encoders: [EncoderConfig { a: 10, b: 11, steps_per_detent: 4 }].into_iter().collect(),
        ..direct(&[2, 3, 4])
    }));
    left.out();
    right.out();
    right.kb.set_key(0, true);
    run_both(&mut left, &mut right, 400);
    assert_eq!(left.out(), ["00:07"]);
    assert!(right.out().is_empty(), "nothing is typed twice");
}

#[test]
fn whichever_half_has_the_computer_types_for_both() {
    let (mut left, mut right) = split_pair();
    run_both(&mut left, &mut right, 10);
    left.kb.set_key(0, true);
    run_both(&mut left, &mut right, 10);
    assert_eq!(left.out(), ["00:04"]);

    // Only the right half's USB cable stays in: it takes over, and the key
    // still held on the left half arrives through it.
    left.kb.set_usb(false);
    run_both(&mut left, &mut right, 120);
    assert!(split_status(&mut right).leading);
    assert!(!split_status(&mut left).leading);
    assert_eq!(right.out(), ["00:04"]);
    right.kb.set_key(1, true);
    run_both(&mut left, &mut right, 10);
    assert_eq!(right.out(), ["00:04,08"]);
    right.kb.turn_encoder(0, true);
    run_both(&mut left, &mut right, 5);
    assert_eq!(right.out(), ["00:04,08,0e", "00:04,08"]);
    assert!(left.out().is_empty());

    // Back on both cables the first half types again and the other lets go.
    left.kb.set_usb(true);
    run_both(&mut left, &mut right, 120);
    assert_eq!(right.out(), ["00:"]);
    assert_eq!(left.out(), ["00:08"]);
}

#[test]
fn while_the_computer_sleeps_the_half_plugged_into_it_types_so_either_half_can_wake_it() {
    let (mut left, mut right) = split_pair();
    // Only the right half is plugged into the computer.
    left.kb.set_usb(false);
    run_both(&mut left, &mut right, 120);
    assert!(split_status(&mut right).leading);

    // The computer sleeps. The first half has no computer at all, so the
    // right half keeps typing, and a key on the left half reaches the
    // computer through it: on a real bus that report wakes the computer.
    right.kb.set_computer_asleep(true);
    run_both(&mut left, &mut right, 120);
    assert!(split_status(&mut right).leading, "the half with the sleeping computer types");
    assert!(!split_status(&mut left).leading);
    left.kb.set_key(0, true);
    run_both(&mut left, &mut right, 10);
    assert_eq!(right.out(), ["00:04"]);

    // Awake again, nothing changes: it still types.
    right.kb.set_computer_asleep(false);
    run_both(&mut left, &mut right, 120);
    assert!(split_status(&mut right).leading);
}

#[test]
fn without_the_cable_each_half_types_its_own_keys() {
    let (mut left, mut right) = split_pair();
    run_both(&mut left, &mut right, 10);
    right.kb.set_key(0, true);
    run_both(&mut left, &mut right, 10);
    assert_eq!(left.out(), ["00:07"]);
    assert!(right.out().is_empty());

    left.kb.set_cable(false);
    run_both(&mut left, &mut right, 400);
    assert_eq!(left.out(), ["00:"], "the other half's keys are let go");
    let status = split_status(&mut left);
    assert!(!status.connected && status.leading);
    assert!(split_status(&mut right).leading);
    right.kb.set_key(0, false);
    right.kb.set_key(1, true);
    left.kb.set_key(2, true);
    run_both(&mut left, &mut right, 10);
    assert_eq!(right.out(), ["00:08"]);
    assert_eq!(left.out(), ["00:06"]);
    left.kb.set_key(2, false);
    run_both(&mut left, &mut right, 10);
    left.out();

    // Plugged back in, the key that is still held comes back by itself,
    // now through the first half.
    left.kb.set_cable(true);
    run_both(&mut left, &mut right, 100);
    assert_eq!(left.out(), ["00:08"]);
    assert_eq!(right.out(), ["00:"]);
}

fn saved_pair() -> (Rig, Rig) {
    let (mut left, mut right) = split_pair();
    left.ok(Request::Save);
    right.ok(Request::Save);
    run_both(&mut left, &mut right, 1000);
    assert_eq!(split_status(&mut left).sync, SplitSync::Same);
    assert_eq!(split_status(&mut right).sync, SplitSync::Same);
    (left, right)
}

#[test]
fn a_saved_change_reaches_the_other_half_through_the_cable() {
    let (mut left, mut right) = saved_pair();
    assert_eq!((split_status(&mut left).revision, split_status(&mut right).revision), (1, 1));
    // Three layers and a macro, so it takes a good number of pieces.
    left.ok(Request::SetLayerCount(3));
    left.set_keys(0, &[kc::Z, kc::B, kc::C, kc::D, kc::E, kc::F, kc::J, kc::K]);
    left.set_keys(2, &[kc::N1]);
    left.ok(Request::SetMacro { index: 1, start: 0, steps: [MacroStep::Tap(kc::N0)].into_iter().collect() });
    left.ok(Request::SetLayerColors([0, 3, 5].into_iter().collect()));
    left.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(right.first_actions(0)[0], Action::key(kc::Z));
    assert_eq!(right.first_actions(2)[0], Action::key(kc::N1));
    assert_eq!(right.kb.request(Request::GetLayerColors), left.kb.request(Request::GetLayerColors));
    assert_eq!(
        right.kb.request(Request::GetMacro { index: 1, start: 0 }),
        left.kb.request(Request::GetMacro { index: 1, start: 0 })
    );
    let (l, r) = (split_status(&mut left), split_status(&mut right));
    assert_eq!((l.sync, r.sync), (SplitSync::Same, SplitSync::Same));
    assert_eq!((l.revision, r.revision, l.digest), (2, 2, r.digest));
    // The other half saved it by itself, and alone it types the new key.
    right.kb.reboot();
    right.kb.set_cable(false);
    run_both(&mut left, &mut right, 400);
    left.kb.set_key(0, true);
    left.run(10);
    assert_eq!(left.out(), ["00:1d"]);
    assert_eq!(right.first_actions(0)[0], Action::key(kc::Z));
}

#[test]
fn second_rectangles_of_keys_are_kept_with_the_layout() {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    let key = |x| KeyGeometry { x, y: 0, w: 125, h: 200, r: 0 };
    let layout = |keys: &[KeyGeometry]| Request::SetLayout { start: 0, keys: keys.iter().copied().collect() };
    let iso = KeyPart { key: 1, x: -25, y: 0, w: 150, h: 100 };
    let caps = KeyPart { key: 0, x: 0, y: 0, w: 175, h: 100 };
    let parts = |list: &[KeyPart]| list.iter().copied().collect::<jmk_proto::KeyParts>();
    assert_eq!(rig.kb.request(Request::GetKeyParts), Response::KeyParts(parts(&[])));

    // Only for keys the layout has, in order, each once.
    rig.refused(Request::SetKeyParts(parts(&[iso])), Error::OutOfRange);
    rig.ok(layout(&[key(0), key(125), key(250)]));
    rig.refused(Request::SetKeyParts(parts(&[iso, caps])), Error::OutOfRange);
    rig.refused(Request::SetKeyParts(parts(&[iso, iso])), Error::OutOfRange);
    rig.refused(Request::SetKeyParts(parts(&[KeyPart { key: 3, ..iso }])), Error::OutOfRange);
    rig.ok(Request::SetKeyParts(parts(&[caps, iso])));
    assert_eq!(rig.kb.request(Request::GetKeyParts), Response::KeyParts(parts(&[caps, iso])));

    // Kept through a restart once saved.
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetKeyParts), Response::KeyParts(parts(&[caps, iso])));

    // Replacing keys drops their parts: an older app that knows nothing of
    // them leaves no stray rectangle behind.
    rig.ok(Request::SetLayout { start: 1, keys: [key(125)].into_iter().collect() });
    assert_eq!(rig.kb.request(Request::GetKeyParts), Response::KeyParts(parts(&[caps])));
    rig.ok(layout(&[key(0)]));
    assert_eq!(rig.kb.request(Request::GetKeyParts), Response::KeyParts(parts(&[])));
}

#[test]
fn the_second_rectangles_of_keys_reach_the_other_half() {
    let (mut left, mut right) = saved_pair();
    let digest = split_status(&mut left).digest;
    let keys: jmk_proto::Vec<KeyGeometry, 16> =
        (0..8).map(|i| KeyGeometry { x: i * 100, y: 0, w: 100, h: 100, r: 0 }).collect();
    let iso: jmk_proto::KeyParts = [KeyPart { key: 5, x: -25, y: 0, w: 150, h: 100 }].into_iter().collect();
    left.ok(Request::SetLayout { start: 0, keys: keys.clone() });
    left.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    let without = split_status(&mut left).digest;
    assert_ne!(without, digest);
    // The digest counts them: a keymap that differs only in them differs.
    left.ok(Request::SetKeyParts(iso.clone()));
    assert_ne!(split_status(&mut left).digest, without);
    left.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(right.kb.request(Request::GetKeyParts), Response::KeyParts(iso));
    let (l, r) = (split_status(&mut left), split_status(&mut right));
    assert_eq!((l.sync, r.sync, l.digest), (SplitSync::Same, SplitSync::Same, r.digest));
}

#[test]
fn a_half_without_a_computer_keeps_what_it_fetched_through_a_power_cut() {
    let (mut left, mut right) = saved_pair();
    left.kb.set_usb(false);
    run_both(&mut left, &mut right, 300);
    right.set_keys(0, &[kc::A, kc::Z]);
    right.ok(Request::Save);
    // Asked at once, the half does not claim an agreement from before the save.
    assert_ne!(split_status(&mut right).sync, SplitSync::Same);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(split_status(&mut right).sync, SplitSync::Same);
    left.kb.set_cable(false);
    left.kb.reboot();
    left.kb.set_usb(true);
    // A half listens for the other one for a moment before it types alone.
    left.run(250);
    left.kb.set_key(1, true);
    left.run(10);
    assert_eq!(left.out(), ["00:1d"]);
}

#[test]
fn unsaved_changes_on_a_half_without_a_computer_do_not_block_the_other_half() {
    let (mut left, mut right) = saved_pair();
    // Edited, not saved, and then its USB cable is pulled: nobody can save this any more.
    left.set_keys(0, &[kc::N1]);
    left.kb.set_usb(false);
    run_both(&mut left, &mut right, 300);
    right.set_keys(0, &[kc::A, kc::Z]);
    right.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(split_status(&mut right).sync, SplitSync::Same);
    assert_eq!(left.first_actions(0)[..2], [Action::key(kc::A), Action::key(kc::Z)]);
}

#[test]
fn a_half_without_a_computer_hands_out_what_it_saved_not_what_it_left_unsaved() {
    let (mut left, mut right) = saved_pair();
    left.kb.set_cable(false);
    run_both(&mut left, &mut right, 400);
    left.set_keys(0, &[kc::Z]);
    left.ok(Request::Save);
    left.set_keys(0, &[kc::N1]);
    left.kb.set_usb(false);
    left.kb.set_cable(true);
    run_both(&mut left, &mut right, 2000);
    assert_eq!(right.first_actions(0)[0], Action::key(kc::Z));
    assert_eq!(left.first_actions(0)[0], Action::key(kc::Z));
    assert_eq!(split_status(&mut right).sync, SplitSync::Same);
}

/// Loading the save again used to leave the scanner as it was: the knob was
/// back in the configuration, but turning it typed nothing until a restart.
#[test]
fn a_half_that_goes_back_to_what_it_saved_scans_with_the_saved_wiring() {
    let (mut left, mut right) = saved_pair();
    right.kb.set_cable(false);
    run_both(&mut left, &mut right, 400);
    right.set_keys(0, &[kc::Z]);
    right.ok(Request::Save);
    // Not saved: another keymap, and the knob taken out.
    right.set_keys(0, &[kc::N1]);
    let saved = right.kb.request(Request::GetEncoders);
    right.ok(Request::SetEncoders(Default::default()));
    right.kb.set_usb(false);
    right.kb.set_cable(true);
    // The other half asks for the saved keymap, so this one loads it again.
    run_both(&mut left, &mut right, 2000);
    assert_eq!(right.first_actions(0)[0], Action::key(kc::Z));
    assert_eq!(right.kb.request(Request::GetEncoders), saved);
    left.out();
    right.kb.turn_encoder(0, true);
    run_both(&mut left, &mut right, 50);
    assert_eq!(left.out(), [format!("00:{:02x}", kc::K), "00:".into()]);
}

/// The scanner starts over and never reports that the key was let go. If the
/// half did not forget it too, it would go on telling the other one that the key
/// is held, and that one would press it once the cable had been out for a moment.
#[test]
fn a_key_held_while_a_half_goes_back_to_what_it_saved_does_not_stay_held() {
    let (mut left, mut right) = saved_pair();
    right.kb.set_cable(false);
    run_both(&mut left, &mut right, 400);
    right.set_keys(0, &[kc::Z]);
    right.ok(Request::Save);
    // Not saved: another keymap, and the keys wired the other way round.
    right.set_keys(0, &[kc::N1]);
    let link = LinkConfig::Uart { tx: 0, rx: 1 };
    right.ok(Request::SetHardware(HardwareConfig {
        split: SplitConfig::Half { link, offset: 3 },
        ..direct(&[4, 3, 2])
    }));
    right.kb.set_usb(false);
    run_both(&mut left, &mut right, 400);
    right.kb.set_key(0, true);
    right.kb.set_cable(true);
    // The other half asks for the saved keymap, so this one loads it again.
    run_both(&mut left, &mut right, 2000);
    assert_eq!(right.first_actions(0)[0], Action::key(kc::Z));
    right.kb.set_key(0, false);
    run_both(&mut left, &mut right, 50);
    left.out();
    right.kb.set_cable(false);
    run_both(&mut left, &mut right, 400);
    right.kb.set_cable(true);
    run_both(&mut left, &mut right, 400);
    assert!(left.out().is_empty(), "no key is held any more");
}

/// The unsaved light's pin used to stay driven, with nothing left in the
/// configuration to let it go.
#[test]
fn a_half_that_goes_back_to_what_it_saved_lets_go_of_an_unsaved_lights_pin() {
    let (mut left, mut right) = saved_pair();
    right.kb.set_cable(false);
    run_both(&mut left, &mut right, 400);
    // Lit by a low pin, so the pin of a light that is off is high.
    let on_caps = Indicator { led: Indicator::BOARD, shows: Shows::CapsLock, hue: 0, sat: 0 };
    let light_on = |pin| Request::SetIndicators(Indicators { active_low: true, ..indicators(Some(pin), &[on_caps]) });
    right.ok(light_on(20));
    right.set_keys(0, &[kc::Z]);
    right.ok(Request::Save);
    // Not saved: another keymap, and the light on another pin.
    right.set_keys(0, &[kc::N1]);
    right.ok(light_on(21));
    run_both(&mut left, &mut right, 40);
    assert!(right.kb.pins().drives_high(21));
    right.kb.set_usb(false);
    right.kb.set_cable(true);
    // The other half asks for the saved keymap, so this one loads it again.
    run_both(&mut left, &mut right, 2000);
    assert_eq!(right.first_actions(0)[0], Action::key(kc::Z));
    assert!(!right.kb.pins().drives_high(21));
    assert!(right.kb.pins().drives_high(20));
}

/// The unsaved pin used to stay driven, and the lights got no power from the
/// saved one.
#[test]
fn a_half_that_goes_back_to_what_it_saved_powers_its_lights_from_the_saved_pin() {
    let (mut left, mut right) = saved_pair();
    right.kb.set_cable(false);
    run_both(&mut left, &mut right, 400);
    let mut always_lit = lighting(Effect::Solid, Effect::Solid);
    always_lit.leds = [Led { key: 3, x: 0, y: 0 }].into_iter().collect();
    right.ok(Request::SetLighting(always_lit));
    right.ok(Request::SetLightPower(Some(20)));
    right.set_keys(0, &[kc::Z]);
    right.ok(Request::Save);
    // Not saved: another keymap, and the lights' power on another pin.
    right.set_keys(0, &[kc::N1]);
    right.ok(Request::SetLightPower(Some(21)));
    run_both(&mut left, &mut right, 40);
    assert!(right.kb.pins().drives_high(21));
    right.kb.set_usb(false);
    right.kb.set_cable(true);
    // The other half asks for the saved keymap, so this one loads it again.
    run_both(&mut left, &mut right, 2000);
    assert_eq!(right.first_actions(0)[0], Action::key(kc::Z));
    assert!(!right.kb.pins().drives_high(21));
    assert!(right.kb.pins().drives_high(20));
}

#[test]
fn a_factory_reset_switches_the_lights_power_off() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    let mut always_lit = lighting(Effect::Solid, Effect::Solid);
    always_lit.leds = [Led { key: 0, x: 0, y: 0 }].into_iter().collect();
    rig.ok(Request::SetLighting(always_lit));
    rig.ok(Request::SetLightPower(Some(20)));
    rig.run(40);
    assert!(rig.kb.pins().drives_high(20));
    rig.ok(Request::FactoryReset);
    rig.run(40);
    assert!(!rig.kb.pins().drives_high(20));
}

#[test]
fn a_change_that_is_not_saved_stays_on_its_half() {
    let (mut left, mut right) = saved_pair();
    left.set_keys(0, &[kc::Z]);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(right.first_actions(0)[0], Action::key(kc::A));
    assert_eq!(split_status(&mut right).sync, SplitSync::Unknown);
}

#[test]
fn a_half_changed_while_apart_brings_the_other_up_to_date() {
    let (mut left, mut right) = saved_pair();
    left.kb.set_cable(false);
    run_both(&mut left, &mut right, 400);
    // The second half is the one that changes this time, twice.
    right.set_keys(0, &[kc::TAB]);
    right.ok(Request::Save);
    right.set_keys(0, &[kc::Z]);
    right.ok(Request::Save);
    // Both lose power before they meet again.
    left.kb.reboot();
    right.kb.reboot();
    left.kb.set_cable(true);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(left.first_actions(0)[0], Action::key(kc::Z));
    let (l, r) = (split_status(&mut left), split_status(&mut right));
    assert_eq!((l.sync, r.sync, l.revision, r.revision), (SplitSync::Same, SplitSync::Same, 3, 3));
}

#[test]
fn two_halves_changed_while_apart_wait_for_the_user() {
    let (mut left, mut right) = saved_pair();
    left.kb.set_cable(false);
    run_both(&mut left, &mut right, 400);
    left.set_keys(0, &[kc::TAB]);
    left.ok(Request::Save);
    right.set_keys(0, &[kc::Z]);
    right.ok(Request::Save);
    left.kb.set_cable(true);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(
        (split_status(&mut left).sync, split_status(&mut right).sync),
        (SplitSync::Conflict, SplitSync::Conflict)
    );
    assert_eq!(left.first_actions(0)[0], Action::key(kc::TAB));
    assert_eq!(right.first_actions(0)[0], Action::key(kc::Z));

    // Asked on the first half, the user keeps the other half's keymap.
    left.ok(Request::ResolveSplit { keep_this: false });
    run_both(&mut left, &mut right, 1500);
    assert_eq!(left.first_actions(0)[0], Action::key(kc::Z));
    assert_eq!((split_status(&mut left).sync, split_status(&mut right).sync), (SplitSync::Same, SplitSync::Same));
}

#[test]
fn the_user_can_keep_the_keymap_of_the_half_they_are_asked_on() {
    let (mut left, mut right) = saved_pair();
    left.kb.set_cable(false);
    run_both(&mut left, &mut right, 400);
    left.set_keys(0, &[kc::TAB]);
    left.ok(Request::Save);
    right.set_keys(0, &[kc::Z]);
    right.ok(Request::Save);
    left.kb.set_cable(true);
    run_both(&mut left, &mut right, 1500);
    left.ok(Request::ResolveSplit { keep_this: true });
    run_both(&mut left, &mut right, 1500);
    assert_eq!(right.first_actions(0)[0], Action::key(kc::TAB));
    assert_eq!(split_status(&mut right).sync, SplitSync::Same);
    // The choice is spent: the next change moves the usual way.
    right.set_keys(0, &[kc::N1]);
    right.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(left.first_actions(0)[0], Action::key(kc::N1));
}

#[test]
fn a_keymap_survives_a_noisy_cable() {
    let (mut left, mut right) = saved_pair();
    left.set_keys(0, &[kc::Z]);
    left.ok(Request::Save);
    for _ in 0..1500 {
        run_both(&mut left, &mut right, 1);
        right.kb.inject_link_bytes(&[0x4A, 0x07, 0x13]);
    }
    run_both(&mut left, &mut right, 1500);
    assert_eq!(right.first_actions(0)[0], Action::key(kc::Z));
}

#[test]
fn a_watching_configurator_sees_positions_of_the_whole_keyboard() {
    let (mut left, mut right) = split_pair();
    left.ok(Request::WatchKeys(true));
    right.ok(Request::WatchKeys(true));
    run_both(&mut left, &mut right, 10);
    left.events();
    right.events();
    right.kb.set_key(1, true);
    run_both(&mut left, &mut right, 10);
    let key = Event::Key { pos: 4, pressed: true };
    assert!(left.events().contains(&key));
    assert!(right.events().contains(&key));
}

#[test]
fn garbage_on_the_cable_is_ignored() {
    let (mut left, mut right) = split_pair();
    run_both(&mut left, &mut right, 10);
    // Noise, a frame with a wrong checksum claiming key 0 is down, an
    // impossible length, and a frame cut short.
    left.kb.inject_link_bytes(&[0xFF, 0x00, 0x4A, 0x03, 0x01, 0x03, 0x01, 0x00, 0x4A, 0xF0, 0x4A, 0x03, 0x01]);
    run_both(&mut left, &mut right, 10);
    assert!(left.out().is_empty());
    // The link recovers and real key presses still arrive.
    right.kb.set_key(1, true);
    run_both(&mut left, &mut right, 120);
    assert_eq!(left.out(), ["00:08"]);
}

#[test]
fn split_link_is_refused_where_the_chip_cannot_do_it() {
    let mut rig = Rig::wires(&[]);
    let hw = HardwareConfig {
        split: SplitConfig::Half { link: LinkConfig::Ble { main: true }, offset: 0 },
        ..hardware(MatrixConfig::None)
    };
    rig.refused(Request::SetHardware(hw), Error::Unsupported);
}

#[test]
fn a_held_pin_is_seen_as_grounded_by_the_board_at_the_other_end_of_a_wire() {
    let mut a = VirtualKeyboard::new(Wiring::direct(&[7]), [1; 8]);
    let mut b = VirtualKeyboard::new(Wiring::direct(&[7]), [2; 8]);
    VirtualKeyboard::connect_wired(&mut a, &mut b, &[(0, 1), (1, 0)]);
    let grounded = |kb: &mut VirtualKeyboard| {
        kb.advance(40);
        let mut assembler = jmk_proto::frame::Assembler::new();
        let mut last = None;
        for report in kb.take_reports() {
            if let Some(Ok(jmk_proto::DeviceMessage::Event(Event::Probe(contacts)))) = assembler.push(&report) {
                last = Some(contacts.to_vec());
            }
        }
        last
    };
    assert_eq!(b.request(Request::StartProbe((0..10).collect())), Response::Ok);
    assert_eq!(grounded(&mut b), None);

    assert_eq!(a.request(Request::HoldLow(Some(0))), Response::Ok);
    assert_eq!(grounded(&mut b), Some(vec![Contact::Ground(1)]));
    // Holding another pin lets go of the first.
    assert_eq!(a.request(Request::HoldLow(Some(1))), Response::Ok);
    assert_eq!(grounded(&mut b), Some(vec![Contact::Ground(0)]));
    assert_eq!(a.request(Request::HoldLow(Some(5))), Response::Ok);
    assert_eq!(grounded(&mut b), Some(vec![]));

    // A held pin stops the keys; letting go brings them back.
    a.request(Request::SetHardware(direct(&[7])));
    a.request(Request::SetActions { layer: 0, pos: 0, actions: [Action::key(kc::A)].into_iter().collect() });
    assert_eq!(a.request(Request::HoldLow(Some(0))), Response::Ok);
    a.set_key(0, true);
    a.advance(10);
    assert!(a.take_host_events().is_empty());
    assert_eq!(a.request(Request::HoldLow(None)), Response::Ok);
    a.advance(10);
    assert_eq!(a.take_host_events().len(), 1);
    // Reserved pins are never driven.
    let mut hw = direct(&[7]);
    hw.reserved_pins = [3].into_iter().collect();
    a.request(Request::SetHardware(hw));
    assert_eq!(a.request(Request::HoldLow(Some(3))), Response::Error(Error::ReservedPin(3)));
}

fn lighting(keys: Effect, underglow: Effect) -> LightingConfig {
    let zone = |effect| LightZone { effect, hue: 0, sat: 255, val: 255, speed: 100 };
    let leds = [Led { key: 0, x: 0, y: 0 }, Led { key: 1, x: 128, y: 0 }, Led { key: Led::UNDERGLOW, x: 255, y: 0 }];
    LightingConfig {
        pin: Some(9),
        order: ColorOrder::Grb,
        limit: 255,
        leds: leds.into_iter().collect(),
        keys: zone(keys),
        underglow: zone(underglow),
    }
}

#[test]
fn lights_show_each_zones_colour_in_the_chains_order() {
    let mut rig = Rig::wires(&[Wire::Ground(2), Wire::Ground(3)]);
    rig.ok(Request::SetHardware(direct(&[2, 3])));
    let mut config = lighting(Effect::Solid, Effect::Off);
    config.limit = 51;
    rig.ok(Request::SetLighting(config.clone()));
    rig.run(30);
    // Red at a fifth of full brightness, sent green first.
    assert_eq!(rig.kb.pins().lights(), [[0, 51, 0], [0, 51, 0], [0, 0, 0]]);

    config.order = ColorOrder::Rgb;
    config.underglow = LightZone { effect: Effect::Solid, hue: 0, sat: 0, val: 255, speed: 0 };
    rig.ok(Request::SetLighting(config));
    rig.run(30);
    assert_eq!(rig.kb.pins().lights(), [[51, 0, 0], [51, 0, 0], [51, 51, 51]]);
}

/// Key 0 switches layer 1 on and off, key 1 layer 2. Key lights red, underglow a rainbow.
fn lit_layers() -> Rig {
    use jmk_core::Basic;
    let mut rig = Rig::wires(&[Wire::Ground(2), Wire::Ground(3)]);
    rig.ok(Request::SetHardware(direct(&[2, 3])));
    rig.ok(Request::SetLayerCount(3));
    let toggles = [1, 2].map(|layer| Action::Basic(Basic::ToggleLayer(layer)));
    rig.ok(Request::SetActions { layer: 0, pos: 0, actions: toggles.into_iter().collect() });
    rig.ok(Request::SetLighting(lighting(Effect::Solid, Effect::Rainbow)));
    rig
}

fn tap(rig: &mut Rig, key: usize) {
    rig.kb.set_key(key, true);
    rig.run(20);
    rig.kb.set_key(key, false);
    rig.run(50);
}

#[test]
fn a_layer_can_have_lights_of_its_own() {
    let mut rig = lit_layers();
    let blue = LightZone { effect: Effect::Solid, hue: 172, sat: 255, val: 255, speed: 0 };
    let mut lights = LayerLights::default();
    lights[1] = LayerLight::Own { keys: blue, underglow: LightZone::default() };
    rig.ok(Request::SetLayerLights(lights));
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetLayerLights), Response::LayerLights(lights));
    rig.run(30);
    let red = [0, 255, 0];
    assert_eq!(rig.kb.pins().lights()[0], red);
    tap(&mut rig, 0);
    assert_eq!(rig.kb.pins().lights(), [[0, 0, 255], [0, 0, 255], [0; 3]]);
    // Layer 2 on top of it shows what the base shows.
    tap(&mut rig, 1);
    assert_eq!(rig.kb.pins().lights()[0], red);
    tap(&mut rig, 1);
    tap(&mut rig, 0);
    assert_eq!(rig.kb.pins().lights()[0], red);
}

#[test]
fn a_layer_can_tint_the_lights_in_its_colour() {
    let mut rig = lit_layers();
    let mut lights = LayerLights::default();
    lights[1] = LayerLight::Tint;
    rig.ok(Request::SetLayerLights(lights));
    rig.run(30);
    let base = rig.kb.pins().lights()[0];
    tap(&mut rig, 0);
    let tinted = rig.kb.pins().lights();
    assert_ne!(tinted[0], base);
    // The rainbow is steady in the same colour.
    assert_eq!(tinted[0], tinted[2]);
    rig.run(500);
    assert_eq!(rig.kb.pins().lights(), tinted);
    // Another colour for the layer shows at once.
    rig.ok(Request::SetLayerColors([0, 3].into_iter().collect()));
    rig.run(30);
    assert_ne!(rig.kb.pins().lights()[0], tinted[0]);
}

/// Key 0 does this, key 1 holds layer 1. Both keys and the underglow are red.
fn light_key(key: jmk_core::LightKey) -> Rig {
    use jmk_core::Basic;
    let mut rig = lit_layers();
    let actions = [Action::Basic(Basic::Lighting(key)), Action::Basic(Basic::MomentaryLayer(1))];
    rig.ok(Request::SetActions { layer: 0, pos: 0, actions: actions.into_iter().collect() });
    rig.ok(Request::SetLighting(lighting(Effect::Solid, Effect::Solid)));
    rig.ok(Request::Save);
    rig.run(30);
    rig
}

#[test]
fn a_key_switches_the_lights_off_and_on_and_that_is_kept() {
    let mut rig = light_key(jmk_core::LightKey::Toggle);
    let lit = rig.kb.pins().lights();
    tap(&mut rig, 0);
    assert_eq!(rig.kb.pins().lights(), [[0; 3]; 3]);
    assert_eq!(rig.kb.request(Request::GetLightsOff), Response::LightsOff(true));
    // Saved by itself once nothing more is pressed.
    rig.run(3100);
    rig.kb.reboot();
    rig.run(50);
    assert_eq!(rig.kb.request(Request::GetLightsOff), Response::LightsOff(true));
    tap(&mut rig, 0);
    assert_eq!(rig.kb.pins().lights(), lit);
}

#[test]
fn keys_step_the_effect_colour_and_brightness() {
    use jmk_core::LightKey;
    let zone = |key: LightKey, taps: usize| {
        let mut rig = light_key(key);
        for _ in 0..taps {
            tap(&mut rig, 0);
        }
        let Response::Lighting(config) = rig.kb.request(Request::GetLighting) else { panic!() };
        assert_eq!(config.keys, config.underglow);
        config.keys
    };
    let red = lighting(Effect::Solid, Effect::Solid).keys;
    assert_eq!(zone(LightKey::NextEffect, 1).effect, Effect::Breathing);
    assert_eq!(zone(LightKey::PreviousEffect, 1).effect, Effect::Ripple);
    // Around, never to dark.
    assert_eq!(zone(LightKey::NextEffect, 5), red);
    assert_eq!(zone(LightKey::NextHue, 2).hue, red.hue + 16);
    assert_eq!(zone(LightKey::PreviousHue, 1).hue, red.hue.wrapping_sub(8));
    assert_eq!(zone(LightKey::LessColor, 1).sat, red.sat - 17);
    assert_eq!(zone(LightKey::Dimmer, 1).val, red.val - 17);
    assert_eq!(zone(LightKey::Dimmer, 30).val, 17);
    assert_eq!(zone(LightKey::Brighter, 1).val, 255);
}

#[test]
fn a_layer_can_light_the_keys_it_changes() {
    let mut rig = light_key(jmk_core::LightKey::Toggle);
    let mut lights = LayerLights::default();
    lights[1] = LayerLight::Keys;
    rig.ok(Request::SetLayerLights(lights));
    // On layer 1 key 0 is the letter A, and key 1, which holds it, see-through.
    rig.ok(Request::SetActions {
        layer: 1,
        pos: 0,
        actions: [Action::key(4), Action::Transparent].into_iter().collect(),
    });
    let base = rig.kb.pins().lights();
    rig.kb.set_key(1, true);
    rig.run(50);
    let held = rig.kb.pins().lights();
    assert!(held[0] != [0; 3] && held[0] != base[0], "{held:?}");
    assert_eq!(held[1], [0; 3]);
    assert_eq!(held[2], base[2]);
    // The same as on the base, or nothing, is no reason to light up.
    let toggle = Action::Basic(jmk_core::Basic::Lighting(jmk_core::LightKey::Toggle));
    for same in [toggle, Action::NONE] {
        rig.ok(Request::SetActions { layer: 1, pos: 0, actions: [same].into_iter().collect() });
        rig.run(50);
        assert_eq!(rig.kb.pins().lights()[0], [0; 3]);
    }
    rig.kb.set_key(1, false);
    rig.run(50);
    assert_eq!(rig.kb.pins().lights(), base);
}

#[test]
fn a_light_key_on_a_layer_shows_what_it_does() {
    use jmk_core::{
        Basic,
        LightKey,
    };
    let mut rig = light_key(LightKey::Toggle);
    let mut lights = LayerLights::default();
    lights[1] = LayerLight::Keys;
    rig.ok(Request::SetLayerLights(lights));
    let hue = Action::Basic(Basic::Lighting(LightKey::NextHue));
    rig.ok(Request::SetActions { layer: 1, pos: 0, actions: [hue].into_iter().collect() });
    rig.kb.set_key(1, true);
    rig.run(50);
    assert_eq!(rig.kb.pins().lights()[1], [0; 3]);
    tap(&mut rig, 0);
    let shown = rig.kb.pins().lights();
    assert_eq!(shown[0], shown[1]);
    assert_ne!(shown[1], [0; 3]);
    rig.run(2000);
    assert_eq!(rig.kb.pins().lights()[1], [0; 3]);
}

#[test]
fn lights_that_are_given_up_go_dark() {
    // A chain keeps the colours it was last sent: issue #13, where the light
    // stayed on after its pin was changed to a wrong one.
    let mut rig = Rig::wires(&[Wire::Ground(2), Wire::Ground(3)]);
    rig.ok(Request::SetHardware(direct(&[2, 3])));
    let mut config = lighting(Effect::Solid, Effect::Solid);
    rig.ok(Request::SetLighting(config.clone()));
    rig.run(30);
    let red = [0, 255, 0];
    assert_eq!(rig.kb.pins().chain(9), [red; 3]);

    // Fewer lights: the ones left off go dark.
    config.leds.truncate(1);
    rig.ok(Request::SetLighting(config.clone()));
    rig.run(30);
    assert_eq!(rig.kb.pins().chain(9), [red, [0; 3], [0; 3]]);

    // Another data pin: the chain on the old one goes dark.
    config.pin = Some(10);
    rig.ok(Request::SetLighting(config.clone()));
    rig.run(30);
    assert_eq!(rig.kb.pins().chain(9), [[0; 3]; 3]);
    assert_eq!(rig.kb.pins().chain(10), [red]);

    // No lights at all.
    config.leds.clear();
    rig.ok(Request::SetLighting(config));
    rig.run(30);
    assert_eq!(rig.kb.pins().chain(10), [[0; 3]]);
}

#[test]
fn a_pressed_key_lights_its_own_light_and_the_underglow() {
    let mut rig = Rig::wires(&[Wire::Ground(2), Wire::Ground(3)]);
    rig.ok(Request::SetHardware(direct(&[2, 3])));
    rig.ok(Request::SetLighting(lighting(Effect::Reactive, Effect::Reactive)));
    rig.run(30);
    assert_eq!(rig.kb.pins().lights(), [[0, 0, 0]; 3]);
    rig.kb.set_key(1, true);
    rig.run(25);
    let lit = rig.kb.pins().lights();
    assert_eq!(lit[0], [0, 0, 0]);
    assert!(lit[1][1] > 150 && lit[2][1] > 150, "{lit:?}");
    rig.run(1000);
    assert_eq!(rig.kb.pins().lights(), [[0, 0, 0]; 3]);
}

#[test]
fn one_light_can_be_shown_alone_to_find_it() {
    let mut rig = Rig::wires(&[Wire::Ground(2)]);
    rig.ok(Request::SetLighting(lighting(Effect::Solid, Effect::Solid)));
    rig.ok(Request::IdentifyLed(Some(2)));
    rig.run(30);
    let lit = rig.kb.pins().lights();
    assert_eq!((lit[0], lit[1]), ([0; 3], [0; 3]));
    assert!(lit[2].iter().all(|part| *part > 0));
    rig.refused(Request::IdentifyLed(Some(3)), Error::OutOfRange);
    rig.ok(Request::IdentifyLed(None));
    rig.run(30);
    assert_eq!(rig.kb.pins().lights()[0], [0, 255, 0]);
}

#[test]
fn the_light_pin_cannot_double_as_a_key_pin() {
    let mut rig = Rig::wires(&[Wire::Ground(2)]);
    rig.ok(Request::SetHardware(direct(&[2, 3])));
    let mut config = lighting(Effect::Solid, Effect::Off);
    config.pin = Some(3);
    rig.refused(Request::SetLighting(config.clone()), Error::DuplicatePin(3));
    config.pin = Some(9);
    rig.ok(Request::SetLighting(config));
    rig.refused(Request::SetHardware(direct(&[2, 9])), Error::DuplicatePin(9));
    rig.refused(Request::StartProbe(pins(&[2, 9])), Error::ReservedPin(9));
    rig.refused(Request::HoldLow(Some(9)), Error::ReservedPin(9));
    // The data pin belongs to the light driver; scanning leaves it alone.
    rig.run(50);
    assert!(!rig.kb.pins().touched().contains(&9));
}

#[test]
fn lighting_is_saved_and_a_save_from_before_lighting_still_loads() {
    let mut rig = Rig::wires(&[Wire::Ground(2)]);
    rig.ok(Request::SetHardware(direct(&[2])));
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetLighting), Response::Lighting(LightingConfig::NONE));

    let config = lighting(Effect::Rainbow, Effect::Breathing);
    rig.ok(Request::SetLighting(config.clone()));
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetLighting), Response::Lighting(config));
    assert_eq!(rig.kb.request(Request::GetHardware), Response::Hardware(direct(&[2])));
    // The chain is driven again after the restart without being asked.
    rig.run(30);
    assert_eq!(rig.kb.pins().lights().len(), 3);
}

#[test]
fn what_the_lights_show_follows_to_the_other_half() {
    let (mut left, mut right) = saved_pair();
    for half in [&mut left, &mut right] {
        half.ok(Request::SetLighting(lighting(Effect::Off, Effect::Off)));
        half.ok(Request::Save);
    }
    run_both(&mut left, &mut right, 1000);
    let mut wanted = lighting(Effect::Breathing, Effect::Solid);
    // The chain is each half's own: this one has a light fewer.
    wanted.leds.pop();
    left.ok(Request::SetLighting(wanted.clone()));
    left.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    let Response::Lighting(got) = right.kb.request(Request::GetLighting) else { panic!() };
    assert_eq!((got.keys, got.underglow), (wanted.keys, wanted.underglow));
    assert_eq!(got.leds.len(), 3);
    assert_eq!((split_status(&mut left).sync, split_status(&mut right).sync), (SplitSync::Same, SplitSync::Same));
}

#[test]
fn the_lights_of_each_layer_follow_to_the_other_half() {
    let (mut left, mut right) = saved_pair();
    let mut lights = LayerLights::default();
    lights[1] = LayerLight::Tint;
    left.ok(Request::SetLayerLights(lights));
    left.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(right.kb.request(Request::GetLayerLights), Response::LayerLights(lights));
    assert_eq!((split_status(&mut left).sync, split_status(&mut right).sync), (SplitSync::Same, SplitSync::Same));
}

#[test]
fn a_light_key_on_either_half_changes_both() {
    use jmk_core::{
        Basic,
        LightKey,
    };
    // Key 1 of the right half is position 4.
    for (on_left, key, pos) in [(true, 0, 0), (false, 1, 4)] {
        let (mut left, mut right) = saved_pair();
        let toggle = Action::Basic(Basic::Lighting(LightKey::Toggle));
        for half in [&mut left, &mut right] {
            half.ok(Request::SetLighting(lighting(Effect::Solid, Effect::Solid)));
            half.ok(Request::SetActions { layer: 0, pos, actions: [toggle].into_iter().collect() });
            half.ok(Request::Save);
        }
        run_both(&mut left, &mut right, 1500);
        for down in [true, false] {
            if on_left { &mut left } else { &mut right }.kb.set_key(key, down);
            run_both(&mut left, &mut right, 60);
        }
        for half in [&mut left, &mut right] {
            assert_eq!(half.kb.request(Request::GetLightsOff), Response::LightsOff(true));
        }
        // Both save it and still agree.
        run_both(&mut left, &mut right, 5000);
        assert_eq!((split_status(&mut left).sync, split_status(&mut right).sync), (SplitSync::Same, SplitSync::Same));
        for mut half in [left, right] {
            half.kb.reboot();
            assert_eq!(half.kb.request(Request::GetLightsOff), Response::LightsOff(true));
        }
    }
}

#[test]
fn the_lights_of_both_halves_answer_to_keys_of_either_and_move_as_one() {
    let (mut left, mut right) = saved_pair();
    // The right half has been running for half a breath longer.
    right.kb.advance(1160);
    let mut slow = lighting(Effect::Breathing, Effect::Reactive);
    slow.keys.speed = 10;
    for half in [&mut left, &mut right] {
        half.ok(Request::SetLighting(slow.clone()));
    }
    for _ in 0..5 {
        run_both(&mut left, &mut right, 300);
        let level = |rig: &Rig| rig.kb.pins().lights()[0][1] as i32;
        assert!((level(&left) - level(&right)).abs() <= 4, "breathing in step: {} and {}", level(&left), level(&right));
    }

    // A key of the half that types lights the other half's underglow too,
    // and the other way round.
    for (typed_on_left, key) in [(true, 0), (false, 1)] {
        run_both(&mut left, &mut right, 700);
        assert_eq!((left.kb.pins().lights()[2], right.kb.pins().lights()[2]), ([0; 3], [0; 3]));
        if typed_on_left { &mut left } else { &mut right }.kb.set_key(key, true);
        run_both(&mut left, &mut right, 60);
        assert_ne!(left.kb.pins().lights()[2], [0; 3]);
        assert_ne!(right.kb.pins().lights()[2], [0; 3]);
        if typed_on_left { &mut left } else { &mut right }.kb.set_key(key, false);
    }
}

#[test]
fn a_ripple_runs_from_the_pressed_key_across_both_halves() {
    let (mut left, mut right) = saved_pair();
    // Six keys in a row, a gap between the halves: their middles sit at
    // 18, 55, 91 (left) and 164, 200, 237 (right) across.
    let key = |x| KeyGeometry { x, y: 0, w: 100, h: 100, r: 0 };
    let row = [key(0), key(100), key(200), key(400), key(500), key(600)];
    left.ok(Request::SetLayout { start: 0, keys: row.into_iter().collect() });
    left.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    let lit_under = |keys: [u8; 3], xs: [u8; 3]| {
        let mut config = lighting(Effect::Ripple, Effect::Off);
        config.leds = keys.into_iter().zip(xs).map(|(key, x)| Led { key, x, y: 18 }).collect();
        config
    };
    left.ok(Request::SetLighting(lit_under([0, 1, 2], [18, 55, 91])));
    right.ok(Request::SetLighting(lit_under([3, 4, 5], [164, 200, 237])));
    right.ok(Request::SetLightPower(Some(20)));
    run_both(&mut left, &mut right, 100);
    assert!(!right.kb.pins().drives_high(20), "dark chains get no power");

    left.kb.set_key(0, true);
    let bright = |rig: &Rig| rig.kb.pins().lights().iter().map(|rgb| rgb[1]).collect::<Vec<_>>();
    run_both(&mut left, &mut right, 60);
    assert!(bright(&left)[0] > 150, "{:?}", bright(&left));
    assert_eq!(bright(&right), [0, 0, 0]);
    // About 300 units a second at speed 100: past the right half's first
    // light first, its last one later, the left half's dark by then.
    run_both(&mut left, &mut right, 440);
    let (l, r) = (bright(&left), bright(&right));
    assert!(r[0] > 0 && r[2] == 0 && l[0] == 0, "{l:?} {r:?}");
    assert!(right.kb.pins().drives_high(20));
    run_both(&mut left, &mut right, 250);
    let r = bright(&right);
    assert!(r[2] > 0 && r[0] == 0, "{r:?}");
    // Dark again, and the power off once it stayed dark a while.
    run_both(&mut left, &mut right, 1500);
    assert_eq!(bright(&right), [0, 0, 0]);
    run_both(&mut left, &mut right, 3000);
    assert!(!right.kb.pins().drives_high(20));
}

#[test]
fn the_light_power_pin_is_kept_apart_from_the_wiring() {
    let mut rig = Rig::wires(&[Wire::Ground(2), Wire::Ground(3)]);
    rig.ok(Request::SetHardware(direct(&[2, 3])));
    assert_eq!(rig.kb.request(Request::SetLightPower(Some(3))), Response::Error(Error::DuplicatePin(3)));
    rig.ok(Request::SetLightPower(Some(20)));
    assert_eq!(rig.kb.request(Request::GetLightPower), Response::LightPower(Some(20)));
    rig.ok(Request::SetLighting(lighting(Effect::Solid, Effect::Off)));
    rig.run(30);
    assert!(rig.kb.pins().drives_high(20));
    rig.ok(Request::SetLightPower(None));
    rig.run(30);
    assert!(!rig.kb.pins().drives_high(20));
}

fn indicators(pin: Option<Pin>, list: &[Indicator]) -> Indicators {
    Indicators { pin, active_low: false, list: list.iter().copied().collect() }
}

#[test]
fn one_light_shows_the_top_layers_colour_and_caps_lock_over_it_dimmed() {
    let mut rig = Rig::wires(&[Wire::Ground(2), Wire::Ground(3)]);
    rig.ok(Request::SetHardware(direct(&[2, 3])));
    rig.ok(Request::SetLayerCount(2));
    rig.ok(Request::SetActions {
        layer: 0,
        pos: 0,
        actions: [Action::Basic(Basic::MomentaryLayer(1))].into_iter().collect(),
    });
    rig.ok(Request::SetLighting(lighting(Effect::Solid, Effect::Off)));
    // The first light: the top layer's colour, and white at half over it
    // while caps lock is on.
    let layer = Indicator { led: 0, shows: Shows::TopLayer, hue: 0, sat: 0 };
    let caps = Indicator { led: 0, shows: Shows::CapsLock, hue: 0, sat: 0 };
    rig.ok(Request::SetIndicators(indicators(None, &[layer, caps])));
    rig.ok(Request::SetIndicatorLevels([255, 128].into_iter().collect()));
    rig.run(30);
    // On the base, which has no colour, it keeps its effect (red, as GRB).
    assert_eq!(rig.kb.pins().lights()[0], [0, 255, 0]);

    // Layer 1 has no colour of its own: the first one, amber.
    rig.kb.set_key(0, true);
    rig.run(30);
    assert_eq!(rig.kb.pins().lights()[0], [167, 255, 11]);
    rig.kb.set_locks(0b010);
    rig.run(30);
    assert_eq!(rig.kb.pins().lights()[0], [128, 128, 128]);
    rig.kb.set_locks(0);

    // A colour chosen for layer 1, the fourth: red.
    rig.ok(Request::SetLayerColors([0, 4].into_iter().collect()));
    rig.run(30);
    assert_eq!(rig.kb.pins().lights()[0], [73, 255, 73]);
    rig.kb.set_key(0, false);
    rig.run(30);
    assert_eq!(rig.kb.pins().lights()[0], [0, 255, 0]);

    // The base given a colour shows it too; the levels are saved.
    rig.ok(Request::SetLayerColors([4, 4].into_iter().collect()));
    rig.run(30);
    assert_eq!(rig.kb.pins().lights()[0], [73, 255, 73]);
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(
        rig.kb.request(Request::GetIndicatorLevels),
        Response::IndicatorLevels([255, 128].into_iter().collect())
    );
}

#[test]
fn a_light_shows_caps_lock_or_a_layer_instead_of_its_effect() {
    let mut rig = Rig::wires(&[Wire::Ground(2), Wire::Ground(3)]);
    rig.ok(Request::SetHardware(HardwareConfig { reserved_pins: pins(&[25]), ..direct(&[2, 3]) }));
    rig.ok(Request::SetLayerCount(2));
    rig.ok(Request::SetActions {
        layer: 0,
        pos: 0,
        actions: [Action::Basic(Basic::MomentaryLayer(1))].into_iter().collect(),
    });
    rig.ok(Request::SetLighting(lighting(Effect::Solid, Effect::Off)));
    // The first light of the chain turns blue with caps lock; the board's
    // own light, on a reserved pin, is on while layer 1 is.
    let caps = Indicator { led: 0, shows: Shows::CapsLock, hue: 172, sat: 255 };
    let layer = Indicator { led: Indicator::BOARD, shows: Shows::Layer(1), hue: 0, sat: 0 };
    let wanted = indicators(Some(25), &[caps, layer]);
    rig.ok(Request::SetIndicators(wanted.clone()));
    rig.run(30);
    assert_eq!(rig.kb.pins().lights()[0], [0, 255, 0]);
    assert!(!rig.kb.pins().drives_high(25));

    rig.kb.set_locks(0b010);
    rig.kb.set_key(0, true);
    rig.run(30);
    assert_eq!(rig.kb.pins().lights()[..2], [[0, 0, 255], [0, 255, 0]]);
    assert!(rig.kb.pins().drives_high(25));
    rig.kb.set_locks(0);
    rig.kb.set_key(0, false);
    rig.run(30);
    assert_eq!(rig.kb.pins().lights()[0], [0, 255, 0]);
    assert!(!rig.kb.pins().drives_high(25));

    // A light that is lit by a low pin; it is saved with the rest.
    rig.ok(Request::SetIndicators(Indicators { active_low: true, ..wanted.clone() }));
    rig.run(30);
    assert!(rig.kb.pins().drives_high(25));
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetIndicators), Response::Indicators(Indicators { active_low: true, ..wanted }));

    // Its pin cannot be a key's or the chain's, and is never probed.
    rig.refused(Request::SetIndicators(indicators(Some(3), &[])), Error::DuplicatePin(3));
    rig.refused(Request::SetIndicators(indicators(Some(9), &[])), Error::DuplicatePin(9));
    rig.refused(Request::StartProbe(pins(&[24, 25])), Error::ReservedPin(25));
}

#[test]
fn the_half_that_does_not_type_shows_the_layers_and_locks_of_the_one_that_does() {
    let (mut left, mut right) = saved_pair();
    for half in [&mut left, &mut right] {
        half.ok(Request::SetLayerCount(2));
        half.ok(Request::SetActions {
            layer: 0,
            pos: 0,
            actions: [Action::Basic(Basic::MomentaryLayer(1))].into_iter().collect(),
        });
    }
    let on_layer = Indicator { led: Indicator::BOARD, shows: Shows::Layer(1), hue: 0, sat: 0 };
    let on_caps = Indicator { led: Indicator::BOARD, shows: Shows::CapsLock, hue: 0, sat: 0 };
    right.ok(Request::SetIndicators(indicators(Some(20), &[on_layer, on_caps])));
    run_both(&mut left, &mut right, 600);
    assert!(!right.kb.pins().drives_high(20));

    left.kb.set_key(0, true);
    run_both(&mut left, &mut right, 40);
    assert!(right.kb.pins().drives_high(20), "the layer held on the other half");
    left.kb.set_key(0, false);
    run_both(&mut left, &mut right, 40);
    assert!(!right.kb.pins().drives_high(20));
    left.kb.set_locks(0b010);
    run_both(&mut left, &mut right, 40);
    assert!(right.kb.pins().drives_high(20), "caps lock, which only the typing half hears of");
}

#[test]
fn macro_names_are_saved_and_follow_to_the_other_half() {
    let mut rig = Rig::wires(&[Wire::Ground(2)]);
    rig.ok(Request::SetHardware(direct(&[2])));
    let name = |text: &str| -> jmk_proto::String<16> { text.try_into().unwrap() };
    assert_eq!(rig.kb.request(Request::GetMacroName { index: 3 }), Response::MacroName(name("")));
    // A keymap without names reads the same as before macros had any.
    let unnamed = split_status(&mut rig).digest;
    rig.ok(Request::SetMacroName { index: 3, name: name("Copy all") });
    assert_ne!(split_status(&mut rig).digest, unnamed);
    rig.ok(Request::SetMacroName { index: 3, name: name("") });
    assert_eq!(split_status(&mut rig).digest, unnamed);
    rig.ok(Request::SetMacroName { index: 3, name: name("Copy all") });
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetMacroName { index: 3 }), Response::MacroName(name("Copy all")));
    assert_eq!(rig.kb.request(Request::GetMacroName { index: 16 }), Response::Error(Error::OutOfRange));

    let (mut left, mut right) = saved_pair();
    left.ok(Request::SetMacroName { index: 0, name: name("Hello") });
    left.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(right.kb.request(Request::GetMacroName { index: 0 }), Response::MacroName(name("Hello")));
}

#[test]
fn letter_rows_are_saved_and_follow_to_the_other_half() {
    let mut rig = Rig::wires(&[Wire::Ground(2)]);
    rig.ok(Request::SetHardware(direct(&[2])));
    let rows = |top: &[u8]| -> jmk_proto::LetterRows {
        [top.iter().copied().collect(), [7, 8].into_iter().collect(), Default::default()]
    };
    assert_eq!(rig.kb.request(Request::GetLetterRows), Response::LetterRows(Default::default()));
    // A keyboard that was never told reads the same as before the rows existed.
    let untold = split_status(&mut rig).digest;
    rig.ok(Request::SetLetterRows(rows(&[0, 1, 2])));
    assert_ne!(split_status(&mut rig).digest, untold);
    rig.ok(Request::SetLetterRows(Default::default()));
    assert_eq!(split_status(&mut rig).digest, untold);
    rig.ok(Request::SetLetterRows(rows(&[0, 1, 2])));
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetLetterRows), Response::LetterRows(rows(&[0, 1, 2])));

    let (mut left, mut right) = saved_pair();
    left.ok(Request::SetLetterRows(rows(&[4, 5])));
    left.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(right.kb.request(Request::GetLetterRows), Response::LetterRows(rows(&[4, 5])));
}

#[test]
fn combo_options_are_saved_and_follow_to_the_other_half() {
    use jmk_core::{
        Action,
        Combo,
        ComboOptions,
    };
    let combo =
        |keys: &[u16]| Combo { keys: keys.iter().copied().collect(), action: Action::key(0x29), timeout_ms: 50 };
    let set = |layers: u32, sequence: bool| {
        Request::SetComboOptions([ComboOptions { layers, sequence }].into_iter().collect())
    };
    let got =
        |layers: u32, sequence: bool| Response::ComboOptions([ComboOptions { layers, sequence }].into_iter().collect());
    let mut rig = Rig::wires(&[Wire::Ground(2)]);
    rig.ok(Request::SetHardware(direct(&[2])));
    assert_eq!(rig.kb.request(Request::GetComboOptions), Response::ComboOptions(Default::default()));
    // Options need a combo to belong to.
    assert_eq!(rig.kb.request(set(0b10, true)), Response::Error(Error::OutOfRange));

    // A combo of more keys than firmware before the options could hold.
    rig.ok(Request::SetCombos([combo(&[0, 1, 2, 3, 4, 5, 6, 7])].into_iter().collect()));
    // Without options the keymap reads the same as before they existed.
    let plain = split_status(&mut rig).digest;
    rig.ok(set(0b10, true));
    assert_ne!(split_status(&mut rig).digest, plain);
    rig.ok(set(0, false));
    assert_eq!(split_status(&mut rig).digest, plain);
    rig.ok(set(0b10, true));
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetComboOptions), got(0b10, true));
    // Taking the combo away takes its options along.
    rig.ok(Request::SetCombos(Default::default()));
    assert_eq!(rig.kb.request(Request::GetComboOptions), Response::ComboOptions(Default::default()));

    let (mut left, mut right) = saved_pair();
    left.ok(Request::SetCombos([combo(&[0, 1])].into_iter().collect()));
    left.ok(set(0b100, true));
    left.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(right.kb.request(Request::GetComboOptions), got(0b100, true));
}

#[test]
fn layers_that_go_with_others_are_saved_and_follow_to_the_other_half() {
    let (mut left, mut right) = saved_pair();
    let with = [0, 0, 0, 0b110, 0, 0, 0, 0];
    for half in [&mut left, &mut right] {
        half.ok(Request::SetLayerCount(4));
        half.ok(Request::SetActions {
            layer: 0,
            pos: 0,
            actions: [Action::Basic(Basic::MomentaryLayer(1)), Action::Basic(Basic::MomentaryLayer(2))]
                .into_iter()
                .collect(),
        });
        half.ok(Request::SetActions { layer: 3, pos: 3, actions: [Action::key(kc::Z)].into_iter().collect() });
        half.ok(Request::Save);
    }
    run_both(&mut left, &mut right, 1000);
    left.ok(Request::SetLayersWith(with));
    left.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(right.kb.request(Request::GetLayersWith), Response::LayersWith(with));
    right.kb.reboot();
    assert_eq!(right.kb.request(Request::GetLayersWith), Response::LayersWith(with));
    run_both(&mut left, &mut right, 600);

    // Both layer keys on the left half, the key on the right.
    left.out();
    left.kb.set_key(0, true);
    left.kb.set_key(1, true);
    run_both(&mut left, &mut right, 10);
    right.kb.set_key(0, true);
    run_both(&mut left, &mut right, 10);
    assert_eq!(left.out(), ["00:1d"]);
}

#[test]
fn layer_colors_are_saved() {
    let mut rig = Rig::wires(&[Wire::Ground(2)]);
    rig.ok(Request::SetHardware(direct(&[2])));
    assert_eq!(rig.kb.request(Request::GetLayerColors), Response::LayerColors([0; 8].into_iter().collect()));
    rig.ok(Request::SetLayerColors([0, 3, 7].into_iter().collect()));
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(
        rig.kb.request(Request::GetLayerColors),
        Response::LayerColors([0, 3, 7, 0, 0, 0, 0, 0].into_iter().collect())
    );
}

// --- Requests for the other half, over the cable -----------------------------

/// A request in the bytes it takes over USB, ready for `Request::Peer`.
fn for_peer(request: &Request) -> Request {
    let mut buf = [0u8; jmk_proto::MAX_MESSAGE];
    Request::Peer(postcard::to_slice(request, &mut buf).unwrap().iter().copied().collect())
}

/// What came back from the other half since the last call.
fn from_peer(rig: &mut Rig) -> Vec<jmk_proto::DeviceMessage> {
    rig.events()
        .into_iter()
        .filter_map(|event| match event {
            Event::Peer(bytes) => Some(postcard::from_bytes(&bytes).expect("the other half sends whole messages")),
            _ => None,
        })
        .collect()
}

/// Pass a request on to the right half and wait for its answer.
fn ask_right(left: &mut Rig, right: &mut Rig, request: Request) -> Response {
    left.ok(for_peer(&request));
    for _ in 0..200 {
        run_both(left, right, 10);
        if let Some(jmk_proto::DeviceMessage::Response(response)) = from_peer(left).pop() {
            return response;
        }
    }
    panic!("no answer from the other half");
}

#[test]
fn the_other_half_answers_over_the_cable() {
    let (mut left, mut right) = split_pair();
    right.kb.set_usb(false);
    run_both(&mut left, &mut right, 600);
    match ask_right(&mut left, &mut right, Request::GetInfo) {
        Response::Info(info) => assert_eq!(info.uid, [2; 8]),
        other => panic!("unexpected answer {other:?}"),
    }
    // Long answers come in several parts.
    let layout: jmk_proto::Vec<KeyGeometry, 16> =
        (0..16).map(|i| KeyGeometry { x: i * 100, y: 0, w: 100, h: 100, r: 0 }).collect();
    assert_eq!(ask_right(&mut left, &mut right, Request::SetLayout { start: 0, keys: layout.clone() }), Response::Ok);
    match ask_right(&mut left, &mut right, Request::GetLayout { start: 0 }) {
        Response::Layout { keys, .. } => assert_eq!(keys, layout),
        other => panic!("unexpected answer {other:?}"),
    }
}

#[test]
fn the_other_half_can_be_set_up_over_the_cable() {
    let (mut left, mut right) = split_pair();
    right.kb.set_usb(false);
    run_both(&mut left, &mut right, 600);
    // Swap the halves round: the right one goes first.
    let link = LinkConfig::Uart { tx: 0, rx: 1 };
    let first = HardwareConfig { split: SplitConfig::Half { link, offset: 0 }, ..direct(&[2, 3, 4]) };
    assert_eq!(ask_right(&mut left, &mut right, Request::SetHardware(first)), Response::Ok);
    assert_eq!(ask_right(&mut left, &mut right, Request::Save), Response::Ok);
    right.kb.reboot();
    right.kb.set_usb(false);
    match right.kb.request(Request::GetHardware) {
        Response::Hardware(hardware) => assert_eq!(hardware.split.offset(), 0),
        other => panic!("unexpected reply {other:?}"),
    }
}

#[test]
fn a_lost_answer_is_asked_for_again_and_the_request_runs_once() {
    let (mut left, mut right) = split_pair();
    right.kb.set_usb(false);
    run_both(&mut left, &mut right, 600);
    let step = MacroStep::Tap(kc::A);
    let request = Request::SetMacro { index: 0, start: 0, steps: [step].into_iter().collect() };
    left.ok(for_peer(&request));
    // The request gets through (sent on this millisecond, read on the
    // next), the answer does not.
    run_both(&mut left, &mut right, 1);
    right.kb.set_cable(false);
    run_both(&mut left, &mut right, 40);
    right.kb.set_cable(true);
    let mut answers = vec![];
    for _ in 0..100 {
        run_both(&mut left, &mut right, 10);
        answers.extend(from_peer(&mut left));
    }
    assert_eq!(answers, [jmk_proto::DeviceMessage::Response(Response::Ok)]);
    match right.kb.request(Request::GetMacro { index: 0, start: 0 }) {
        Response::Macro { total, .. } => assert_eq!(total, 1),
        other => panic!("unexpected reply {other:?}"),
    }
}

#[test]
fn the_other_half_reports_its_keys_over_the_cable_when_asked() {
    let (mut left, mut right) = split_pair();
    right.kb.set_usb(false);
    run_both(&mut left, &mut right, 600);
    assert_eq!(ask_right(&mut left, &mut right, Request::WatchKeys(true)), Response::Ok);
    right.kb.set_key(1, true);
    run_both(&mut left, &mut right, 50);
    let keys: Vec<_> = from_peer(&mut left)
        .into_iter()
        .filter_map(|message| match message {
            jmk_proto::DeviceMessage::Event(Event::Key { pos, pressed }) => Some((pos, pressed)),
            _ => None,
        })
        .collect();
    assert_eq!(keys, [(4, true)]);
}

#[test]
fn what_would_stop_the_cable_is_refused_over_it() {
    let (mut left, mut right) = split_pair();
    right.kb.set_usb(false);
    run_both(&mut left, &mut right, 600);
    let request = Request::StartProbe(pins(&[2, 3]));
    assert_eq!(ask_right(&mut left, &mut right, request), Response::Error(Error::Unsupported));
    assert_eq!(ask_right(&mut left, &mut right, Request::HoldLow(Some(2))), Response::Error(Error::Unsupported));
    let request = Request::Reboot { bootloader: true };
    assert_eq!(ask_right(&mut left, &mut right, request), Response::Error(Error::Unsupported));
    assert!(!right.kb.in_bootloader());
}

#[test]
fn without_the_other_half_a_request_for_it_is_refused() {
    let (mut left, mut right) = split_pair();
    run_both(&mut left, &mut right, 600);
    left.kb.set_cable(false);
    run_both(&mut left, &mut right, 600);
    left.refused(for_peer(&Request::GetInfo), Error::NotConnected);
    let mut single = Rig::new(Wiring::direct(&[2]));
    single.ok(Request::SetHardware(direct(&[2])));
    single.refused(for_peer(&Request::GetInfo), Error::Unsupported);
}

#[test]
fn an_answer_that_never_comes_ends_in_an_error() {
    let (mut left, mut right) = split_pair();
    run_both(&mut left, &mut right, 600);
    left.ok(for_peer(&Request::GetInfo));
    // The other half goes quiet without the cable coming out.
    for _ in 0..2000 {
        left.run(1);
        right.kb.take_reports();
    }
    let answers = from_peer(&mut left);
    assert_eq!(answers, [jmk_proto::DeviceMessage::Response(Response::Error(Error::NotConnected))]);
}

// --- Trackballs ----------------------------------------------------------------

/// A trackball on four free pins, pointing at 800 CPI.
fn ball(scroll: bool) -> Pointer {
    Pointer { scroll, scroll_counts: 10, ..Pointer::new(spi(Chip::Pmw33xx, 20)) }
}

/// A chip on SPI, its four pins from `first` up.
fn spi(chip: Chip, first: u8) -> PointerWiring {
    PointerWiring::new(chip, Bus::Spi(SpiPins { sck: first, mosi: first + 1, miso: first + 2, cs: first + 3 }))
}

/// The request that gives a board these pointers.
fn pointers(list: &[Pointer]) -> Request {
    Request::SetPointers(list.iter().cloned().collect())
}

/// The pointers a board holds.
fn pointers_of(rig: &mut Rig) -> Vec<Pointer> {
    match rig.kb.request(Request::GetPointers) {
        Response::Pointers(list) => list.iter().map(|status| status.pointer.clone()).collect(),
        other => panic!("expected the pointers, got {other:?}"),
    }
}

/// Mouse movement and wheel the computer got, added up.
fn mouse_total(rig: &mut Rig) -> (i32, i32, i32, i32) {
    rig.kb.take_host_events().iter().fold((0, 0, 0, 0), |sum, event| match event {
        HostEvent::Mouse { x, y, wheel, pan, .. } => {
            (sum.0 + *x as i32, sum.1 + *y as i32, sum.2 + *wheel as i32, sum.3 + *pan as i32)
        }
        _ => sum,
    })
}

#[test]
fn the_other_halfs_trackball_moves_the_pointer_of_the_typing_half() {
    let (mut left, mut right) = split_pair();
    right.ok(pointers(&[ball(false)]));
    run_both(&mut left, &mut right, 400);
    left.kb.take_host_events();
    right.kb.take_host_events();
    for _ in 0..10 {
        right.kb.move_ball(3, -2);
        run_both(&mut left, &mut right, 1);
    }
    run_both(&mut left, &mut right, 20);
    // The typing half reports all of it; the other half reports nothing.
    assert_eq!(mouse_total(&mut left), (30, -20, 0, 0));
    assert_eq!(mouse_total(&mut right), (0, 0, 0, 0));
}

/// The mouse buttons in each report the computer got.
fn mouse_buttons(rig: &mut Rig) -> Vec<u8> {
    rig.kb
        .take_host_events()
        .iter()
        .filter_map(|event| match event {
            HostEvent::Mouse { buttons, .. } => Some(*buttons),
            _ => None,
        })
        .collect()
}

#[test]
fn the_other_halfs_sensor_buttons_click_on_the_typing_half() {
    let (mut left, mut right) = split_pair();
    right.ok(pointers(&[pad(false)]));
    run_both(&mut left, &mut right, 400);
    left.kb.take_host_events();
    right.kb.take_host_events();
    let touch = |left: &mut Rig, right: &mut Rig, touching: bool, ms: u64| {
        right.kb.touch_pointer(0, touching);
        run_both(left, right, ms);
    };
    // A tap.
    touch(&mut left, &mut right, true, 50);
    touch(&mut left, &mut right, false, 500);
    assert_eq!(mouse_buttons(&mut left), [1, 0]);
    assert!(mouse_buttons(&mut right).is_empty(), "nothing is clicked twice");

    // A tap, then a touch that stays, holds the button. It is let go when the
    // cable is pulled.
    touch(&mut left, &mut right, true, 50);
    touch(&mut left, &mut right, false, 50);
    touch(&mut left, &mut right, true, 300);
    touch(&mut left, &mut right, true, 5);
    assert_eq!(mouse_buttons(&mut left), [1]);
    right.kb.set_cable(false);
    run_both(&mut left, &mut right, 1000);
    assert_eq!(mouse_buttons(&mut left), [0]);
}

#[test]
fn a_scrolling_ball_turns_the_wheel_and_a_key_swaps_its_role() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[ball(true)]));
    let swap = Action::Basic(Basic::Pointing(PointingKey::SwapRoles));
    rig.ok(Request::SetActions { layer: 0, pos: 0, actions: [swap].into_iter().collect() });
    rig.run(10);
    // Rolled up 25 counts at 10 a notch: two notches up, the rest kept.
    rig.kb.move_ball(0, -25);
    rig.run(5);
    assert_eq!(mouse_total(&mut rig), (0, 0, 2, 0));
    // After the swap the same ball moves the pointer.
    rig.kb.set_key(0, true);
    rig.run(5);
    rig.kb.set_key(0, false);
    rig.run(5);
    rig.kb.move_ball(0, -25);
    rig.run(5);
    assert_eq!(mouse_total(&mut rig), (0, -25, 0, 0));
}

#[test]
fn the_sensor_is_turned_and_its_pins_are_its_own() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    // The Svalboard's sensor sits turned: its axes swap.
    rig.ok(pointers(&[Pointer { swap_xy: true, invert_y: true, ..ball(false) }]));
    rig.run(10);
    rig.kb.move_ball(4, 7);
    rig.run(5);
    assert_eq!(mouse_total(&mut rig), (7, -4, 0, 0));
    // A pin the keys use cannot be the sensor's, nor the other way round.
    let clash = Pointer {
        wiring: PointerWiring::new(Chip::Pmw33xx, Bus::Spi(SpiPins { sck: 2, mosi: 21, miso: 22, cs: 23 })),
        ..ball(false)
    };
    rig.refused(pointers(&[clash]), Error::DuplicatePin(2));
    rig.refused(Request::SetHardware(direct(&[2, 3, 20])), Error::DuplicatePin(20));
    // Nonsense settings are refused.
    rig.refused(pointers(&[Pointer { cpi: 0, ..ball(false) }]), Error::OutOfRange);
    assert_eq!(pointers_of(&mut rig), [Pointer { swap_xy: true, invert_y: true, ..ball(false) }]);
}

#[test]
fn an_older_app_still_reads_and_sets_the_first_trackball() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    let pointing = |rig: &mut Rig| match rig.kb.request(Request::GetPointing) {
        Response::Pointing(status) => status.config,
        other => panic!("expected the trackball, got {other:?}"),
    };
    assert_eq!(pointing(&mut rig), PointingConfig::NONE);
    // The trackpad stays where it is; the trackball joins it, changes, and goes.
    rig.ok(pointers(&[pad(false)]));
    let one = ball(false).pointing().unwrap();
    rig.ok(Request::SetPointing(one.clone()));
    assert_eq!(pointers_of(&mut rig), [pad(false), ball(false)]);
    assert_eq!(pointing(&mut rig), one);
    rig.ok(Request::SetPointing(PointingConfig { scroll: true, ..one }));
    assert_eq!(pointers_of(&mut rig), [pad(false), ball(true)]);
    rig.ok(Request::SetPointing(PointingConfig::NONE));
    assert_eq!(pointers_of(&mut rig), [pad(false)]);
}

/// A Cirque trackpad on pins 14 and 15, turning the wheel or not.
fn pad(scroll: bool) -> Pointer {
    Pointer { scroll, scroll_counts: 10, ..Pointer::new(i2c(14, 15)) }
}

/// A Cirque on I2C.
fn i2c(sda: u8, scl: u8) -> PointerWiring {
    PointerWiring::new(Chip::Cirque, Bus::I2c(I2cPins { sda, scl }))
}

#[test]
fn a_trackpad_scrolls_while_the_trackball_beside_it_points() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[ball(false), pad(true)]));
    rig.run(10);
    rig.kb.move_pointer(0, 5, 0);
    rig.kb.move_pointer(1, 0, -25);
    rig.run(5);
    assert_eq!(mouse_total(&mut rig), (5, 0, 2, 0));
}

/// A finger on the pointing device at `index` moving `(x, y)` every 10 ms
/// for `reports` reports, then lifting.
fn flick(rig: &mut Rig, index: usize, (x, y): (i32, i32), reports: usize) {
    rig.kb.touch_pointer(index, true);
    for _ in 0..reports {
        rig.kb.move_pointer(index, x, y);
        rig.run(10);
    }
    rig.kb.touch_pointer(index, false);
    rig.run(1);
}

#[test]
fn a_soldered_trackpad_is_found_and_answers_once_it_is_set_up() {
    let soldered = FoundSensor { address: 0x2A, sda: 14, scl: 15 };
    let mut rig = Rig::new(Wiring { trackpads: vec![soldered], ..Wiring::direct(&[2]) });
    frame::encode(&Request::FindSensors, |report| rig.kb.send_report(report)).unwrap();
    rig.run(1000);
    let mut assembler = Assembler::new();
    let answers: Vec<_> =
        rig.kb.take_reports().iter().filter_map(|report| assembler.push::<DeviceMessage>(report)).collect();
    let found = Response::Sensors([soldered].into_iter().collect());
    assert_eq!(answers, [Ok(DeviceMessage::Response(found))]);

    // Not set up yet, it moves nothing.
    rig.kb.move_finger(0, Some((30, 0)));
    rig.run(5);
    assert_eq!(mouse_total(&mut rig), (0, 0, 0, 0));

    rig.ok(pointers(&[Pointer::new(i2c(14, 15))]));
    rig.run(5);
    let Response::Pointers(list) = rig.kb.request(Request::GetPointers) else { panic!() };
    assert!(list[0].found);
    rig.kb.move_finger(0, Some((30, 0)));
    rig.run(5);
    rig.kb.move_finger(0, None);
    rig.run(5);
    assert_eq!(mouse_total(&mut rig).0, 30);
}

#[test]
fn a_trackpad_glides_on_after_a_flick_and_stops() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[pad(false)]));
    rig.run(10);
    flick(&mut rig, 0, (20, 0), 5);
    assert_eq!(mouse_total(&mut rig), (100, 0, 0, 0));
    // It goes on by itself, the way it went, and slows to a stop.
    rig.run(2500);
    let (glided, y, _, _) = mouse_total(&mut rig);
    assert!((200..=700).contains(&glided), "glided {glided}");
    assert_eq!(y, 0);
    rig.run(1000);
    assert_eq!(mouse_total(&mut rig), (0, 0, 0, 0));
}

/// A trackpad with these settings.
fn tuned_pad(settings: &[PointerSetting]) -> Pointer {
    Pointer { settings: settings.iter().copied().collect(), ..pad(false) }
}

#[test]
fn without_friction_a_glide_cruises_on_until_a_touch() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[tuned_pad(&[PointerSetting::GlideFriction(0)])]));
    rig.run(10);
    flick(&mut rig, 0, (20, 0), 5);
    mouse_total(&mut rig);
    // Ten seconds on, still at the flick's speed: 20 counts every 10 ms.
    rig.run(10_000);
    assert_eq!(mouse_total(&mut rig), (20_000, 0, 0, 0));
    rig.kb.touch_pointer(0, true);
    rig.run(1);
    mouse_total(&mut rig);
    rig.run(500);
    assert_eq!(mouse_total(&mut rig), (0, 0, 0, 0));
}

#[test]
fn a_speed_threshold_no_finger_reaches_turns_gliding_off() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[tuned_pad(&[PointerSetting::GlideSpeedThreshold(u16::MAX)])]));
    rig.run(10);
    flick(&mut rig, 0, (200, 0), 5);
    mouse_total(&mut rig);
    rig.run(500);
    assert_eq!(mouse_total(&mut rig), (0, 0, 0, 0));
}

#[test]
fn more_friction_glides_less_far() {
    let glided = |settings: &[PointerSetting]| {
        let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
        rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
        rig.ok(pointers(&[tuned_pad(settings)]));
        rig.run(10);
        flick(&mut rig, 0, (20, 0), 5);
        mouse_total(&mut rig);
        rig.run(5000);
        mouse_total(&mut rig).0
    };
    let usual = glided(&[]);
    let heavy = glided(&[PointerSetting::GlideFriction(408)]);
    // Four times the friction, about a quarter of the way.
    assert!(heavy * 3 < usual && heavy * 5 > usual, "{heavy} against {usual}");
}

#[test]
fn a_drag_does_not_glide_on_after_its_lift() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[pad(false)]));
    rig.run(10);
    // A tap, then a fast drag with the button held.
    rig.kb.touch_pointer(0, true);
    rig.run(50);
    rig.kb.touch_pointer(0, false);
    rig.run(50);
    flick(&mut rig, 0, (20, 0), 5);
    assert_eq!(mouse_buttons(&mut rig).last(), Some(&0));
    rig.run(500);
    assert_eq!(mouse_total(&mut rig), (0, 0, 0, 0));
    // The next flick, without a button, glides as usual.
    flick(&mut rig, 0, (20, 0), 5);
    mouse_total(&mut rig);
    rig.run(500);
    assert!(mouse_total(&mut rig).0 > 100);
}

#[test]
fn changed_tap_settings_count_from_the_next_tap() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    let taps = |rig: &mut Rig, setting| {
        rig.ok(pointers(&[tuned_pad(&[setting])]));
        rig.kb.touch_pointer(0, true);
        rig.run(50);
        rig.kb.touch_pointer(0, false);
        rig.run(500);
        !mouse_buttons(rig).is_empty()
    };
    assert!(!taps(&mut rig, PointerSetting::TapMs(0)));
    assert!(taps(&mut rig, PointerSetting::TapMs(200)));
    assert!(!taps(&mut rig, PointerSetting::TapMs(40)));
}

#[test]
fn touching_the_trackpad_again_stops_its_glide() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[pad(false)]));
    rig.run(10);
    flick(&mut rig, 0, (20, 0), 5);
    rig.run(50);
    mouse_total(&mut rig);
    rig.kb.touch_pointer(0, true);
    rig.run(500);
    assert_eq!(mouse_total(&mut rig), (0, 0, 0, 0));
}

#[test]
fn a_slow_movement_or_a_device_that_cannot_tell_a_lift_does_not_glide() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[ball(false), pad(false)]));
    rig.run(10);
    // A trackball's driver never says whether a finger is on it.
    for _ in 0..5 {
        rig.kb.move_pointer(0, 20, 0);
        rig.run(10);
    }
    flick(&mut rig, 1, (2, 0), 5);
    mouse_total(&mut rig);
    rig.run(500);
    assert_eq!(mouse_total(&mut rig), (0, 0, 0, 0));
}

#[test]
fn a_trackpad_that_scrolls_glides_as_scrolling() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[pad(true)]));
    rig.run(10);
    flick(&mut rig, 0, (0, -20), 5);
    let (_, _, wheel, _) = mouse_total(&mut rig);
    assert_eq!(wheel, 10);
    rig.run(1000);
    let (x, y, glided, _) = mouse_total(&mut rig);
    assert_eq!((x, y), (0, 0));
    assert!(glided >= 20, "glided {glided} notches");
}

#[test]
fn a_scroll_glide_fades_out_in_fine_steps_and_stops_before_single_notches() {
    // When the wheel turned after a flick, in ms, and how far.
    let glide = |fine: bool| {
        let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
        rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
        rig.ok(pointers(&[Pointer { scroll_counts: 40, ..pad(true) }]));
        rig.kb.set_fine_wheel(fine);
        rig.run(10);
        flick(&mut rig, 0, (0, -20), 5);
        mouse_total(&mut rig);
        let mut turned = vec![];
        for ms in 0..3000 {
            rig.run(1);
            let (_, _, wheel, _) = mouse_total(&mut rig);
            if wheel != 0 {
                turned.push((ms, wheel));
            }
        }
        turned
    };
    let notches = glide(false);
    assert!(notches.len() >= 10, "{notches:?}");
    assert!(notches.windows(2).all(|pair| pair[1].0 - pair[0].0 <= 110), "{notches:?}");
    let fine = glide(true);
    assert!(fine.last().unwrap().0 > notches.last().unwrap().0 + 300, "{fine:?}");
    assert!(fine.last().unwrap().1 <= 3, "{fine:?}");
}

#[test]
fn two_fingers_scroll_and_glide_on_a_trackpad_that_points() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[pad(false)]));
    rig.run(10);
    rig.kb.touch_pointer(0, true);
    // One finger lands first and moves fast; that is no part of the scroll.
    rig.kb.move_pointer(0, 30, 0);
    rig.run(10);
    assert_eq!(mouse_total(&mut rig), (30, 0, 0, 0));
    for _ in 0..5 {
        rig.kb.scroll_pointer(0, 0, -20);
        rig.run(10);
    }
    assert_eq!(mouse_total(&mut rig), (0, 0, 10, 0));
    rig.kb.touch_pointer(0, false);
    rig.run(1000);
    let (x, y, glided, pan) = mouse_total(&mut rig);
    assert_eq!((x, y, pan), (0, 0, 0));
    assert!(glided >= 20, "glided {glided} notches");
    // One finger points again, and glides as pointing.
    flick(&mut rig, 0, (20, 0), 5);
    rig.run(1000);
    let (x, y, wheel, pan) = mouse_total(&mut rig);
    assert!(x > 200, "moved {x}");
    assert_eq!((y, wheel, pan), (0, 0, 0));
}

/// A second finger that lands and lifts again at once, as for a tap, does
/// not let the pointer glide on from what the first moved before.
#[test]
fn a_second_finger_that_lands_and_lifts_does_not_glide_the_pointer() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[pad(false)]));
    rig.run(10);
    rig.kb.touch_pointer(0, true);
    for _ in 0..5 {
        rig.kb.move_pointer(0, 20, 0);
        rig.run(10);
    }
    assert_eq!(mouse_total(&mut rig), (100, 0, 0, 0));
    // Two fingers, not moved far enough to tell a tap from a scroll.
    rig.kb.scroll_pointer(0, 0, 0);
    rig.run(10);
    rig.kb.touch_pointer(0, false);
    rig.run(1000);
    assert_eq!(mouse_total(&mut rig), (0, 0, 0, 0));
}

#[test]
fn two_fingers_scroll_also_with_the_roles_swapped() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[pad(false)]));
    let swap = Action::Basic(Basic::Pointing(PointingKey::SwapRoles));
    rig.ok(Request::SetActions { layer: 0, pos: 0, actions: [swap].into_iter().collect() });
    rig.run(10);
    rig.kb.set_key(0, true);
    rig.run(5);
    rig.kb.set_key(0, false);
    rig.run(5);
    // One finger scrolls now, two still do.
    rig.kb.move_pointer(0, 0, -20);
    rig.run(5);
    assert_eq!(mouse_total(&mut rig), (0, 0, 2, 0));
    rig.kb.scroll_pointer(0, 0, -20);
    rig.run(5);
    assert_eq!(mouse_total(&mut rig), (0, 0, 2, 0));
}

#[test]
fn two_fingers_on_the_other_halfs_trackpad_scroll_on_the_typing_half() {
    let (mut left, mut right) = split_pair();
    right.ok(pointers(&[pad(false)]));
    run_both(&mut left, &mut right, 400);
    left.kb.take_host_events();
    for _ in 0..10 {
        right.kb.scroll_pointer(0, 0, -5);
        run_both(&mut left, &mut right, 1);
    }
    run_both(&mut left, &mut right, 20);
    assert_eq!(mouse_total(&mut left), (0, 0, 5, 0));
    // With the roles swapped on the typing half, two fingers still scroll.
    let swap = Action::Basic(Basic::Pointing(PointingKey::SwapRoles));
    for half in [&mut left, &mut right] {
        half.ok(Request::SetActions { layer: 0, pos: 0, actions: [swap].into_iter().collect() });
    }
    run_both(&mut left, &mut right, 400);
    left.kb.set_key(0, true);
    run_both(&mut left, &mut right, 5);
    left.kb.set_key(0, false);
    run_both(&mut left, &mut right, 5);
    left.kb.take_host_events();
    for _ in 0..10 {
        right.kb.scroll_pointer(0, 0, -5);
        run_both(&mut left, &mut right, 1);
    }
    run_both(&mut left, &mut right, 20);
    assert_eq!(mouse_total(&mut left), (0, 0, 5, 0));
}

#[test]
fn changed_glide_settings_stop_a_glide_and_the_same_ones_do_not() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[pad(false)]));
    rig.run(10);
    flick(&mut rig, 0, (20, 0), 5);
    rig.ok(pointers(&[pad(false)]));
    mouse_total(&mut rig);
    rig.run(100);
    assert!(mouse_total(&mut rig).0 > 0);
    rig.ok(pointers(&[tuned_pad(&[PointerSetting::GlideFriction(50)])]));
    mouse_total(&mut rig);
    rig.run(500);
    assert_eq!(mouse_total(&mut rig), (0, 0, 0, 0));
}

/// A key pressed during a glide stops it only if that changes whether the
/// trackpad points or scrolls.
#[test]
fn a_key_stops_a_glide_that_would_change_between_pointing_and_scrolling() {
    for (scrolls, key, goes_on) in [
        (false, PointingKey::Scroll, false),
        (false, PointingKey::SwapRoles, false),
        (true, PointingKey::Scroll, true),
        (true, PointingKey::SwapRoles, false),
    ] {
        let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
        rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
        rig.ok(pointers(&[pad(scrolls)]));
        let action = Action::Basic(Basic::Pointing(key));
        rig.ok(Request::SetActions { layer: 0, pos: 0, actions: [action].into_iter().collect() });
        rig.run(10);
        flick(&mut rig, 0, (0, -20), 5);
        rig.kb.set_key(0, true);
        rig.run(20);
        mouse_total(&mut rig);
        rig.run(200);
        assert_eq!(mouse_total(&mut rig) != (0, 0, 0, 0), goes_on, "set to scroll: {scrolls}, {key:?}");
    }
}

#[test]
fn a_removed_trackpad_lets_go_of_the_button_it_held() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(pointers(&[pad(false)]));
    rig.run(10);
    // A tap, then a touch that stays: a drag.
    rig.kb.touch_pointer(0, true);
    rig.run(50);
    rig.kb.touch_pointer(0, false);
    rig.run(50);
    rig.kb.touch_pointer(0, true);
    rig.run(300);
    rig.kb.touch_pointer(0, true);
    rig.run(5);
    assert_eq!(mouse_buttons(&mut rig).last(), Some(&1));
    rig.ok(pointers(&[]));
    rig.run(5);
    assert_eq!(mouse_buttons(&mut rig).last(), Some(&0));
}

#[test]
fn a_trackpads_pins_are_its_own() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    // Two Cirques on one bus would answer at the same address.
    rig.refused(pointers(&[pad(false), pad(true)]), Error::DuplicatePin(14));
    rig.ok(pointers(&[pad(false)]));
    // Two buses that share only one line are wired wrong.
    let other = Pointer::new(i2c(14, 17));
    rig.refused(pointers(&[pad(false), other]), Error::DuplicatePin(14));
    // The keys cannot take a trackpad's pins, nor the other way round.
    rig.refused(Request::SetHardware(direct(&[2, 3, 15])), Error::DuplicatePin(15));
    let clash = Pointer::new(i2c(2, 15));
    rig.refused(pointers(&[clash]), Error::DuplicatePin(2));
    assert_eq!(pointers_of(&mut rig), [pad(false)]);
}

#[test]
fn a_trackpad_on_spi_has_four_pins_of_its_own() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    let spi_pad = Pointer::new(spi(Chip::Cirque, 8));
    rig.ok(pointers(&[ball(false), spi_pad.clone(), pad(true)]));
    assert_eq!(pointers_of(&mut rig), [ball(false), spi_pad, pad(true)]);
    // Unlike I2C pins, SPI pins are not shared.
    let twin = Pointer::new(spi(Chip::Cirque, 20));
    rig.refused(pointers(&[ball(false), twin]), Error::DuplicatePin(20));
    rig.refused(Request::SetHardware(direct(&[2, 3, 9])), Error::DuplicatePin(9));
}

#[test]
fn a_chip_on_a_bus_it_does_not_talk_over_is_refused() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    let ball_on_i2c = Pointer::new(PointerWiring::new(Chip::Pmw33xx, Bus::I2c(I2cPins { sda: 14, scl: 15 })));
    rig.refused(pointers(&[ball_on_i2c]), Error::OutOfRange);
    let azoteq_on_spi = Pointer::new(spi(Chip::Iqs5xx, 8));
    rig.refused(pointers(&[azoteq_on_spi]), Error::OutOfRange);
    assert_eq!(pointers_of(&mut rig), []);
}

#[test]
fn an_azoteq_trackpad_shares_a_bus_with_a_cirque() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    // They answer at different addresses, 0x74 and 0x2A.
    let azoteq = Pointer::new(PointerWiring::new(Chip::Iqs5xx, Bus::I2c(I2cPins { sda: 14, scl: 15 })));
    rig.ok(pointers(&[pad(false), azoteq.clone()]));
    assert_eq!(pointers_of(&mut rig), [pad(false), azoteq.clone()]);
    // Two of them would not.
    rig.refused(pointers(&[azoteq.clone(), azoteq]), Error::DuplicatePin(14));
}

#[test]
fn a_pointers_settings_are_kept_and_one_twice_is_refused() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    let tuned = Pointer {
        settings: [PointerSetting::GlideFriction(0), PointerSetting::TapMs(150)].into_iter().collect(),
        ..pad(false)
    };
    rig.ok(pointers(std::slice::from_ref(&tuned)));
    assert_eq!(pointers_of(&mut rig), std::slice::from_ref(&tuned));
    let twice = Pointer {
        settings: [PointerSetting::TapMs(150), PointerSetting::TapMs(100)].into_iter().collect(),
        ..pad(false)
    };
    rig.refused(pointers(&[twice]), Error::OutOfRange);
    assert_eq!(pointers_of(&mut rig), [tuned]);
}

#[test]
fn a_ready_pin_counts_as_used() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    let with_ready = Pointer::new(PointerWiring { ready: Some(16), ..spi(Chip::Pmw33xx, 20) });
    rig.ok(pointers(&[pad(false), with_ready]));
    rig.refused(Request::SetHardware(direct(&[2, 3, 16])), Error::DuplicatePin(16));
    // It cannot be a pin of another device's bus.
    let clash = Pointer::new(PointerWiring { ready: Some(14), ..spi(Chip::Pmw33xx, 20) });
    rig.refused(pointers(&[pad(false), clash]), Error::DuplicatePin(14));
}

#[test]
fn the_other_halfs_trackpad_and_trackball_keep_their_roles_over_the_cable() {
    let (mut left, mut right) = split_pair();
    right.ok(pointers(&[ball(false), pad(true)]));
    run_both(&mut left, &mut right, 400);
    left.kb.take_host_events();
    right.kb.take_host_events();
    for _ in 0..10 {
        right.kb.move_pointer(0, 3, 0);
        right.kb.move_pointer(1, 0, -5);
        run_both(&mut left, &mut right, 1);
    }
    run_both(&mut left, &mut right, 20);
    // 30 counts across; 50 counts up at 10 a notch scroll five notches.
    assert_eq!(mouse_total(&mut left), (30, 0, 5, 0));
    assert_eq!(mouse_total(&mut right), (0, 0, 0, 0));
}

// --- The configurator scrolls for the trackball -------------------------------

/// A ball that turns the wheel, one step per 10 counts.
fn scrolling_ball() -> Request {
    pointers(&[ball(true)])
}

/// What the balls scrolled by in `Event::Scroll`s since the last call.
fn scrolled(rig: &mut Rig) -> (i32, i32) {
    rig.events().into_iter().fold((0, 0), |sum, event| match event {
        Event::Scroll { x, y } => (sum.0 + x as i32, sum.1 + y as i32),
        _ => sum,
    })
}

#[test]
fn a_scrolling_ball_turns_the_wheel_until_the_configurator_takes_over() {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    rig.ok(Request::SetHardware(direct(&[7])));
    rig.ok(scrolling_ball());
    // Rolled towards the user: the wheel turns down.
    rig.kb.move_ball(0, 30);
    rig.run(2);
    assert_eq!(rig.out(), ["mouse 0 0,0 -3,0"]);

    rig.ok(Request::HostScroll(true));
    for _ in 0..10 {
        rig.kb.move_ball(3, -7);
        rig.run(1);
    }
    rig.run(10);
    assert!(rig.out().is_empty(), "the wheel stays still");
    // Every count arrives, summed into a few events.
    let events = rig.events();
    assert!((2..=4).contains(&events.len()), "{events:?}");
    let sum = events.iter().fold((0, 0), |sum, event| match event {
        Event::Scroll { x, y } => (sum.0 + *x as i32, sum.1 + *y as i32),
        other => panic!("unexpected event {other:?}"),
    });
    assert_eq!(sum, (30, -70));

    // Turned off: the wheel again.
    rig.ok(Request::HostScroll(false));
    rig.kb.move_ball(0, -10);
    rig.run(2);
    assert_eq!(rig.out(), ["mouse 0 0,0 1,0"]);
    assert_eq!(scrolled(&mut rig), (0, 0));
}

#[test]
fn the_wheel_comes_back_when_the_configurator_stops_asking() {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    rig.ok(Request::SetHardware(direct(&[7])));
    rig.ok(scrolling_ball());
    rig.ok(Request::HostScroll(true));
    // Renewed in time it stays on.
    for _ in 0..4 {
        rig.run(jmk_proto::HOST_SCROLL_MS - 100);
        rig.ok(Request::HostScroll(true));
    }
    rig.kb.move_ball(0, 20);
    rig.run(10);
    assert_eq!(scrolled(&mut rig), (0, 20));
    assert!(rig.out().is_empty());
    // Not renewed: back to the wheel.
    rig.run(jmk_proto::HOST_SCROLL_MS);
    rig.kb.move_ball(0, 20);
    rig.run(2);
    assert_eq!(rig.out(), ["mouse 0 0,0 -2,0"]);
    assert_eq!(scrolled(&mut rig), (0, 0));
}

#[test]
fn the_wheel_comes_back_when_usb_goes() {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    rig.ok(Request::SetHardware(direct(&[7])));
    rig.ok(scrolling_ball());
    rig.ok(Request::HostScroll(true));
    rig.run(5);
    rig.kb.set_usb(false);
    rig.run(5);
    rig.kb.set_usb(true);
    rig.kb.move_ball(0, 20);
    rig.run(2);
    assert_eq!(rig.out(), ["mouse 0 0,0 -2,0"]);
    assert_eq!(scrolled(&mut rig), (0, 0));
}

#[test]
fn the_pointer_and_wheel_keys_stay_with_the_keyboard_while_the_configurator_scrolls() {
    let mut rig = Rig::new(Wiring::direct(&[7]));
    rig.ok(Request::SetHardware(direct(&[7])));
    rig.ok(Request::SetActions {
        layer: 0,
        pos: 0,
        actions: [Action::Basic(Basic::MouseWheel(Direction::Up))].into_iter().collect(),
    });
    // This ball moves the pointer.
    rig.ok(pointers(&[ball(false)]));
    rig.ok(Request::HostScroll(true));
    rig.kb.move_ball(5, 0);
    rig.run(2);
    rig.kb.set_key(0, true);
    rig.run(10);
    rig.kb.set_key(0, false);
    rig.run(10);
    assert_eq!(rig.out(), ["mouse 0 5,0 0,0", "mouse 0 0,0 1,0"]);
    assert_eq!(scrolled(&mut rig), (0, 0));
}

#[test]
fn the_other_halfs_ball_scrolls_through_the_configurator_too() {
    let (mut left, mut right) = split_pair();
    right.kb.set_usb(false);
    right.ok(scrolling_ball());
    run_both(&mut left, &mut right, 600);
    left.ok(Request::HostScroll(true));
    right.kb.move_ball(-4, 12);
    run_both(&mut left, &mut right, 20);
    assert_eq!(scrolled(&mut left), (-4, 12));
    assert!(left.out().is_empty());
    // Only the typing half scrolls, so the other one does not take it over the cable.
    let answer = ask_right(&mut left, &mut right, Request::HostScroll(true));
    assert_eq!(answer, Response::Error(Error::Unsupported));
}
/// Two halves of three keys each with a radio, the left one on USB and the
/// right one not: the right half's keys reach the computer only through the
/// left half.
fn radio_pair(left_main: bool, right_main: bool) -> (Rig, Rig) {
    let mut left = Rig::new(Wiring::direct(&[2, 3, 4]));
    let mut right = Rig { kb: VirtualKeyboard::new(Wiring::direct(&[2, 3, 4]), [2; 8]) };
    VirtualKeyboard::connect_radio(&mut left.kb, &mut right.kb);
    right.kb.set_usb(false);
    let half = |main, offset| HardwareConfig {
        split: SplitConfig::Half { link: LinkConfig::Ble { main }, offset },
        ..direct(&[2, 3, 4])
    };
    left.ok(Request::SetHardware(half(left_main, 0)));
    right.ok(Request::SetHardware(half(right_main, 3)));
    for side in [&mut left, &mut right] {
        side.set_keys(0, &[kc::A, kc::B, kc::C, kc::D, kc::E, kc::F]);
    }
    (left, right)
}

#[test]
fn each_half_knows_both_batteries_once_they_are_measured() {
    let (mut left, mut right) = radio_pair(true, false);
    run_both(&mut left, &mut right, 600);
    let battery = |rig: &mut Rig| match rig.kb.request(Request::GetBattery) {
        Response::Battery { this, other } => (this.map(|level| level.percent), other.map(|level| level.percent)),
        reply => panic!("unexpected reply {reply:?}"),
    };
    assert_eq!(battery(&mut left), (None, None), "not measured until it is set up");
    left.kb.pins().set_battery(81);
    right.kb.pins().set_battery(64);
    for rig in [&mut left, &mut right] {
        rig.ok(Request::SetPower(PowerConfig { battery: Battery::Vddh, sleep_after_min: 15 }));
    }
    run_both(&mut left, &mut right, 600);
    assert_eq!(battery(&mut left), (Some(81), Some(64)));
    assert_eq!(battery(&mut right), (Some(64), Some(81)));
    // A half that goes away takes its level along.
    right.kb.set_cable(false);
    run_both(&mut left, &mut right, 600);
    assert_eq!(battery(&mut left), (Some(81), None));
}

#[test]
fn halves_talk_over_the_radio_once_one_of_them_is_the_main_half() {
    let (mut left, mut right) = radio_pair(false, true);
    run_both(&mut left, &mut right, 600);
    assert!(split_status(&mut left).connected && split_status(&mut right).connected);
    right.kb.set_key(0, true);
    run_both(&mut left, &mut right, 10);
    right.kb.set_key(0, false);
    run_both(&mut left, &mut right, 10);
    assert_eq!(left.out(), ["00:07", "00:"], "the main half need not hold the first keys");
}

#[test]
fn two_main_halves_do_not_talk_and_swapping_one_brings_them_together() {
    let (mut left, mut right) = radio_pair(true, true);
    run_both(&mut left, &mut right, 600);
    assert!(!split_status(&mut left).connected, "both wait for the other to answer as the second half");
    let other = HardwareConfig {
        split: SplitConfig::Half { link: LinkConfig::Ble { main: false }, offset: 3 },
        ..direct(&[2, 3, 4])
    };
    right.ok(Request::SetHardware(other));
    // A change of main half waits two seconds, so that it can be saved
    // over the link before the link goes.
    run_both(&mut left, &mut right, 1500);
    assert!(!split_status(&mut left).connected);
    run_both(&mut left, &mut right, 1100);
    assert!(split_status(&mut left).connected);
}

#[test]
fn swapping_the_main_half_over_the_link_saves_both_halves() {
    let (mut left, mut right) = radio_pair(true, false);
    run_both(&mut left, &mut right, 600);
    assert!(split_status(&mut left).connected);
    let role = |main| HardwareConfig {
        split: SplitConfig::Half { link: LinkConfig::Ble { main }, offset: 3 },
        ..direct(&[2, 3, 4])
    };
    // The right half is reached only through the left one, as the app does
    // it: change it, save it, then the left half.
    for request in [Request::SetHardware(role(true)), Request::Save] {
        let reply = ask_right(&mut left, &mut right, request);
        assert_eq!(reply, Response::Ok);
    }
    left.ok(Request::SetHardware(HardwareConfig {
        split: SplitConfig::Half { link: LinkConfig::Ble { main: false }, offset: 0 },
        ..direct(&[2, 3, 4])
    }));
    left.ok(Request::Save);
    run_both(&mut left, &mut right, 3000);
    assert!(split_status(&mut left).connected, "linked again with the right half as the main one");
    right.kb.reboot();
    assert_eq!(right.kb.request(Request::GetHardware), Response::Hardware(role(true)), "the right half kept it");
}

#[test]
fn a_board_without_a_radio_has_no_hosts_to_tell_of() {
    let mut left = Rig::new(Wiring::direct(&[7]));
    // The simulator's boards have no Bluetooth hosts: the question and the
    // commands are refused instead of answered with something made up.
    assert_eq!(left.kb.request(Request::GetWireless), Response::Error(Error::Unsupported));
    assert_eq!(
        left.kb.request(Request::Wireless(jmk_core::Wireless::ForgetProfile)),
        Response::Error(Error::Unsupported)
    );
}

// --- The display -------------------------------------------------------------

/// A 128 by 64 SH1106 on pins 14 and 15, turned round, with two layer names.
fn oled() -> DisplayConfig {
    DisplayConfig {
        controller: DisplayController::Sh1106,
        height: 64,
        flip: true,
        layer_names: ["Base", "Nav"].into_iter().map(|name| name.try_into().unwrap()).collect(),
        ..DisplayConfig::new(14, 15)
    }
}

fn display_of(rig: &mut Rig) -> DisplayStatus {
    match rig.kb.request(Request::GetDisplay) {
        Response::Display(status) => status,
        other => panic!("expected the display, got {other:?}"),
    }
}

#[test]
fn a_display_is_set_kept_and_removed() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    assert_eq!(display_of(&mut rig), DisplayStatus { config: None, found: false });
    rig.ok(Request::SetDisplay(Some(oled())));
    rig.run(2);
    assert_eq!(display_of(&mut rig), DisplayStatus { config: Some(oled()), found: true });

    rig.ok(Request::Save);
    rig.kb.reboot();
    rig.run(2);
    assert_eq!(display_of(&mut rig), DisplayStatus { config: Some(oled()), found: true });

    rig.ok(Request::SetDisplay(None));
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(display_of(&mut rig), DisplayStatus { config: None, found: false });
    // The keys are as they were.
    assert_eq!(rig.kb.request(Request::GetHardware), Response::Hardware(direct(&[2, 3, 4])));
}

#[test]
fn a_displays_pins_are_its_own_but_a_trackpad_may_share_them() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    // Not on a key's pin, nor two lines on one pin.
    rig.refused(Request::SetDisplay(Some(DisplayConfig::new(2, 15))), Error::DuplicatePin(2));
    rig.refused(Request::SetDisplay(Some(DisplayConfig::new(15, 15))), Error::OutOfRange);
    // Only what the firmware can drive.
    rig.refused(Request::SetDisplay(Some(DisplayConfig { address: 0x3E, ..oled() })), Error::OutOfRange);
    rig.refused(Request::SetDisplay(Some(DisplayConfig { height: 48, ..oled() })), Error::OutOfRange);
    rig.refused(Request::SetDisplay(Some(DisplayConfig { widgets: 16, ..oled() })), Error::OutOfRange);
    // No driver speaks SPI to a display yet.
    let spi = Bus::Spi(SpiPins { sck: 10, mosi: 11, miso: 12, cs: 13 });
    rig.refused(Request::SetDisplay(Some(DisplayConfig { bus: spi, ..oled() })), Error::OutOfRange);

    // A trackpad on the same two pins shares the bus.
    rig.ok(pointers(&[pad(false)]));
    rig.ok(Request::SetDisplay(Some(oled())));
    // But a bus that shares only one pin with it is wired wrong.
    rig.refused(Request::SetDisplay(Some(DisplayConfig::new(14, 17))), Error::DuplicatePin(14));
    // The keys, the lights and a trackball cannot take its pins.
    rig.refused(Request::SetHardware(direct(&[2, 3, 15])), Error::DuplicatePin(15));
    let lights = LightingConfig { pin: Some(14), ..LightingConfig::NONE };
    assert!(matches!(rig.kb.request(Request::SetLighting(lights)), Response::Error(_)));
    let clash = Pointer {
        wiring: PointerWiring::new(Chip::Pmw33xx, Bus::Spi(SpiPins { sck: 15, mosi: 21, miso: 22, cs: 23 })),
        ..ball(false)
    };
    rig.refused(pointers(&[pad(false), clash]), Error::DuplicatePin(15));
    // Without the trackpad the display keeps its pins.
    rig.ok(pointers(&[]));
    rig.refused(Request::SetHardware(direct(&[2, 3, 14])), Error::DuplicatePin(14));
    assert_eq!(display_of(&mut rig).config, Some(oled()));
    // Nor can wiring detection or a search for I2C devices touch them.
    rig.refused(Request::StartProbe([14, 20].into_iter().collect()), Error::ReservedPin(14));
}

/// What the display shows now.
fn screen_of(rig: &Rig) -> jmk_device::display::Screen {
    rig.kb.display().expect("a display").1
}

#[test]
fn the_display_follows_the_layer_the_modifiers_and_caps_lock() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(Request::SetLayerCount(2));
    let keys = [Action::Basic(Basic::MomentaryLayer(1)), Action::Basic(Basic::Mods(0x02))];
    rig.ok(Request::SetActions { layer: 0, pos: 0, actions: keys.into_iter().collect() });
    assert!(rig.kb.display().is_none());
    rig.ok(Request::SetDisplay(Some(oled())));
    rig.run(2);
    let screen = screen_of(&rig);
    assert!(screen.on);
    assert_eq!((screen.layer, screen.mods, screen.caps_lock, screen.half), (0, 0, false, None));

    rig.kb.set_key(0, true);
    rig.kb.set_key(1, true);
    rig.kb.set_locks(0b010);
    rig.run(10);
    let screen = screen_of(&rig);
    assert_eq!((screen.layer, screen.mods, screen.caps_lock), (1, 0x02, true));
    // Drawn as the firmware draws it: the layer's name first.
    let (config, _, frame) = rig.kb.display().unwrap();
    let mut alone = jmk_device::display::Frame::new();
    jmk_device::display::draw(
        &DisplayConfig { widgets: DisplayConfig::LAYER, ..config.clone() },
        &screen,
        &Default::default(),
        &mut alone,
    );
    assert!((0..128).all(|x| (0..20).all(|y| frame.get(x, y) == alone.get(x, y))), "the name Nav at the top");
}

#[test]
fn the_display_goes_dark_while_the_computer_sleeps() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(Request::SetDisplay(Some(oled())));
    rig.run(2);
    assert!(screen_of(&rig).on);
    rig.kb.set_computer_asleep(true);
    rig.run(2);
    assert!(!screen_of(&rig).on);
    let (_, _, frame) = rig.kb.display().unwrap();
    assert!((0..128).all(|x| (0..64).all(|y| !frame.get(x, y))));
    rig.kb.set_computer_asleep(false);
    rig.run(2);
    assert!(screen_of(&rig).on);
}

#[test]
fn the_display_goes_dark_after_the_boards_sleep_time() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(Request::SetDisplay(Some(oled())));
    rig.ok(Request::SetPower(PowerConfig { sleep_after_min: 1, ..PowerConfig::DEFAULT }));
    rig.run(59_000);
    assert!(screen_of(&rig).on);
    rig.run(2_000);
    assert!(!screen_of(&rig).on);
    // A key wakes it.
    rig.kb.set_key(0, true);
    rig.run(10);
    assert!(screen_of(&rig).on);
}

fn look_of(rig: &mut Rig) -> DisplayLook {
    match rig.kb.request(Request::GetDisplayLook) {
        Response::DisplayLook(look) => look,
        other => panic!("expected the display's look, got {other:?}"),
    }
}

#[test]
fn the_display_dims_and_goes_dark_after_its_own_times() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(Request::SetDisplay(Some(oled())));
    assert_eq!(look_of(&mut rig), DisplayLook::DEFAULT);
    let look = DisplayLook { brightness: 200, text_size: 1, dim_after_s: 10, off_after_s: 30, ..DisplayLook::DEFAULT };
    rig.ok(Request::SetDisplayLook(look));
    rig.run(9_000);
    let screen = screen_of(&rig);
    assert!(screen.on);
    assert_eq!((screen.brightness, screen.text_size), (200, 1));
    rig.run(2_000);
    assert!(screen_of(&rig).on);
    assert_eq!(screen_of(&rig).brightness, 50);
    rig.run(20_000);
    assert!(!screen_of(&rig).on);
    // A key wakes it at full brightness.
    rig.kb.set_key(0, true);
    rig.run(10);
    assert_eq!((screen_of(&rig).on, screen_of(&rig).brightness), (true, 200));

    // Kept by Save, on each half for itself.
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(look_of(&mut rig), look);
    rig.refused(Request::SetDisplayLook(DisplayLook { text_size: 0, ..look }), Error::OutOfRange);
    rig.refused(Request::SetDisplayLook(DisplayLook { off_after_s: 3601, ..look }), Error::OutOfRange);
    assert_eq!(look_of(&mut rig), look);
}

#[test]
fn each_halfs_display_says_which_half_it_is_and_whether_the_other_is_there() {
    let (mut left, mut right) = split_pair();
    left.ok(Request::SetDisplay(Some(oled())));
    right.ok(Request::SetDisplay(Some(oled())));
    run_both(&mut left, &mut right, 400);
    let half = |rig: &Rig| screen_of(rig).half.expect("a half");
    assert!(half(&left).first && half(&left).connected);
    assert!(!half(&right).first && half(&right).connected);
    right.kb.set_cable(false);
    left.kb.set_cable(false);
    run_both(&mut left, &mut right, 2_000);
    assert!(!half(&left).connected);
    assert!(!half(&right).connected);
}

fn send_picture(rig: &mut Rig, width: u8, height: u8, bits: &[u8]) {
    let mut start = 0;
    for part in bits.chunks(PICTURE_CHUNK) {
        rig.ok(Request::SetDisplayPicture { width, height, start, bytes: part.iter().copied().collect() });
        start += part.len() as u16;
    }
}

fn picture_of(rig: &mut Rig) -> (u8, u8, std::vec::Vec<u8>) {
    let mut bits = std::vec::Vec::new();
    loop {
        match rig.kb.request(Request::GetDisplayPicture { start: bits.len() as u16 }) {
            Response::DisplayPicture { width, height, bytes, .. } => {
                if bytes.is_empty() {
                    return (width, height, bits);
                }
                bits.extend_from_slice(&bytes);
            }
            other => panic!("expected the picture, got {other:?}"),
        }
    }
}

#[test]
fn a_picture_is_sent_in_parts_kept_and_shown_when_idle() {
    let mut rig = Rig::new(Wiring::direct(&[2, 3, 4]));
    rig.ok(Request::SetHardware(direct(&[2, 3, 4])));
    rig.ok(Request::SetDisplay(Some(oled())));
    // A whole 128 by 64 picture: four parts. The left column lit.
    let bits: std::vec::Vec<u8> = (0..1024).map(|at| if at % 16 == 0 { 0x80 } else { 0 }).collect();
    send_picture(&mut rig, 128, 64, &bits);
    assert_eq!(picture_of(&mut rig), (128, 64, bits.clone()));
    // Out of order, of another size, or past the end, a part is refused.
    rig.refused(
        Request::SetDisplayPicture { width: 128, height: 64, start: 10, bytes: [0].into_iter().collect() },
        Error::OutOfRange,
    );
    rig.refused(
        Request::SetDisplayPicture { width: 128, height: 128, start: 0, bytes: Default::default() },
        Error::OutOfRange,
    );

    rig.ok(Request::SetDisplayLook(DisplayLook { picture_after_s: Some(20), ..DisplayLook::DEFAULT }));
    rig.run(19_000);
    assert!(!screen_of(&rig).picture);
    rig.run(2_000);
    assert!(screen_of(&rig).picture);
    let (_, _, frame) = rig.kb.display().unwrap();
    // The left column lit; turning the display round is the chip's part.
    assert!((0..64).all(|y| frame.get(0, y)) && !frame.get(127, 0));
    rig.kb.set_key(0, true);
    rig.run(10);
    assert!(!screen_of(&rig).picture);

    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(picture_of(&mut rig), (128, 64, bits));
    // None again.
    rig.ok(Request::SetDisplayPicture { width: 0, height: 0, start: 0, bytes: Default::default() });
    assert_eq!(picture_of(&mut rig), (0, 0, vec![]));
}

#[test]
fn a_tap_dance_counts_taps_and_follows_to_the_other_half() {
    use jmk_core::TapDance;
    let dance =
        TapDance { taps: [Basic::Key(kc::ESCAPE), Basic::Key(kc::A), Basic::None, Basic::None], ..TapDance::EMPTY };
    let mut rig = Rig::new(Wiring::direct(&[7]));
    rig.ok(Request::SetHardware(direct(&[7])));
    rig.ok(Request::SetActions { layer: 0, pos: 0, actions: [Action::TapDance(2)].into_iter().collect() });
    assert_eq!(rig.kb.request(Request::SetTapDance { index: 16, dance }), Response::Error(Error::OutOfRange));
    rig.ok(Request::SetTapDance { index: 2, dance });
    let tap = |rig: &mut Rig| {
        rig.kb.set_key(0, true);
        rig.run(30);
        rig.kb.set_key(0, false);
        rig.run(30);
    };
    // Twice is the last it knows, so it types at once.
    tap(&mut rig);
    tap(&mut rig);
    assert_eq!(rig.out(), ["00:04", "00:"]);
    tap(&mut rig);
    assert!(rig.out().is_empty());
    rig.run(250);
    assert_eq!(rig.out(), ["00:29", "00:"]);
    rig.ok(Request::Save);
    rig.kb.reboot();
    assert_eq!(rig.kb.request(Request::GetTapDance(2)), Response::TapDance(dance));

    let (mut left, mut right) = saved_pair();
    left.ok(Request::SetTapDance { index: 0, dance });
    left.ok(Request::Save);
    run_both(&mut left, &mut right, 1500);
    assert_eq!(right.kb.request(Request::GetTapDance(0)), Response::TapDance(dance));
}

/// The computer would take it for the answer to its next question.
#[test]
fn an_answer_from_before_the_usb_cable_was_pulled_never_arrives() {
    let mut rig = Rig::new(Wiring::direct(&[2]));
    jmk_proto::frame::encode(&Request::GetInfo, |report| rig.kb.send_report(report)).unwrap();
    rig.kb.set_usb(false);
    rig.kb.set_usb(true);
    assert!(rig.kb.take_reports().is_empty());
}
