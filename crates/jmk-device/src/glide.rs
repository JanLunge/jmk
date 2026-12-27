//! Inertia: movement that goes on after a finger lifts off a trackpad, and
//! slows down until it stops.
//!
//! A [`Glide`] belongs to one pointing device. It knows nothing of chips,
//! buses, or whether the movement points or scrolls: it is told what the
//! finger did ([`Glide::moved`], [`Glide::lifted`], [`Glide::touched`]) and
//! asked, on its own clock, for the movement that comes after
//! ([`Glide::step`]).
//!
//! The speed at the lift is taken from the last [`WINDOW_MS`] of movement,
//! not from the last report alone: a trackpad drops reports during a fast
//! flick, and one report says little about the speed. The glide then loses
//! the same share of its speed every step, so it fades out: a flick twice as
//! fast goes twice as far. It keeps the direction of the flick, so a diagonal
//! one does not end up moving along one axis only. Whole numbers only: the
//! RP2040 has no floating point unit.

use jmk_core::Millis;
use jmk_proto::{
    Pointer,
    PointerSetting,
};

/// Time between two steps of a glide.
pub const STEP_MS: Millis = 10;
/// How far back movement counts for the speed at the lift.
pub const WINDOW_MS: Millis = 50;
/// Movement remembered for that, at most: more reports than arrive in
/// [`WINDOW_MS`] from any trackpad we know.
const SAMPLES: usize = 16;
/// Speeds and distances are kept in 1/65536 counts.
const UNIT: i64 = 65536;
/// Friction that takes all of the speed in one step: 100%, in 1/32 percent.
const FULL_FRICTION: i64 = 3200;
/// The speed at which a glide may stop unnoticed: a tenth of a count per step.
pub const SLOWEST: u16 = 26;
/// The longest a glide takes for a notch of a wheel that takes whole ones.
const NOTCH_MS: Millis = 100;

/// How a glide behaves.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GlideConfig {
    /// The speed a finger must have when it lifts for the movement to go on:
    /// counts per step (`STEP_MS`), from the movement in the last
    /// `WINDOW_MS`. The glide itself starts at the finger's own speed.
    pub glide_speed_threshold: u16,
    /// How quickly a glide slows down: the share of its speed lost per step,
    /// in 1/32 percent. Larger stops sooner. 0 never slows: the movement
    /// cruises on until a finger touches again.
    pub friction: u16,
}

impl GlideConfig {
    /// QMK's threshold for its cursor glide, and about 3% lost per step.
    pub const DEFAULT: GlideConfig = GlideConfig { glide_speed_threshold: 10, friction: 102 };
}

impl GlideConfig {
    /// A pointer's glide settings: those in its list, the defaults for the rest.
    pub fn of(pointer: &Pointer) -> Self {
        let mut config = Self::DEFAULT;
        for setting in &pointer.settings {
            match *setting {
                PointerSetting::GlideFriction(friction) => config.friction = friction,
                PointerSetting::GlideSpeedThreshold(speed) => config.glide_speed_threshold = speed,
                PointerSetting::TapMs(_)
                | PointerSetting::TapTravel(_)
                | PointerSetting::TapDragMs(_)
                | PointerSetting::Rotation(_) => {}
            }
        }
        config
    }
}

impl Default for GlideConfig {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// Movement as one report brought it.
#[derive(Clone, Copy, Default)]
struct Sample {
    x: i32,
    y: i32,
    at: Millis,
}

/// A glide under way.
#[derive(Clone, Copy)]
struct Gliding {
    /// The speed at the lift, per step: along each axis, and its length.
    vx: i64,
    vy: i64,
    v: i64,
    /// The speed now.
    speed: i64,
    /// Movement not handed out yet: less than a count.
    x: i64,
    y: i64,
    /// When the last step was taken.
    at: Millis,
}

/// The inertia of one pointing device.
pub struct Glide {
    config: GlideConfig,
    /// The latest movement, oldest first.
    samples: [Sample; SAMPLES],
    count: usize,
    gliding: Option<Gliding>,
}

impl Glide {
    pub fn new(config: GlideConfig) -> Self {
        Self { config, samples: [Sample::default(); SAMPLES], count: 0, gliding: None }
    }

