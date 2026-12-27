use embedded_storage::nor_flash::NorFlash;
use heapless::Vec;
use jmk_core::{
    Engine,
    KeyboardReport,
    Millis,
    MouseKeys,
    MouseReport,
    Output,
    PointingKey,
    Wireless,
};
use jmk_proto::{
    Contact,
    DeviceMessage,
    DisplayConfig,
    DisplayPicture,
    Error,
    Event,
    HardwareConfig,
    LightingConfig,
    Mcu,
    Pin,
    Pointer,
    PowerConfig,
    Request,
    Response,
    SplitConfig,
    SplitSync,
    WirelessStatus,
    MAX_CONTACTS,
    MAX_KEYS,
    MAX_POINTERS,
};
use wiring::{
    board_pins,
    validate,
};

use crate::config::Config;
use crate::cursor::Cursor;
use crate::display::{
    Half,
    Screen,
};
use crate::gesture::Movement;
use crate::glide::{
    self,
    Glide,
    GlideConfig,
};
use crate::lights::{
    IndicatorLooks,
    Lights,
};
use crate::link::{
    HostState,
    Link,
    Motion,
    Own,
    Post,
    Remote,
    Split,
    CHUNK,
};
use crate::peer::{
    self,
    Peer,
    Taken,
};
use crate::pins::Pins;
use crate::probe::Prober;
use crate::scan::{
    Change,
    Scanner,
};
use crate::storage::Storage;
use crate::sync::{
    decide,
    Side,
    Verdict,
};

// The configurator's requests, answered in `requests` and the modules for
// their areas.
mod halves;
mod keymap;
mod lighting;
mod probing;
mod requests;
mod saving;
mod wiring;

/// How long two halves must say the same before a keymap moves, so that a
/// configurator writing to both is not overtaken.
const SETTLE_MS: Millis = 400;
/// How long to wait for a piece of keymap before asking again.
const RETRY_MS: Millis = 60;
/// A half asked over the cable to watch keys stops when the other half has
/// been gone this long: nobody is listening any more. Longer than a restart
/// of the link takes after a change to the setup.
const PEER_WATCH_MS: Millis = 1000;
/// Time between two [`Event::Scroll`]s. Smooth enough for any screen, and
/// leaves the settings channel room for replies.
const SCROLL_EVENT_MS: Millis = 4;
/// The longest a glide takes for a notch of a wheel that takes whole ones.
const NOTCH_MS: Millis = 100;

/// A keymap on its way from the other half.
struct Fetch {
    digest: u32,
    /// Bytes received; they wait in the storage's scratch memory.
    got: usize,
    asked: Option<Millis>,
}

/// What the port tells the configurator about itself.
#[derive(Clone, Copy)]
pub struct Board {
    pub mcu: Mcu,
    pub firmware: (u8, u8, u8),
    pub uid: [u8; 8],
}

enum Mode {
    Typing,
    /// Wiring detection on these pins; normal scanning is off.
    Probing(Prober),
    /// One pin held low for another board to find; normal scanning is off.
    Holding(Pin),
}

/// One keyboard (or one half of a split).
pub struct Device<'a, P, F> {
    board: Board,
    pins: P,
    storage: Storage<F>,
    config: &'a mut Config,
    engine: Engine,
    cursor: Cursor,
    scanner: Scanner,
    lights: Lights,
    split: Split,
    /// What this board's computer is doing (see [`Device::set_host`]).
    host: HostState,
    /// The lock keys as the computer last reported them.
    locks: u8,
    /// This half typed on the last pass; see [`Split::leading`].
    leading: bool,
    /// [`Config::shared_digest`], worked out again after a change.
    digest: Option<u32>,
    /// `digest` of what is saved in flash.
    stored_digest: u32,
    /// The user chose this half's keymap for both, or the other half's.
    force: bool,
    take: bool,
    /// The two digests last compared and since when they have been these.
    compared: Option<((u32, u32), Millis)>,
    fetch: Option<Fetch>,
    sync: SplitSync,
    /// The digest and saved state `sync` was worked out for.
    sync_of: Option<(u32, bool)>,
    now: Millis,
    mode: Mode,
    watch_keys: bool,
    /// The active layers the configurator was last told about.
    reported_layers: Option<u32>,
    contacts: Vec<Contact, MAX_CONTACTS>,
    /// Set once by a reboot request: true for the bootloader.
    reboot: Option<bool>,
    /// Requests to and from the other half over the cable.
    peer: Peer,
    /// The other half passed on a request to watch keys: send it key events.
    peer_watch: bool,
    /// Since when the other half is not heard.
    peer_lost: Option<Millis>,
    /// Movement the port reported since the last pass, as each pointing
    /// device counts it, by its place in `config.pointers`.
    motion: [Movement; MAX_POINTERS],
    /// Which pointing devices answer, by their place in `config.pointers`.
    found: [bool; MAX_POINTERS],
    /// The display answers; the port says so.
    display_found: bool,
    /// What the indicator lights and the display go by: the active layers
    /// and the lock keys, on the half that does not type as the other one
    /// says.
    shown: (u8, u8),
    /// Whether a finger is on each pointing device, as far as its driver
    /// says (`None`: it cannot tell, as a trackball's), and what the finger
    /// did up to the pass before.
    touching: [Option<bool>; MAX_POINTERS],
    fingers: [Finger; MAX_POINTERS],
    /// The mouse buttons the sensors hold now, such as a trackpad's tap.
    sensor_buttons: u8,
    /// The inertia of each pointing device. Only one whose driver says when
    /// a finger lifts glides.
    glides: [Glide; MAX_POINTERS],
    /// The balls swap roles; see [`PointingKey::SwapRoles`].
    swapped: bool,
    /// Scrolling keeps to one axis; see [`PointingKey::AxisLock`].
    axis_lock: bool,
    /// Index into [`crate::cursor::SPEEDS`]; see [`PointingKey::Faster`].
    speed: usize,
    /// The trackball keys held on the last pass, one bit per [`PointingKey`].
    pointing_held: u8,
    /// Until when the configurator scrolls for the balls; see
    /// [`Request::HostScroll`].
    host_scroll: Option<Millis>,
    /// Ball movement for the configurator's scrolling not sent yet, and
    /// when the last [`Event::Scroll`] went.
    scrolled: (i32, i32),
    scroll_sent: Millis,
    /// When a key last went down or up, on this half or the other one.
    active_at: Millis,
    /// See [`Device::picture_revision`].
    picture_revision: u32,
}

