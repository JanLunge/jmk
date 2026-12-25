//! The mouse: turns held mouse buttons, mouse keys and trackball movement
//! into mouse reports.
//!
//! The engine only says which mouse keys are held, as that changes
//! ([`Cursor::set_mouse_keys`]); how far and how often the cursor moves is
//! decided here, once every millisecond. Trackballs add their movement
//! through [`Cursor::point`] and [`Cursor::scroll`] in between.

use jmk_core::{
    Direction,
    Millis,
    MouseKeys,
    MouseReport,
    Output,
};

/// Time between two steps of a moving cursor.
const MOVE_INTERVAL_MS: Millis = 10;
/// Pixels per step when a direction key is first pressed, and once it has
/// been held for `ACCEL_MS`. The speed grows evenly in between.
const MOVE_START: i32 = 2;
const MOVE_MAX: i32 = 20;
const ACCEL_MS: Millis = 1000;
/// A wheel key turns the wheel one step at once, then repeats like a held
/// key: after `WHEEL_DELAY_MS`, every `WHEEL_INTERVAL_MS`.
const WHEEL_DELAY_MS: Millis = 300;
const WHEEL_INTERVAL_MS: Millis = 50;

const UP: u8 = Direction::Up.bit();
const DOWN: u8 = Direction::Down.bit();
const LEFT: u8 = Direction::Left.bit();
const RIGHT: u8 = Direction::Right.bit();

/// A slow pointer moves a quarter of the way.
const SLOW: i32 = 4;
/// Pointer movement is kept in 1/400 counts: a speed in percent times `SLOW`.
const POINTER_UNIT: i32 = 100 * SLOW;
/// Pointer speeds the speed keys step through, in percent.
pub(crate) const SPEEDS: [u16; 9] = [25, 50, 75, 100, 125, 150, 200, 300, 400];
pub(crate) const NORMAL_SPEED: usize = 3;
/// With the axis lock on, scrolling follows the axis that first moves this
/// far, in parts of a notch, and keeps to it until the ball has been still
/// for `UNLOCK_MS`.
const LOCK_PART: i32 = 4;
const UNLOCK_MS: Millis = 300;
/// Fine wheel steps to a notch, as the mouse descriptor's Resolution
/// Multiplier says.
const FINE: i32 = 120;

/// Moving or turning the wheel, which repeats while its keys are held.
#[derive(Clone, Copy, Default)]
struct Repeat {
    /// Since when its keys have been held, and when it next takes a step.
    held: Option<(Millis, Millis)>,
    /// A key was pressed since the last tick. The press makes its own step,
    /// so the next one waits.
    pressed: bool,
}

impl Repeat {
    /// Whether a step is due now, and since when the keys are held.
    fn due(&mut self, active: bool, now: Millis, next: impl FnOnce(Millis) -> Millis) -> Option<Millis> {
        let pressed = core::mem::take(&mut self.pressed);
        if !active {
            self.held = None;
            return None;
        }
        let starts = self.held.is_none();
        let (since, at) = *self.held.get_or_insert((now, now));
        if pressed {
            // Keys held already keep their pace.
            if starts {
                self.held = Some((since, next(now - since) + now));
            }
            return None;
        }
        if now < at {
            return None;
        }
        self.held = Some((since, next(now - since) + now));
        Some(since)
    }
}