    /// The finger moved this far. It is on the pad, so a glide stops.
    pub fn moved(&mut self, x: i32, y: i32, now: Millis) {
        self.gliding = None;
        if self.count == SAMPLES {
            self.samples.copy_within(1.., 0);
            self.count -= 1;
        }
        self.samples[self.count] = Sample { x, y, at: now };
        self.count += 1;
    }

    /// The finger is on the pad without moving: a glide stops.
    pub fn touched(&mut self) {
        self.gliding = None;
    }

    /// What moved so far no longer counts, and a glide stops: from now on the
    /// movement means something else (scrolling instead of pointing).
    pub fn forget(&mut self) {
        self.gliding = None;
        self.count = 0;
    }

    /// The finger lifted. If it was moving fast enough, a glide starts.
    pub fn lifted(&mut self, now: Millis) {
        let recent = &self.samples[..self.count];
        self.gliding = speed(recent, now).and_then(|(vx, vy)| {
            let v = (vx * vx + vy * vy).unsigned_abs().isqrt() as i64;
            (v >= self.config.glide_speed_threshold as i64 * UNIT).then_some(Gliding {
                vx,
                vy,
                v,
                speed: v,
                x: 0,
                y: 0,
                at: now,
            })
        });
        self.count = 0;
    }

    /// Whether movement is still going on after a lift.
    pub fn is_gliding(&self) -> bool {
        self.gliding.is_some()
    }