impl<'a, P: Pins, F: NorFlash> Device<'a, P, F> {
    /// Load the saved configuration and set up the pins it names.
    pub fn new(board: Board, mut pins: P, mut storage: Storage<F>, config: &'a mut Config) -> Self {
        storage.load(config);
        // A save from another chip may name pins this one does not have.
        if validate(
            &config.hardware,
            &config.more_wiring,
            &config.encoders,
            &config.lighting,
            board_pins(&config.indicators, &config.power, config.light_power),
            config.parts(),
            &pins,
        )
        .is_err()
        {
            config.reset();
        }
        let mut scanner = Scanner::new();
        scanner.configure(
            &config.hardware,
            &config.more_wiring,
            &config.doubles,
            &config.encoders,
            &config.scan,
            &mut pins,
        );
        let stored_digest = config.shared_digest();
        // A half first listens for the other one; see `Split::leading`.
        let leading = config.hardware.split == SplitConfig::None;
        let glides = glides_for(&config.pointers);
        Self {
            board,
            pins,
            storage,
            config,
            engine: Engine::new(),
            cursor: {
                let mut cursor = Cursor::new();
                cursor.set_axis_lock(true);
                cursor
            },
            scanner,
            lights: Lights::new(),
            split: Split::new(),
            host: HostState::Listening,
            locks: 0,
            leading,
            digest: Some(stored_digest),
            stored_digest,
            force: false,
            take: false,
            compared: None,
            fetch: None,
            sync: SplitSync::Unknown,
            sync_of: None,
            now: 0,
            mode: Mode::Typing,
            watch_keys: false,
            reported_layers: None,
            contacts: Vec::new(),
            reboot: None,
            peer: Peer::new(),
            peer_watch: false,
            peer_lost: None,
            motion: [Movement::default(); MAX_POINTERS],
            found: [false; MAX_POINTERS],
            display_found: false,
            shown: (1, 0),
            touching: [None; MAX_POINTERS],
            fingers: [Finger::default(); MAX_POINTERS],
            sensor_buttons: 0,
            glides,
            swapped: false,
            axis_lock: true,
            speed: crate::cursor::NORMAL_SPEED,
            pointing_held: 0,
            host_scroll: None,
            scrolled: (0, 0),
            scroll_sent: 0,
            active_at: 0,
            picture_revision: 0,
        }
    }

    /// How long no key has gone down or up, on this half or the other one.
    pub fn idle_ms(&self) -> Millis {
        self.now.saturating_sub(self.active_at)
    }

    /// No key of this board is down.
    pub fn keys_released(&self) -> bool {
        !self.scanner.any_pressed()
    }

    /// How to set the pins so that a key wakes the chip from sleep, if the
    /// wiring allows it; see [`WakePlan`](crate::WakePlan).
    pub fn wake_plan(&self) -> Option<crate::WakePlan> {
        crate::scan::wake_plan(
            &self.config.hardware,
            &self.config.more_wiring,
            &self.config.encoders,
            &self.config.scan,
        )
    }

    /// Switch off what draws current and keeps doing so while the chip is
    /// off: the light chain's power.
    pub fn before_sleep(&mut self) {
        self.lights.power_off(self.config.light_power, &mut self.pins);
    }