#[derive(Default)]
pub(crate) struct Cursor {
    /// The buttons the computer was last told about.
    buttons: u8,
    moving: Repeat,
    wheel: Repeat,
    /// The mouse keys the engine holds.
    keys: MouseKeys,
    /// Steps of the moving keys pressed but not reported yet, as (x, y).
    steps: (i32, i32),
    /// Wheel notches pressed but not reported yet, as (pan, up): a report
    /// holds only one fine notch.
    notches: (i32, i32),
    /// Presses of each [`jmk_core::PointingKey`] not taken yet, by its bit in
    /// [`jmk_core::MouseKeys::pointing`].
    pointing_presses: [u8; u8::BITS as usize],
    /// Trackball movement not reported yet: for the pointer in 1/400 counts
    /// (see `POINTER_UNIT`), for the wheel in 1/120 counts (see `FINE`).
    pointer: (i32, i32),
    turned: (i32, i32),
    /// Keep scrolling to one axis at a time.
    lock: bool,
    /// The axis scrolling keeps to (true for up and down), once decided.
    axis: Option<bool>,
    /// Scrolling held back while the axis is not decided, in 1/120 counts.
    undecided: (i32, i32),
    /// A ball scrolled since the last tick, and when one last did.
    scrolled: bool,
    scrolled_at: Millis,
    /// Sensor counts per notch of the ball that last scrolled.
    counts: i32,
    /// The computer takes the wheel, and the horizontal one, in steps of
    /// 1/120 of a notch.
    fine: (bool, bool),
    /// Mouse buttons a sensor holds, such as a trackpad's tap; added to
    /// those of the mouse keys.
    sensor_buttons: u8,
    /// Mouse buttons the engine holds.
    key_buttons: u8,
}

impl Cursor {
    pub fn new() -> Self {
        Self::default()
    }

    /// Whether the computer reads the wheels in fine steps; see `FINE`.
    pub fn set_fine(&mut self, fine: (bool, bool)) {
        self.fine = fine;
    }

    /// Whether both wheels turn in fine steps.
    pub fn is_fine(&self) -> bool {
        self.fine.0 && self.fine.1
    }

    /// The mouse buttons a sensor holds now, one bit each as in a mouse
    /// report.
    pub fn set_sensor_buttons(&mut self, buttons: u8) {
        self.sensor_buttons = buttons;
    }

    /// Send a change of the engine's mouse buttons at once.
    pub fn set_key_buttons(&mut self, buttons: u8, out: &mut impl Output) {
        self.key_buttons = buttons;
        let buttons = buttons | self.sensor_buttons;
        if buttons != self.buttons {
            out.mouse(&MouseReport { buttons, ..MouseReport::default() });
            self.buttons = buttons;
        }
    }

    /// The engine's mouse keys changed. Each press takes a step, even if
    /// let go before the next tick; holding repeats.
    pub fn set_mouse_keys(&mut self, keys: MouseKeys) {
        let pressed = |held: u8, before: u8| held & !before;
        let moving = pressed(keys.moving, self.keys.moving);
        self.steps.0 += axis(moving, RIGHT, LEFT);
        self.steps.1 += axis(moving, DOWN, UP);
        self.moving.pressed |= moving != 0;
        let wheel = pressed(keys.wheel, self.keys.wheel);
        self.notches.0 += axis(wheel, RIGHT, LEFT);
        self.notches.1 += axis(wheel, UP, DOWN);
        self.wheel.pressed |= wheel != 0;
        let pointing = pressed(keys.pointing, self.keys.pointing);
        for (key, presses) in self.pointing_presses.iter_mut().enumerate() {
            if pointing & 1 << key != 0 {
                *presses = presses.saturating_add(1);
            }
        }
        self.keys = keys;
    }

    /// The mouse keys the engine holds now.
    pub fn keys(&self) -> MouseKeys {
        self.keys
    }

    /// Presses of each [`jmk_core::PointingKey`] since the last call.
    pub fn take_pointing_presses(&mut self) -> [u8; u8::BITS as usize] {
        core::mem::take(&mut self.pointing_presses)
    }

    /// Keep scrolling to one axis at a time, or let it go both ways.
    pub fn set_axis_lock(&mut self, lock: bool) {
        self.lock = lock;
        self.axis = None;
        self.undecided = (0, 0);
    }

    /// A trackball moved the pointer, right and down positive, at `speed`
    /// percent. A slow pointer goes a quarter of that.
    pub fn point(&mut self, x: i32, y: i32, speed: u16, slow: bool) {
        let scale = speed as i32 * if slow { 1 } else { SLOW };
        self.pointer.0 += x * scale;
        self.pointer.1 += y * scale;
    }