    /// The movement of the glide since the last step, once a step is due;
    /// (0, 0) otherwise, and once it has stopped. It stops when it is slower
    /// than `slowest`, in 1/256 counts per step.
    pub fn step(&mut self, slowest: u16, now: Millis) -> (i32, i32) {
        let Some(glide) = &mut self.gliding else { return (0, 0) };
        if now < glide.at + STEP_MS {
            return (0, 0);
        }
        if glide.speed < slowest as i64 * UNIT / 256 {
            self.gliding = None;
            return (0, 0);
        }
        glide.at = now;
        let friction = (self.config.friction as i64).min(FULL_FRICTION);
        let slowing = glide.speed * friction / FULL_FRICTION;
        let distance = glide.speed - slowing / 2;
        glide.speed -= slowing;
        // Along the direction of the flick, in whole counts.
        glide.x += distance * glide.vx / glide.v;
        glide.y += distance * glide.vy / glide.v;
        let moved = (glide.x / UNIT, glide.y / UNIT);
        glide.x -= moved.0 * UNIT;
        glide.y -= moved.1 * UNIT;
        (moved.0 as i32, moved.1 as i32)
    }
}

/// The slowest a glide may turn a wheel that takes whole notches, one per
/// `counts` of movement: slower, its last notches would come as single jumps.
/// In 1/256 counts per step, as [`Glide::step`] takes it.
pub(crate) fn slowest_in_notches(counts: u8) -> u16 {
    (counts.max(1) as Millis * 256 * STEP_MS / NOTCH_MS) as u16
}

/// The speed of the movement in the last [`WINDOW_MS`] before `now`, per
/// step; `None` without any.
fn speed(samples: &[Sample], now: Millis) -> Option<(i64, i64)> {
    let recent: &[Sample] = match samples.iter().position(|sample| sample.at + WINDOW_MS >= now) {
        Some(first) => &samples[first..],
        None => &[],
    };
    let (first, last) = (recent.first()?, recent.last()?);
    let (x, y) = recent.iter().fold((0i64, 0i64), |(x, y), sample| (x + sample.x as i64, y + sample.y as i64));
    // The first report's movement happened before it arrived, over the time
    // since the report before it: not known, so the reports' usual interval.
    let between = recent.len().saturating_sub(1) as Millis;
    let interval = (last.at - first.at).checked_div(between).unwrap_or(STEP_MS);
    // A finger that rested before it lifted was slower than its reports say.
    let span = (last.at - first.at + interval).max(now - first.at).max(1);
    let per_step = |counts: i64| counts * UNIT * STEP_MS as i64 / span as i64;
    Some((per_step(x), per_step(y)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A finger that moves `(x, y)` every 10 ms for `reports` reports, from
    /// time 0, then lifts 10 ms after the last.
    fn flick(glide: &mut Glide, x: i32, y: i32, reports: u64) -> Millis {
        for report in 0..reports {
            glide.moved(x, y, report * 10);
        }
        let lift = reports * 10;
        glide.lifted(lift);
        lift
    }

    /// Every step of a glide from `start` until it stops, added up, and how
    /// many steps moved.
    fn run(glide: &mut Glide, start: Millis) -> (i64, i64, usize) {
        let (mut x, mut y, mut steps) = (0i64, 0i64, 0);
        let mut now = start;
        while glide.is_gliding() {
            now += 1;
            let (dx, dy) = glide.step(SLOWEST, now);
            if (dx, dy) != (0, 0) {
                steps += 1;
            }
            (x, y) = (x + dx as i64, y + dy as i64);
            assert!(now < start + 100_000, "the glide does not stop");
        }
        (x, y, steps)
    }

    #[test]
    fn a_slow_movement_does_not_glide() {
        let mut glide = Glide::new(GlideConfig::DEFAULT);
        flick(&mut glide, 5, 0, 5);
        assert!(!glide.is_gliding());
    }

    #[test]
    fn a_flick_glides_on_and_slows_to_a_stop() {
        let mut glide = Glide::new(GlideConfig::DEFAULT);
        let lift = flick(&mut glide, 20, 0, 5);
        assert!(glide.is_gliding());
        let mut steps = std::vec::Vec::new();
        let mut now = lift;
        while glide.is_gliding() {
            now += STEP_MS;
            steps.push(glide.step(SLOWEST, now).0);
        }
        // It starts near the flick's speed, never speeds up, and slows down.
        assert!((15..=20).contains(&steps[0]), "first step {}", steps[0]);
        assert!(steps.windows(2).all(|pair| pair[1] <= pair[0] + 1), "{steps:?}");
        assert!(steps.iter().all(|step| *step >= 0));
        // The speed over the share lost per step: 20 counts at about 3.2%.
        let total: i32 = steps.iter().sum();
        assert!((580..=640).contains(&total), "glided {total}");
        // The end fades: the last of the speed takes far longer to go than
        // as much of it at the start.
        let between = |from: i32, to: i32| steps.iter().filter(|step| (to..from).contains(step)).count();
        assert!(between(5, 1) > 3 * between(19, 15), "{steps:?}");
    }

    #[test]
    fn a_flick_twice_as_fast_goes_twice_as_far() {
        let glided = |speed: i32| {
            let mut glide = Glide::new(GlideConfig::DEFAULT);
            let lift = flick(&mut glide, speed, 0, 5);
            run(&mut glide, lift).0
        };
        let (slow, fast) = (glided(20), glided(40));
        assert!((slow * 19 / 10..=slow * 21 / 10).contains(&fast), "{slow}, then {fast}");
    }

    #[test]
    fn it_stops_at_the_slowest_speed_asked_for() {
        let mut glide = Glide::new(GlideConfig::DEFAULT);
        let mut now = flick(&mut glide, 20, 0, 5);
        let mut last = 0;
        while glide.is_gliding() {
            now += STEP_MS;
            let (moved, _) = glide.step(4 * 256, now);
            if moved != 0 {
                last = moved;
            }
        }
        assert!((3..=4).contains(&last), "last step {last}");
    }

    #[test]
    fn friction_stronger_than_the_flick_stops_it_without_turning_back() {
        let mut glide = Glide::new(GlideConfig { friction: u16::MAX, ..GlideConfig::DEFAULT });
        let lift = flick(&mut glide, 20, 0, 5);
        let (x, _, steps) = run(&mut glide, lift);
        assert_eq!((x, steps), (10, 1));
    }

    #[test]
    fn a_diagonal_flick_keeps_its_direction_to_the_end() {
        let mut glide = Glide::new(GlideConfig::DEFAULT);
        let lift = flick(&mut glide, 30, -10, 5);
        let (x, y, _) = run(&mut glide, lift);
        assert!(x > 0 && y < 0);
        // Three to one, as the flick.
        assert!((x + 3 * y).abs() <= 3, "{x}, {y}");
    }

    #[test]
    fn steps_come_every_step_ms_only() {
        let mut glide = Glide::new(GlideConfig::DEFAULT);
        let lift = flick(&mut glide, 20, 0, 5);
        assert_eq!(glide.step(SLOWEST, lift + 1), (0, 0));
        assert_eq!(glide.step(SLOWEST, lift + STEP_MS - 1), (0, 0));
        assert_ne!(glide.step(SLOWEST, lift + STEP_MS), (0, 0));
        assert_eq!(glide.step(SLOWEST, lift + STEP_MS + 1), (0, 0));
    }

    #[test]
    fn touching_or_moving_again_stops_the_glide() {
        let mut glide = Glide::new(GlideConfig::DEFAULT);
        let lift = flick(&mut glide, 20, 0, 5);
        glide.step(SLOWEST, lift + STEP_MS);
        glide.touched();
        assert!(!glide.is_gliding());
        assert_eq!(glide.step(SLOWEST, lift + 2 * STEP_MS), (0, 0));

        let lift = flick(&mut glide, 20, 0, 5);
        glide.moved(1, 0, lift + 5);
        assert!(!glide.is_gliding());
    }

    #[test]
    fn only_the_movement_just_before_the_lift_counts() {
        // Fast long ago, then the finger rests before it lifts.
        let mut glide = Glide::new(GlideConfig::DEFAULT);
        flick(&mut glide, 40, 0, 3);
        glide.moved(40, 0, 0);
        glide.lifted(WINDOW_MS + 200);
        assert!(!glide.is_gliding());
    }

    #[test]
    fn a_finger_that_rests_before_it_lifts_does_not_glide() {
        // A flick, then the finger stays put for 50 ms before it lifts.
        let mut glide = Glide::new(GlideConfig::DEFAULT);
        for report in 0..5 {
            glide.moved(20, 0, report * 10);
        }
        glide.lifted(90);
        assert!(!glide.is_gliding());
    }

    #[test]
    fn a_dropped_report_does_not_change_the_speed() {
        // The same flick: every report, and with every other report lost,
        // its movement arriving with the next.
        let mut even = Glide::new(GlideConfig::DEFAULT);
        let lift = flick(&mut even, 20, 0, 6);
        let mut gappy = Glide::new(GlideConfig::DEFAULT);
        for report in [1u64, 3, 5] {
            gappy.moved(40, 0, report * 10);
        }
        gappy.lifted(lift);
        let (a, _, _) = run(&mut even, lift);
        let (b, _, _) = run(&mut gappy, lift);
        assert!((a - b).abs() <= a / 10, "{a} against {b}");
    }

    #[test]
    fn without_friction_it_cruises_on_until_a_touch() {
        let mut glide = Glide::new(GlideConfig { friction: 0, ..GlideConfig::DEFAULT });
        let lift = flick(&mut glide, 20, 0, 5);
        let mut now = lift;
        for _ in 0..10_000 {
            now += STEP_MS;
            assert_eq!(glide.step(SLOWEST, now), (20, 0));
        }
        glide.touched();
        assert!(!glide.is_gliding());
    }

    #[test]
    fn more_friction_stops_sooner() {
        let mut light = Glide::new(GlideConfig::DEFAULT);
        let mut heavy = Glide::new(GlideConfig { friction: 400, ..GlideConfig::DEFAULT });
        let lift = flick(&mut light, 20, 0, 5);
        flick(&mut heavy, 20, 0, 5);
        let (far, _, long) = run(&mut light, lift);
        let (near, _, short) = run(&mut heavy, lift);
        assert!(near < far && short < long);
    }

    #[test]
    fn a_pointers_glide_settings_come_from_its_list_with_defaults_for_the_rest() {
        let bus = jmk_proto::Bus::I2c(jmk_proto::I2cPins { sda: 14, scl: 15 });
        let mut pointer = Pointer::new(jmk_proto::PointerWiring::new(jmk_proto::Chip::Cirque, bus));
        assert_eq!(GlideConfig::of(&pointer), GlideConfig::DEFAULT);
        pointer.settings = [PointerSetting::TapMs(100), PointerSetting::GlideFriction(0)].into_iter().collect();
        assert_eq!(GlideConfig::of(&pointer), GlideConfig { friction: 0, ..GlideConfig::DEFAULT });
    }

    #[test]
    fn a_lift_without_movement_does_nothing() {
        let mut glide = Glide::new(GlideConfig::DEFAULT);
        glide.lifted(100);
        assert!(!glide.is_gliding());
        assert_eq!(glide.step(SLOWEST, 200), (0, 0));
    }
}