    /// Call before the port's light driver lets go of the old data pin: the
    /// chain there keeps its last colours, so it is sent dark ones first.
    /// Returns whether a picture went out that the port should let the
    /// driver finish (some milliseconds) before it changes the pin.
    pub fn darken_lights(&mut self) -> bool {
        self.lights.darken(&mut self.pins)
    }

    /// The configuration in force, e.g. for the port to set up the split link.
    pub fn hardware(&self) -> &HardwareConfig {
        &self.config.hardware
    }

    /// The lighting in force, for the port to set up the light chain.
    /// How the battery is measured and when to sleep.
    pub fn power(&self) -> &PowerConfig {
        &self.config.power
    }

    pub fn lighting(&self) -> &LightingConfig {
        &self.config.lighting
    }

    /// The pointing devices in force, for the port to drive.
    pub fn pointers(&self) -> &[Pointer] {
        &self.config.pointers
    }

    /// Movement the pointing device at `index` of [`Device::pointers`]
    /// reported.
    pub fn add_motion(&mut self, index: usize, movement: Movement) {
        if let Some(sum) = self.motion.get_mut(index) {
            sum.add(movement);
        }
    }

    /// The mouse buttons the sensor holds now, such as a trackpad's tap.
    /// They are added to those of the mouse keys, on whichever half types.
    pub fn set_sensor_buttons(&mut self, buttons: u8) {
        self.sensor_buttons = buttons;
        self.split.set_buttons(buttons);
    }

    /// Whether the computer reads the wheel and the horizontal wheel in
    /// steps of 1/120 of a notch (high-resolution scrolling).
    pub fn set_fine_wheel(&mut self, fine: (bool, bool)) {
        self.cursor.set_fine(fine);
    }

    /// Which pointing devices answer, by their place in [`Device::pointers`].
    pub fn set_found(&mut self, found: [bool; MAX_POINTERS]) {
        self.found = found;
    }

    /// The display in force, for the port to drive.
    pub fn display(&self) -> Option<&DisplayConfig> {
        self.config.display.as_ref()
    }

    /// The display's picture, complete or not.
    pub fn display_picture(&self) -> &DisplayPicture {
        &self.config.display_picture
    }

    /// Counts up with every change to the display's picture, so that a port
    /// can tell it changed without comparing it.
    pub fn picture_revision(&self) -> u32 {
        self.picture_revision
    }

    /// Whether the display answers on its pins.
    pub fn set_display_found(&mut self, found: bool) {
        self.display_found = found;
    }

    /// What the display is to show now. It goes dark while the computer
    /// sleeps and once no key has been touched for the board's sleep time
    /// ([`PowerConfig::sleep_after_min`]) or the display's
    /// ([`jmk_proto::DisplayLook::off_after_s`]), and dims after
    /// [`jmk_proto::DisplayLook::dim_after_s`]; 0 is never for each.
    pub fn screen(&self) -> Screen {
        let idle_ms = self.idle_ms();
        let past = |ms: Millis| ms != 0 && idle_ms >= ms;
        let look = &self.config.display_look;
        let idle =
            past(self.config.power.sleep_after_min as Millis * 60_000) || past(look.off_after_s as Millis * 1000);
        let dim = past(look.dim_after_s as Millis * 1000);
        let picture = &self.config.display_picture;
        let picture = !picture.is_empty()
            && picture.fits()
            && look.picture_after_s.is_some_and(|after| after == 0 || past(after as Millis * 1000));
        let hardware = &self.config.hardware;
        let (layers, locks) = self.shown;
        Screen {
            on: self.host != HostState::Asleep && !idle,
            brightness: if dim { look.brightness / 4 } else { look.brightness },
            text_size: look.text_size,
            portrait: look.portrait,
            picture,
            layer: 7u8.saturating_sub(layers.leading_zeros() as u8),
            mods: if self.leading { self.engine.mods() } else { 0 },
            caps_lock: locks & 2 != 0,
            half: (hardware.split != SplitConfig::None)
                .then(|| Half { first: hardware.split.offset() == 0, connected: self.split.connected(self.now) }),
        }
    }

    /// Whether a finger is on each pointing device, by its place in
    /// [`Device::pointers`]; `None` for one whose driver cannot tell. Give
    /// it after the movement of the same pass ([`Device::add_motion`]).
    pub fn set_touching(&mut self, touching: [Option<bool>; MAX_POINTERS]) {
        self.touching = touching;
    }

    /// Tell the device what its computer is doing, e.g. whether USB is
    /// configured and whether the computer has put it to sleep. Of two
    /// connected halves the one with a computer types for both, also while
    /// that computer sleeps. Assumed listening until the port says otherwise.
    pub fn set_host(&mut self, host: HostState) {
        self.host = host;
        if host != HostState::Listening {
            // Nobody is there to scroll for the balls any more.
            self.host_scroll = None;
        }
    }