    /// A trackball turned the wheel: one notch per `counts` of movement,
    /// sent in 120 fine steps where the computer takes them. Rolling it up
    /// scrolls up, to the right scrolls right.
    pub fn scroll(&mut self, x: i32, y: i32, counts: u8) {
        let counts = counts.max(1) as i32;
        if counts != self.counts {
            self.turned = (0, 0);
            self.counts = counts;
        }
        self.scrolled = true;
        let (x, y) = (x * FINE, y * FINE);
        if !self.lock {
            self.turned.0 += x;
            self.turned.1 += y;
            return;
        }
        match self.axis {
            Some(true) => self.turned.1 += y,
            Some(false) => self.turned.0 += x,
            None => {
                self.undecided.0 += x;
                self.undecided.1 += y;
                let (across, along) = (self.undecided.0.abs(), self.undecided.1.abs());
                if across.max(along) * LOCK_PART >= counts * FINE {
                    let vertical = along >= across;
                    self.axis = Some(vertical);
                    if vertical {
                        self.turned.1 += self.undecided.1;
                    } else {
                        self.turned.0 += self.undecided.0;
                    }
                    self.undecided = (0, 0);
                }
            }
        }
    }

    /// Call every millisecond.
    pub fn tick(&mut self, now: Millis, out: &mut impl Output) {
        let keys = self.keys;
        let mut report = MouseReport { buttons: self.key_buttons | self.sensor_buttons, ..MouseReport::default() };
        if core::mem::take(&mut self.scrolled) {
            self.scrolled_at = now;
        } else if now.saturating_sub(self.scrolled_at) >= UNLOCK_MS && (self.axis.is_some() || self.undecided != (0, 0))
        {
            // The ball came to rest: the next roll picks its axis anew.
            self.axis = None;
            self.undecided = (0, 0);
        }
        // What the balls did comes first; the keys add to it.
        let (x, y) = (self.pointer.0 / POINTER_UNIT, self.pointer.1 / POINTER_UNIT);
        let (x, y) = (x.clamp(i16::MIN as i32, i16::MAX as i32), y.clamp(i16::MIN as i32, i16::MAX as i32));
        self.pointer.0 -= x * POINTER_UNIT;
        self.pointer.1 -= y * POINTER_UNIT;
        // A step is a notch, or 1/120 of one.
        let step = |fine: bool| self.counts.max(1) * if fine { 1 } else { FINE };
        let (pan_step, up_step) = (step(self.fine.1), step(self.fine.0));
        let pan = (self.turned.0 / pan_step).clamp(-127, 127);
        let up = (-self.turned.1 / up_step).clamp(-127, 127);
        self.turned.0 -= pan * pan_step;
        self.turned.1 += up * up_step;
        report.x = x as i16;
        report.y = y as i16;
        report.wheel = up as i8;
        report.pan = pan as i8;
        if let Some(since) = self.moving.due(keys.moving != 0, now, |_| MOVE_INTERVAL_MS) {
            let speed = speed(now - since);
            report.x = report.x.saturating_add((axis(keys.moving, RIGHT, LEFT) * speed) as i16);
            report.y = report.y.saturating_add((axis(keys.moving, DOWN, UP) * speed) as i16);
        }
        // A wheel key turns a whole notch either way.
        let notch = |fine: bool| if fine { FINE } else { 1 };
        let wheel_wait = |held| if held == 0 { WHEEL_DELAY_MS } else { WHEEL_INTERVAL_MS };
        if self.wheel.due(keys.wheel != 0, now, wheel_wait).is_some() {
            report.wheel = report.wheel.saturating_add((axis(keys.wheel, UP, DOWN) * notch(self.fine.0)) as i8);
            report.pan = report.pan.saturating_add((axis(keys.wheel, RIGHT, LEFT) * notch(self.fine.1)) as i8);
        }
        // Each press steps once, held or not.
        let steps = core::mem::take(&mut self.steps);
        report.x = report.x.saturating_add((steps.0 * MOVE_START) as i16);
        report.y = report.y.saturating_add((steps.1 * MOVE_START) as i16);
        let (pan_notch, up_notch) = (notch(self.fine.1), notch(self.fine.0));
        let pan = self.notches.0.clamp(-127 / pan_notch, 127 / pan_notch);
        let up = self.notches.1.clamp(-127 / up_notch, 127 / up_notch);
        self.notches = (self.notches.0 - pan, self.notches.1 - up);
        report.pan = report.pan.saturating_add((pan * pan_notch) as i8);
        report.wheel = report.wheel.saturating_add((up * up_notch) as i8);
        let moved = report.x != 0 || report.y != 0 || report.wheel != 0 || report.pan != 0;
        if moved || report.buttons != self.buttons {
            out.mouse(&report);
            self.buttons = report.buttons;
        }
    }
}