    /// Tell the device which lock keys are on, as in the keyboard's output
    /// report: bit 0 num lock, 1 caps lock, 2 scroll lock.
    pub fn set_locks(&mut self, locks: u8) {
        self.locks = locks;
    }

    /// Call every millisecond. Each call does a bounded amount of work.
    /// `link` leads to the other half; pass `&mut ()` if there is none.
    pub fn poll(&mut self, now: Millis, out: &mut impl Output, link: &mut impl Link, mut event: impl FnMut(Event)) {
        self.now = now;
        if self.host_scroll.is_some_and(|until| now >= until) {
            // The configurator stopped asking: the wheel takes over again.
            self.host_scroll = None;
        }
        if self.host_scroll.is_none() {
            self.scrolled = (0, 0);
        }
        let host_scrolls = self.host_scroll.is_some();
        let Self {
            scanner,
            config,
            engine,
            cursor,
            pins,
            watch_keys,
            reported_layers,
            split,
            lights,
            leading,
            digest,
            peer_watch,
            active_at,
            swapped,
            axis_lock,
            speed,
            pointing_held,
            scrolled,
            scroll_sent,
            ..
        } = self;
        // This board's pointing devices, with their axes as the user sees them.
        let mut motions: Vec<Motion, { 2 * MAX_POINTERS + 8 }> = Vec::new();
        for (index, (pointer, motion)) in config.pointers.iter().zip(core::mem::take(&mut self.motion)).enumerate() {
            let (x, y) = if pointer.swap_xy { (motion.y, motion.x) } else { (motion.x, motion.y) };
            let x = if pointer.invert_x { -x } else { x };
            let y = if pointer.invert_y { -y } else { y };
            let finger = &mut self.fingers[index];
            // Fingers that may still tap or scroll say so before they move.
            if (!motion.is_none() || motion.scroll) && finger.scrolls != motion.scroll {
                finger.scrolls = motion.scroll;
                self.glides[index].forget();
            }
            // Inertia, before the movement goes to the pointer or the wheel,
            // so a pointer that scrolls glides as scrolling.
            // Two fingers always scroll; the roles swap only what the settings say.
            let scrolls =
                finger.scrolls || pointer.scroll != *swapped || *pointing_held & PointingKey::Scroll.bit() != 0;
            // The half that does not type cannot tell how the wheel turns.
            let smooth = *leading && (host_scrolls || cursor.is_fine());
            let slowest = if scrolls && !smooth { slowest_in_notches(pointer.scroll_counts) } else { glide::SLOWEST };
            let held = self.sensor_buttons != 0;
            let (glide_x, glide_y) =
                glide_on(&mut self.glides[index], finger, self.touching[index], held, (x, y), slowest, now);
            let (x, y) = (x.saturating_add(glide_x), y.saturating_add(glide_y));
            if (x, y) != (0, 0) {
                let clamp = |value: i32| value.clamp(i16::MIN as i32, i16::MAX as i32) as i16;
                let _ = motions.push(Motion {
                    x: clamp(x),
                    y: clamp(y),
                    scroll: pointer.scroll,
                    fingers: finger.scrolls,
                    counts: pointer.scroll_counts,
                });
            }
        }
        let (stored_digest, force) = (self.stored_digest, self.force);
        let (host, uid) = (self.host, self.board.uid);
        // What the indicator lights go by; on the half that does not type,
        // what the other one says.
        // The radio's state travels in the bits above the three lock keys.
        let radio = pins.wireless().map_or(0, WirelessStatus::to_bits);
        let shows = (engine.active_layers(&**config) as u8, self.locks & 7 | radio);
        // A half with a radio of its own knows that part best itself.
        let shown = match (*leading, split.shows()) {
            (true, _) => shows,
            (false, (layers, locks)) if radio != 0 => (layers, locks & 7 | radio),
            (false, theirs) => theirs,
        };
        self.shown = shown;
        let looks = IndicatorLooks {
            indicators: &config.indicators,
            levels: &config.indicator_levels,
            layer_colors: &config.layer_colors,
        };
        lights.tick(&config.lighting, looks, config.light_power, shown, now, split.clock(now, *leading), pins);
        let prober = match &mut self.mode {
            Mode::Probing(prober) => prober,
            Mode::Holding(_) => return,
            Mode::Typing => {
                let config: &Config = config;
                let hardware = &config.hardware;
                let offset = hardware.split.offset();
                let mut changes: Vec<Change, 16> = Vec::new();
                // More than 16 changes in one millisecond wait for the next
                // scan; by hand this is unreachable.
                scanner.scan(hardware, &config.more_wiring, pins, |change| {
                    let _ = changes.push(change);
                });

                // While the other half types, this one only reports its keys
                // and lights up for those of both.
                let leads = *leading;
                let watch_peer = *peer_watch;
                let mut for_peer: Vec<Event, 16> = Vec::new();
                let mut key = |pos: usize, pressed: bool, own: bool| {
                    if pos >= MAX_KEYS {
                        return;
                    }
                    let pos = pos as u16;
                    *active_at = now;
                    if pressed {
                        lights.key_pressed(&config.lighting, &config.layout, &config.key_parts, pos, now);
                    }
                    if leads {
                        engine.key_event(config, &mut EngineOut { out, cursor }, pos, pressed, now);
                    }
                    if *watch_keys && (own || leads) {
                        event(Event::Key { pos, pressed });
                    }
                    if watch_peer && own {
                        let _ = for_peer.push(Event::Key { pos, pressed });
                    }
                };
                let is_half = hardware.split != SplitConfig::None;
                let mut post = Post::default();
                for change in changes {
                    match change {
                        Change::Key { pos, pressed } => {
                            split.set_local(pos, pressed);
                            key(offset + pos as usize, pressed, true);
                        }
                        Change::Tap(pos) => {
                            if is_half {
                                split.send_tap(link, pos);
                            }
                            key(offset + pos as usize, true, true);
                            key(offset + pos as usize, false, true);
                        }
                    }
                }
                if is_half {
                    let local = hardware.local_positions(&config.more_wiring, &config.encoders);
                    // The first half's positions come first in the keymap.
                    let first = offset == 0;
                    let theirs = if first { local } else { 0 };
                    let now_digest = *digest.get_or_insert_with(|| config.shared_digest());
                    let about = Side {
                        // Without a computer nobody can save what is unsaved
                        // here: this half counts with what it has in flash.
                        digest: if host == HostState::Listening { now_digest } else { stored_digest },
                        base: config.base,
                        revision: config.revision,
                        clean: host != HostState::Listening || now_digest == stored_digest,
                        force,
                    };
                    let two_wires = matches!(hardware.split.link(), Some(jmk_proto::LinkConfig::Uart { .. }));
                    let battery = pins.battery(&config.power.battery);
                    let own = Own { host, first, positions: local, uid, about, shows, two_wires, battery };
                    post = split.tick(now, link, own, |remote| match remote {
                        Remote::Key { pos, pressed } => key(theirs + pos as usize, pressed, false),
                        Remote::Tap(pos) => {
                            key(theirs + pos as usize, true, false);
                            key(theirs + pos as usize, false, false);
                        }
                        Remote::Motion(motion) => {
                            let _ = motions.push(motion);
                        }
                    });
                    pins.other_battery(split.peer_battery(now));
                    let now_leads = split.leading(now, host, first);
                    if now_leads != leads {
                        // Hand over cleanly: nothing stays held on the half
                        // that stops, and the one that starts hears afresh
                        // what the other holds.
                        engine.reset(&mut EngineOut { out, cursor });
                        split.forget_remote();
                        *leading = now_leads;
                    }
                } else {
                    *leading = true;
                }
                if engine.next_deadline(config).is_some_and(|deadline| now >= deadline) {
                    engine.tick(config, &mut EngineOut { out, cursor }, now);
                }
                let keys = cursor.keys();
                let presses = cursor.take_pointing_presses();
                // The trackball keys that act once per press.
                let pressed = |key: PointingKey| presses[key as usize];
                // A glide keeps to the role it started in: a held scroll key
                // let go, or the roles swapped, stops it.
                let scroll_key = PointingKey::Scroll.bit();
                if (keys.pointing ^ *pointing_held) & scroll_key != 0 || pressed(PointingKey::SwapRoles) != 0 {
                    self.glides.iter_mut().for_each(Glide::touched);
                }
                *pointing_held = keys.pointing;
                // Pressed twice is back where it was.
                if pressed(PointingKey::SwapRoles) % 2 == 1 {
                    *swapped = !*swapped;
                }
                if pressed(PointingKey::AxisLock) % 2 == 1 {
                    *axis_lock = !*axis_lock;
                    cursor.set_axis_lock(*axis_lock);
                }
                *speed = (*speed + pressed(PointingKey::Faster) as usize).min(crate::cursor::SPEEDS.len() - 1);
                *speed = speed.saturating_sub(pressed(PointingKey::Slower) as usize);
                for motion in motions {
                    if *leading {
                        let to_host = if host_scrolls { Some(&mut *scrolled) } else { None };
                        move_cursor(cursor, motion, keys, *swapped, crate::cursor::SPEEDS[*speed], to_host);
                    } else if is_half {
                        // The other half types and moves the pointer.
                        split.add_motion(motion);
                    }
                }
                // Sensor buttons, like movement, count on the typing half:
                // its own and those the other half sent.
                let sensor_buttons = if *leading { split.buttons() | split.peer_buttons() } else { 0 };
                cursor.set_sensor_buttons(sensor_buttons);
                cursor.tick(now, out);
                if *scrolled != (0, 0) && now - *scroll_sent >= SCROLL_EVENT_MS {
                    let x = scrolled.0.clamp(i16::MIN as i32, i16::MAX as i32);
                    let y = scrolled.1.clamp(i16::MIN as i32, i16::MAX as i32);
                    *scrolled = (scrolled.0 - x, scrolled.1 - y);
                    *scroll_sent = now;
                    event(Event::Scroll { x: x as i16, y: y as i16 });
                }
                // Tell a watching configurator which layer each press used
                // and which layers are on, so it can show what a key did.
                let resolved = engine.take_resolved();
                if *watch_keys {
                    for key in resolved {
                        event(Event::Resolved { pos: key.pos, layer: key.layer });
                    }
                    let layers = engine.active_layers(config);
                    if *reported_layers != Some(layers) {
                        *reported_layers = Some(layers);
                        event(Event::Layers(layers));
                    }
                }
                if is_half {
                    let parts = core::mem::take(&mut post.parts);
                    self.sync_keymap(now, out, link, post);
                    self.talk_to_peer(now, out, link, parts, for_peer, &mut event);
                }
                return;
            }
        };
        if let Some(contacts) = prober.step(pins) {
            if contacts != self.contacts {
                self.contacts = contacts.clone();
                event(Event::Probe(contacts));
            }
        }
    }

    /// Serve requests from the other half and pass on what it sends back;
    /// see [`crate::peer`].
    fn talk_to_peer(
        &mut self,
        now: Millis,
        out: &mut impl Output,
        link: &mut impl Link,
        parts: Vec<peer::Part, 8>,
        events: Vec<Event, 16>,
        event: &mut impl FnMut(Event),
    ) {
        let connected = self.split.connected(now);
        if connected {
            self.peer_lost = None;
        } else if now - *self.peer_lost.get_or_insert(now) >= PEER_WATCH_MS {
            self.peer_watch = false;
            self.peer.forget_events();
        }
        for part in &parts {
            match self.peer.take(now, part) {
                Taken::Nothing => {}
                Taken::Request(id, bytes) => {
                    let answer = self.serve(&bytes, out);
                    self.peer.answer(now, id, answer);
                }
                Taken::Message(bytes) => event(Event::Peer(bytes)),
            }
        }
        if self.peer.given_up(now, connected) {
            event(Event::Peer(encode(&DeviceMessage::Response(Response::Error(Error::NotConnected)))));
        }
        if self.peer_watch {
            for each in events {
                self.peer.event(&encode(&DeviceMessage::Event(each)));
            }
        }
        self.peer.send(now, &mut self.split, link);
    }

    /// Handle a request that came over the cable; returns the answer as it
    /// would go over USB.
    fn serve(&mut self, bytes: &[u8], out: &mut impl Output) -> peer::Message {
        let response = match postcard::from_bytes::<Request>(bytes) {
            Err(_) => Response::Error(Error::Malformed),
            // Watching for the other half, not for a computer on this one.
            Ok(Request::WatchKeys(on)) => {
                self.peer_watch = on;
                Response::Ok
            }
            // Both would stop this half talking over the cable, and the
            // bootloader waits for a USB cable this half may not have.
            // Scrolling for the balls happens on the half that types, and
            // its events only reach the computer from there.
            Ok(
                Request::StartProbe(_)
                | Request::HoldLow(Some(_))
                | Request::Reboot { bootloader: true }
                | Request::Peer(_)
                | Request::HostScroll(_),
            ) => Response::Error(Error::Unsupported),
            Ok(request) => self.handle(request, out),
        };
        encode(&DeviceMessage::Response(response))
    }