/// 1, -1 or 0 (both or neither held).
fn axis(held: u8, plus: u8, minus: u8) -> i32 {
    (held & plus != 0) as i32 - (held & minus != 0) as i32
}

/// Pixels per step after the keys have been held this long.
fn speed(held: Millis) -> i32 {
    let held = held.min(ACCEL_MS) as i32;
    MOVE_START + (MOVE_MAX - MOVE_START) * held / ACCEL_MS as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Log(std::vec::Vec<MouseReport>);

    impl Output for Log {
        fn keyboard(&mut self, _: &jmk_core::KeyboardReport) {}
        fn mouse(&mut self, report: &MouseReport) {
            self.0.push(*report);
        }
    }

    fn run(cursor: &mut Cursor, keys: MouseKeys, from: Millis, to: Millis) -> std::vec::Vec<MouseReport> {
        let mut log = Log::default();
        cursor.set_mouse_keys(keys);
        for now in from..to {
            cursor.tick(now, &mut log);
        }
        log.0
    }

    #[test]
    fn key_buttons_are_sent_at_once_with_a_sensor_s() {
        let mut cursor = Cursor::new();
        let mut log = Log::default();
        // A tap goes out pressed and let go, before any tick.
        cursor.set_key_buttons(1, &mut log);
        cursor.set_key_buttons(0, &mut log);
        cursor.set_key_buttons(0, &mut log);
        assert_eq!(log.0, [MouseReport { buttons: 1, ..Default::default() }, MouseReport::default()]);
        assert!(run(&mut cursor, MouseKeys::default(), 0, 10).is_empty());
        // A sensor's buttons stay held alongside.
        cursor.set_sensor_buttons(2);
        let mut log = Log::default();
        cursor.set_key_buttons(1, &mut log);
        cursor.set_key_buttons(0, &mut log);
        assert_eq!(
            log.0,
            [MouseReport { buttons: 3, ..Default::default() }, MouseReport { buttons: 2, ..Default::default() }]
        );
    }

    #[test]
    fn cursor_moves_at_once_then_every_interval_and_speeds_up() {
        let mut cursor = Cursor::new();
        let keys = MouseKeys { moving: RIGHT | UP, ..Default::default() };
        let reports = run(&mut cursor, keys, 100, 100 + ACCEL_MS + 1);
        assert_eq!(reports.len() as Millis, ACCEL_MS / MOVE_INTERVAL_MS + 1);
        assert_eq!((reports[0].x, reports[0].y), (MOVE_START as i16, -MOVE_START as i16));
        let last = reports.last().unwrap();
        assert_eq!((last.x, last.y), (MOVE_MAX as i16, -MOVE_MAX as i16));
        assert!(reports.windows(2).all(|w| w[1].x >= w[0].x));
        // Let go and press again: slow again.
        run(&mut cursor, MouseKeys::default(), 2000, 2001);
        assert_eq!(run(&mut cursor, keys, 2001, 2002)[0].x, MOVE_START as i16);
    }

    #[test]
    fn opposite_directions_cancel() {
        let mut cursor = Cursor::new();
        assert!(run(&mut cursor, MouseKeys { moving: LEFT | RIGHT, ..Default::default() }, 0, 50).is_empty());
    }

    #[test]
    fn wheel_steps_once_then_repeats_after_a_delay() {
        let mut cursor = Cursor::new();
        let down = MouseKeys { wheel: DOWN, ..Default::default() };
        let reports = run(&mut cursor, down, 0, WHEEL_DELAY_MS);
        assert_eq!(reports, [MouseReport { wheel: -1, ..Default::default() }]);
        let reports = run(&mut cursor, down, WHEEL_DELAY_MS, WHEEL_DELAY_MS + 2 * WHEEL_INTERVAL_MS);
        assert_eq!(reports.len(), 2);
        let right = MouseKeys { wheel: RIGHT, ..Default::default() };
        assert_eq!(run(&mut cursor, right, 1000, 1001)[0].pan, 1);
    }

    #[test]
    fn another_wheel_key_does_not_hurry_the_held_one() {
        let mut cursor = Cursor::new();
        let up = MouseKeys { wheel: UP, ..Default::default() };
        assert_eq!(run(&mut cursor, up, 0, 100).len(), 1);
        // The press of right steps once; up still waits for its delay.
        let both = MouseKeys { wheel: UP | RIGHT, ..Default::default() };
        let reports = run(&mut cursor, both, 100, WHEEL_DELAY_MS);
        assert_eq!(reports, [MouseReport { pan: 1, ..Default::default() }]);
        let reports = run(&mut cursor, both, WHEEL_DELAY_MS, WHEEL_DELAY_MS + 1);
        assert_eq!(reports, [MouseReport { wheel: 1, pan: 1, ..Default::default() }]);
    }

    #[test]
    fn moving_and_turning_the_wheel_at_once_are_kept_apart() {
        let mut cursor = Cursor::new();
        let keys = MouseKeys { moving: UP, wheel: UP, ..Default::default() };
        let reports = run(&mut cursor, keys, 0, 1);
        assert_eq!(reports, [MouseReport { y: -MOVE_START as i16, wheel: 1, ..Default::default() }]);
    }

    /// Press and let go of `keys` `times` times.
    fn tap(cursor: &mut Cursor, keys: MouseKeys, times: usize) {
        for _ in 0..times {
            cursor.set_mouse_keys(keys);
            cursor.set_mouse_keys(MouseKeys::default());
        }
    }

    #[test]
    fn each_wheel_press_turns_a_notch_even_if_let_go() {
        let mut cursor = Cursor::new();
        let up = MouseKeys { wheel: UP, ..Default::default() };
        let down = MouseKeys { wheel: DOWN, ..Default::default() };
        tap(&mut cursor, up, 3);
        assert_eq!(run(&mut cursor, MouseKeys::default(), 0, 1), [MouseReport { wheel: 3, ..Default::default() }]);
        // Up and down between two ticks turn both ways.
        tap(&mut cursor, up, 1);
        tap(&mut cursor, down, 1);
        assert!(run(&mut cursor, MouseKeys::default(), 1, 2).is_empty());
        // In fine steps a report holds one notch: the rest follow.
        cursor.set_fine((true, true));
        tap(&mut cursor, up, 2);
        let notch = MouseReport { wheel: 120, ..Default::default() };
        assert_eq!(run(&mut cursor, MouseKeys::default(), 2, 5), [notch, notch]);
    }

    #[test]
    fn each_pointing_key_press_counts_even_if_let_go() {
        let mut cursor = Cursor::new();
        let faster = MouseKeys { pointing: jmk_core::PointingKey::Faster.bit(), ..Default::default() };
        tap(&mut cursor, faster, 2);
        assert_eq!(cursor.take_pointing_presses(), [0, 0, 0, 0, 2, 0, 0, 0]);
        assert_eq!(cursor.take_pointing_presses(), [0; 8]);
    }

    #[test]
    fn a_held_button_rides_along_with_movement() {
        let mut cursor = Cursor::new();
        cursor.set_key_buttons(1, &mut Log::default());
        let reports = run(&mut cursor, MouseKeys { moving: DOWN, ..Default::default() }, 0, 1);
        assert_eq!(reports, [MouseReport { buttons: 1, y: MOVE_START as i16, ..Default::default() }]);
    }

    #[test]
    fn a_ball_turns_the_wheel_a_notch_per_counts_and_keeps_the_rest() {
        let mut cursor = Cursor::new();
        // Rolled up 50 counts at 20 a notch: two notches up, 10 counts kept.
        cursor.scroll(0, -50, 20);
        assert_eq!(run(&mut cursor, MouseKeys::default(), 0, 2), [MouseReport { wheel: 2, ..Default::default() }]);
        cursor.scroll(0, -10, 20);
        assert_eq!(run(&mut cursor, MouseKeys::default(), 2, 3), [MouseReport { wheel: 1, ..Default::default() }]);
        cursor.scroll(45, 0, 20);
        assert_eq!(run(&mut cursor, MouseKeys::default(), 3, 4), [MouseReport { pan: 2, ..Default::default() }]);
    }

    #[test]
    fn with_fine_wheels_a_ball_scrolls_in_120ths_of_a_notch() {
        let mut cursor = Cursor::new();
        cursor.set_fine((true, false));
        // 5 counts at 20 a notch is a quarter notch: 30 fine steps.
        cursor.scroll(5, -5, 20);
        assert_eq!(run(&mut cursor, MouseKeys::default(), 0, 2), [MouseReport { wheel: 30, ..Default::default() }]);
        // The horizontal wheel was not asked for fine steps: nothing yet.
        cursor.scroll(15, 0, 20);
        assert_eq!(run(&mut cursor, MouseKeys::default(), 2, 3), [MouseReport { pan: 1, ..Default::default() }]);
        // A wheel key still turns a whole notch.
        let up = MouseKeys { wheel: UP, ..Default::default() };
        assert_eq!(run(&mut cursor, up, 3, 4), [MouseReport { wheel: 120, ..Default::default() }]);
    }

    #[test]
    fn a_slow_pointer_goes_a_quarter_of_the_way_without_losing_any() {
        let mut cursor = Cursor::new();
        cursor.point(10, -3, 100, false);
        assert_eq!(run(&mut cursor, MouseKeys::default(), 0, 2), [MouseReport { x: 10, y: -3, ..Default::default() }]);
        cursor.point(6, 0, 100, true);
        assert_eq!(run(&mut cursor, MouseKeys::default(), 2, 3), [MouseReport { x: 1, ..Default::default() }]);
        cursor.point(2, 0, 100, true);
        assert_eq!(run(&mut cursor, MouseKeys::default(), 3, 4), [MouseReport { x: 1, ..Default::default() }]);
    }

    #[test]
    fn the_pointer_speed_scales_movement_and_keeps_the_rest() {
        let mut cursor = Cursor::new();
        cursor.point(3, 0, 150, false);
        assert_eq!(run(&mut cursor, MouseKeys::default(), 0, 1)[0].x, 4);
        cursor.point(1, 0, 150, false);
        // 0.5 left over plus 1.5: two.
        assert_eq!(run(&mut cursor, MouseKeys::default(), 1, 2)[0].x, 2);
    }

    #[test]
    fn with_the_axis_lock_scrolling_keeps_to_the_axis_it_started_on_until_the_ball_rests() {
        let mut cursor = Cursor::new();
        cursor.set_axis_lock(true);
        // Mostly down with some drift to the right: only down counts.
        for now in 0..10 {
            cursor.scroll(3, 10, 20);
            run(&mut cursor, MouseKeys::default(), now, now + 1);
        }
        cursor.scroll(30, 0, 20);
        let reports = run(&mut cursor, MouseKeys::default(), 10, 11);
        assert!(reports.iter().all(|report| report.pan == 0));
        // After a rest, sideways is free to take over.
        run(&mut cursor, MouseKeys::default(), 11, 11 + UNLOCK_MS + 1);
        cursor.scroll(45, 2, 20);
        let reports = run(&mut cursor, MouseKeys::default(), 400, 401);
        assert_eq!((reports[0].pan, reports[0].wheel), (2, 0));
        // Free scrolling goes both ways at once.
        cursor.set_axis_lock(false);
        cursor.scroll(40, -40, 20);
        let reports = run(&mut cursor, MouseKeys::default(), 402, 403);
        assert_eq!((reports[0].pan, reports[0].wheel), (2, 2));
    }
}