    /// Forget all held keys and layers, also the mouse keys the cursor
    /// holds, and tell the host nothing is pressed.
    pub(crate) fn reset_engine(&mut self, out: &mut impl Output) {
        self.engine.reset(&mut EngineOut { out, cursor: &mut self.cursor });
    }

    /// Go back to the saved configuration, and set up again what follows from
    /// it. The link to the other half stays as it is.
    fn load_saved(&mut self, out: &mut impl Output) {
        // When adding to this list, consider if `factory_reset` needs it too.
        self.reset_engine(out);
        self.release_pins();
        self.storage.load(self.config);
        self.lights.changed();
        self.picture_revision = self.picture_revision.wrapping_add(1);
        // The scanner will not know which keys were down, so it cannot report
        // that they were let go.
        self.split.forget_local_keys();
        self.scanner.configure(
            &self.config.hardware,
            &self.config.more_wiring,
            &self.config.doubles,
            &self.config.encoders,
            &self.config.scan,
            &mut self.pins,
        );
        self.glides = glides_for(&self.config.pointers);
        self.fingers = [Finger::default(); MAX_POINTERS];
    }

    /// Let go of the pins that `Device` drives itself. Call it before the
    /// configuration is replaced, while it still names them.
    fn release_pins(&mut self) {
        self.release_matrix_pins();
        self.release_plain_light();
        self.lights.power_off(self.config.light_power, &mut self.pins);
    }

    /// Bring the two halves' keymaps together; see [`crate::sync`].
    fn sync_keymap(&mut self, now: Millis, out: &mut impl Output, link: &mut impl Link, post: Post) {
        let live = *self.digest.get_or_insert_with(|| self.config.shared_digest());
        let saved = live == self.stored_digest;
        // A half that no computer listens to counts with what it has saved.
        // Changes made on it and never saved give way once the other half
        // needs the saved keymap or brings a newer one.
        let (digest, clean) =
            if self.host == HostState::Listening { (live, saved) } else { (self.stored_digest, true) };
        if let Some((wanted, offset)) = post.fetch {
            if !saved && clean && wanted == digest {
                self.load_saved(out);
                self.digest = None;
            } else if clean && wanted == digest {
                let mut data = [0u8; CHUNK];
                let (len, total) = self.config.shared_chunk(offset as usize, &mut data);
                self.split.send_chunk(link, offset, total as u16, &data[..len]);
            }
        }
        let Some(peer) = self.split.peer(now) else {
            self.compared = None;
            self.fetch = None;
            self.sync = SplitSync::Unknown;
            return;
        };
        let me = Side { digest, base: self.config.base, revision: self.config.revision, clean, force: self.force };
        self.sync_of = Some((live, saved));
        let pair = (digest, peer.digest);
        let since = match self.compared {
            Some((compared, since)) if compared == pair => since,
            _ => now,
        };
        self.compared = Some((pair, since));
        let settled = now - since >= SETTLE_MS && clean && peer.clean;
        let mut verdict = decide(&me, &peer);
        if self.take && verdict != Verdict::Same {
            verdict = Verdict::Fetch;
        }
        if verdict != Verdict::Fetch {
            self.fetch = None;
        }
        self.sync = match verdict {
            Verdict::Same => {
                self.force = false;
                self.take = false;
                if settled {
                    // Remember the agreement, so a later change on one half
                    // is known to be the newer keymap.
                    let revision = me.revision.max(peer.revision);
                    if saved && (self.config.base != Some(digest) || self.config.revision != revision) {
                        self.config.base = Some(digest);
                        self.config.revision = revision;
                        let _ = self.storage.save(self.config);
                    }
                }
                SplitSync::Same
            }
            Verdict::Fetch if settled => {
                self.fetch_from(now, out, link, peer, post);
                SplitSync::Behind
            }
            Verdict::Offer if settled => SplitSync::Ahead,
            Verdict::Conflict if settled => SplitSync::Conflict,
            _ => SplitSync::Unknown,
        };
    }

    /// Take the next piece of the other half's keymap, and the keymap into
    /// use once it is complete.
    fn fetch_from(&mut self, now: Millis, out: &mut impl Output, link: &mut impl Link, peer: Side, post: Post) {
        let fetch = match &mut self.fetch {
            Some(fetch) if fetch.digest == peer.digest => fetch,
            _ => self.fetch.insert(Fetch { digest: peer.digest, got: 0, asked: None }),
        };
        let scratch = self.storage.scratch();
        let mut total = None;
        if let Some(chunk) = post.chunk.filter(|chunk| chunk.offset as usize == fetch.got) {
            let (len, whole) = (chunk.len as usize, chunk.total as usize);
            if whole > scratch.len() || fetch.got + len > whole || len == 0 {
                self.fetch = None;
                return;
            }
            scratch[fetch.got..fetch.got + len].copy_from_slice(&chunk.data[..len]);
            fetch.got += len;
            fetch.asked = None;
            total = Some(whole);
        }
        if total != Some(fetch.got) {
            if fetch.asked.is_none_or(|at| now - at >= RETRY_MS) {
                fetch.asked = Some(now);
                let (digest, offset) = (fetch.digest, fetch.got as u16);
                self.split.send_fetch(link, digest, offset);
            }
            return;
        }
        let Some(Fetch { digest, got, .. }) = self.fetch.take() else { return };
        self.reset_engine(out);
        let taken = self.config.set_shared(&self.storage.scratch()[..got]).is_some();
        if taken && self.config.shared_digest() == digest {
            self.config.revision = peer.revision;
            self.config.base = Some(digest);
            if self.storage.save(self.config).is_ok() {
                self.stored_digest = digest;
            }
        } else {
            // Damaged on the way: back to what was saved, and ask again.
            self.load_saved(out);
        }
        self.digest = None;
        self.take = false;
    }

    /// Call once the port's drivers follow a change to any of these:
    /// - the [`lighting`](Self::lighting) pin
    /// - the split link
    /// - a pointing device
    /// - the display
    ///
    /// A pin they let go of may be wired to a key now, and letting go undid
    /// its setup.
    pub fn claim_pins(&mut self) {
        self.pins.reclaim();
        crate::scan::idle_pins(&self.config.hardware, &self.config.more_wiring, &self.config.encoders, &mut self.pins);
    }

    /// Pending reboot request, if any: `Some(true)` for the bootloader.
    pub fn take_reboot(&mut self) -> Option<bool> {
        self.reboot.take()
    }
}

/// A [`Glide`] for each pointing device, with its settings, standing still.
pub(crate) fn glides_for(pointers: &[Pointer]) -> [Glide; MAX_POINTERS] {
    core::array::from_fn(|index| match pointers.get(index) {
        Some(pointer) => Glide::new(GlideConfig::of(pointer)),
        None => Glide::new(GlideConfig::DEFAULT),
    })
}

/// The slowest a glide may turn a wheel that takes whole notches, one per
/// `counts` of movement: slower, its last notches would come as single jumps.
/// In 1/256 counts per step, as [`Glide::step`] takes it.
fn slowest_in_notches(counts: u8) -> u16 {
    (counts.max(1) as Millis * 256 * glide::STEP_MS / NOTCH_MS) as u16
}

/// What a finger on a pointing device did up to the pass before.
#[derive(Clone, Copy, Default)]
pub(crate) struct Finger {
    /// It was on the device.
    down: bool,
    /// A sensor button was held while it was: it dragged (tap, then touch and
    /// move), so its lift does not glide on after the button let go.
    dragged: bool,
    /// The last movement scrolled by itself (two fingers), so its glide does.
    scrolls: bool,
}

/// Tell a pointing device's [`Glide`] what the finger did this pass, and
/// return the glide's movement, if any. A device that cannot tell whether a
/// finger is on it never glides.
fn glide_on(
    glide: &mut Glide,
    finger: &mut Finger,
    touching: Option<bool>,
    button_held: bool,
    moved: (i32, i32),
    slowest: u16,
    now: Millis,
) -> (i32, i32) {
    let Some(touching) = touching else { return (0, 0) };
    if touching || finger.down {
        // A lift is seen after the movement of the same pass.
        if moved != (0, 0) {
            glide.moved(moved.0, moved.1, now);
        } else if touching {
            glide.touched();
        }
    }
    if touching && button_held {
        finger.dragged = true;
    }
    if finger.down && !touching {
        if finger.dragged {
            glide.touched();
        } else {
            glide.lifted(now);
        }
        finger.dragged = false;
    }
    finger.down = touching;
    if touching {
        (0, 0)
    } else {
        glide.step(slowest, now)
    }
}

/// What the engine sends, with its mouse buttons going through the cursor.
struct EngineOut<'a, O> {
    out: &'a mut O,
    cursor: &'a mut Cursor,
}

impl<O: Output> Output for EngineOut<'_, O> {
    fn keyboard(&mut self, report: &KeyboardReport) {
        self.out.keyboard(report);
    }

    fn consumer(&mut self, usage: u16) {
        self.out.consumer(usage);
    }

    fn custom(&mut self, id: u16, pressed: bool) {
        self.out.custom(id, pressed);
    }

    fn wireless(&mut self, command: Wireless) {
        self.out.wireless(command);
    }

    fn mouse_buttons(&mut self, buttons: u8) {
        self.cursor.set_key_buttons(buttons, self.out);
    }

    fn mouse_keys(&mut self, keys: MouseKeys) {
        self.cursor.set_mouse_keys(keys);
    }

    fn mouse(&mut self, report: &MouseReport) {
        self.out.mouse(report);
    }
}

/// Hand a ball's movement to the pointer or the wheel. A ball scrolls when
/// its settings say so, the other way round while the balls are swapped,
/// and always while a scroll key is held. Scrolling goes to `to_host`
/// instead of the wheel while the configurator scrolls.
fn move_cursor(
    cursor: &mut Cursor,
    motion: Motion,
    keys: MouseKeys,
    swapped: bool,
    speed: u16,
    to_host: Option<&mut (i32, i32)>,
) {
    let held = |key: PointingKey| keys.pointing & key.bit() != 0;
    let (x, y) = (motion.x as i32, motion.y as i32);
    if motion.fingers || motion.scroll != swapped || held(PointingKey::Scroll) {
        match to_host {
            Some(sum) => *sum = (sum.0.saturating_add(x), sum.1.saturating_add(y)),
            None => cursor.scroll(x, y, motion.counts),
        }
    } else {
        cursor.point(x, y, speed, held(PointingKey::Slow));
    }
}

/// A message as it goes over USB, for the other half. One too long for that
/// becomes an error.
fn encode(message: &DeviceMessage) -> peer::Message {
    let mut buf = [0u8; jmk_proto::MAX_PEER_MESSAGE];
    match postcard::to_slice(message, &mut buf) {
        Ok(bytes) => bytes.iter().copied().collect(),
        Err(_) => encode(&DeviceMessage::Response(Response::Error(Error::Full))),
    }
}
