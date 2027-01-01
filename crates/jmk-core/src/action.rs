//! What a key does. These types are stored in flash and sent to the
//! configurator, so they are small, `Copy` and serialisable.

use heapless::Vec;
use serde::{
    Deserialize,
    Serialize,
};

/// An action that needs no timing decision.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum Basic {
    #[default]
    None,
    /// HID keyboard usage, including the modifier usages 0xE0..=0xE7.
    Key(u8),
    /// One or more modifiers, as a report bitmask.
    Mods(u8),
    /// A key sent together with modifiers, e.g. Shift+1.
    ModKey {
        mods: u8,
        key: u8,
    },
    /// HID consumer usage (media keys).
    Consumer(u16),
    /// Layer is active while the key is held.
    MomentaryLayer(u8),
    ToggleLayer(u8),
    /// Switch to this layer and turn all other toggled layers off.
    ToLayer(u8),
    /// Modifiers that apply to the next key press only.
    OneShotMods(u8),
    /// Play the macro with this index.
    Macro(u8),
    /// Handed to the firmware's plugin hooks via [`crate::Output::custom`].
    Custom(u16),
    /// Mouse buttons, one bit each: bit 0 is the left button, then right,
    /// middle, back, forward.
    MouseButtons(u8),
    /// Moves the cursor for as long as it is held.
    MouseMove(Direction),
    /// Turns the wheel for as long as it is held.
    MouseWheel(Direction),
    /// Changes what the trackballs do.
    Pointing(PointingKey),
    /// Bluetooth profiles and the choice between USB and Bluetooth; on a
    /// keyboard without a radio it does nothing.
    Wireless(Wireless),
    /// A key that stays down after a tap until the next key is pressed, so
    /// that the two reach the computer together: F3 and then H types F3+H.
    /// Pressed again before that, it lets go. Held, it is an ordinary key.
    OneShotKey(u8),
    /// The layer is on for the next key press only. Held, it is on while
    /// held, as [`Basic::MomentaryLayer`]. Pressed again before another key,
    /// it is off again.
    OneShotLayer(u8),
    /// Switch to the layer above or below the one switched to, for a knob
    /// that goes through the layers. All other toggled layers go off, as
    /// with [`Basic::ToLayer`].
    StepLayer(LayerStep),
    /// Changes what the lights show; see [`crate::Engine::take_light_keys`].
    Lighting(LightKey),
}

/// What a [`Basic::Lighting`] key does when pressed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum LightKey {
    /// Switch the lights off, and on again as they were.
    Toggle,
    NextEffect,
    PreviousEffect,
    Brighter,
    Dimmer,
    /// The colour further along the rainbow, and back.
    NextHue,
    PreviousHue,
    /// A stronger colour, or one closer to white.
    MoreColor,
    LessColor,
    Faster,
    Slower,
}

impl LightKey {
    /// In the order of their numbers, by which the halves of a split name them.
    pub const ALL: [LightKey; 11] = [
        LightKey::Toggle,
        LightKey::NextEffect,
        LightKey::PreviousEffect,
        LightKey::Brighter,
        LightKey::Dimmer,
        LightKey::NextHue,
        LightKey::PreviousHue,
        LightKey::MoreColor,
        LightKey::LessColor,
        LightKey::Faster,
        LightKey::Slower,
    ];
}

/// Where a [`Basic::StepLayer`] key goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum LayerStep {
    /// One up; on the highest layer nothing happens.
    Next,
    /// One down; on the base layer nothing happens.
    Previous,
    /// One up, and from the highest layer to the base.
    NextAround,
    /// One down, and from the base to the highest layer.
    PreviousAround,
}

impl LayerStep {
    /// The layer one step from `layer`, on a keyboard with `count` layers.
    pub fn from(self, layer: u8, count: u8) -> u8 {
        let top = count.saturating_sub(1);
        match self {
            LayerStep::Next => layer.saturating_add(1).min(top),
            LayerStep::Previous => layer.min(top).saturating_sub(1),
            LayerStep::NextAround if layer >= top => 0,
            LayerStep::NextAround => layer + 1,
            LayerStep::PreviousAround if layer == 0 => top,
            LayerStep::PreviousAround => layer.min(top).saturating_sub(1),
        }
    }
}

/// Keys for the trackballs (or other motion sensors) of a keyboard.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum PointingKey {
    /// Each press swaps the roles of the balls: the one that moved the
    /// pointer scrolls and the other way round.
    SwapRoles,
    /// While held, every ball scrolls.
    Scroll,
    /// While held, the pointer moves a quarter as far, for fine work.
    Slow,
    /// Each press switches between scrolling along one axis at a time (the
    /// one the ball first moves along, until it rests) and scrolling freely,
    /// as on a canvas. Scrolling starts out kept to one axis.
    AxisLock,
    /// Each press makes the pointer a step faster or slower, from a quarter
    /// to four times its speed. Back to normal when the keyboard restarts.
    Faster,
    Slower,
}

impl PointingKey {
    /// Its bit in [`MouseKeys::pointing`].
    pub const fn bit(self) -> u8 {
        1 << self as u8
    }
}

/// Which way a mouse key moves the cursor or turns the wheel.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Direction {
    Up,
    Down,
    Left,
    Right,
}

impl Direction {
    /// Its bit in [`MouseKeys::moving`] and [`MouseKeys::wheel`].
    pub const fn bit(self) -> u8 {
        1 << self as u8
    }
}

/// The mouse keys held right now.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MouseKeys {
    /// One bit per [`Direction`] held by a [`Basic::MouseMove`] key.
    pub moving: u8,
    /// One bit per [`Direction`] held by a [`Basic::MouseWheel`] key.
    pub wheel: u8,
    /// One bit per [`PointingKey`] held.
    pub pointing: u8,
}

/// What a [`Basic::Wireless`] key does when pressed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Wireless {
    /// Connect to the host paired in this profile, counted from 0, or pair
    /// a new one there if it is empty. The host connected until now is let go.
    Profile(u8),
    NextProfile,
    PreviousProfile,
    /// Forget the host paired in the current profile, so that another can
    /// pair there.
    ForgetProfile,
    /// Send keys over USB whenever a computer is connected there (the
    /// default).
    PreferUsb,
    /// Send keys over Bluetooth while a host is connected, even with a
    /// computer on USB, for instance one that only charges the keyboard.
    PreferBluetooth,
    /// Switch between the two above.
    ToggleOutput,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum Action {
    /// Fall through to the next lower active layer.
    #[default]
    Transparent,
    Basic(Basic),
    /// `tap` when tapped, `hold` when held. `profile` selects a [`HoldTapProfile`].
    HoldTap {
        hold: Basic,
        tap: Basic,
        profile: u8,
    },
    /// Does what the [`TapDance`] with this index says for the number of
    /// times it is tapped in a row, or held.
    TapDance(u8),
}

impl Action {
    pub const NONE: Action = Action::Basic(Basic::None);

    pub const fn key(key: u8) -> Action {
        Action::Basic(Basic::Key(key))
    }
}

/// How an undecided hold-tap reacts to other keys.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum HoldTapFlavor {
    /// Hold only once the tapping term has passed.
    TapPreferred,
    /// Hold if another key is pressed and released while this one is down.
    #[default]
    Balanced,
    /// Hold as soon as another key is pressed.
    HoldPreferred,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HoldTapProfile {
    pub flavor: HoldTapFlavor,
    pub tapping_term_ms: u16,
    /// If another key was pressed less than this long ago, always tap.
    /// Avoids accidental holds while typing quickly. 0 disables it.
    pub require_prior_idle_ms: u16,
}

impl Default for HoldTapProfile {
    fn default() -> Self {
        Self { flavor: HoldTapFlavor::Balanced, tapping_term_ms: 200, require_prior_idle_ms: 0 }
    }
}

/// How many taps in a row a [`TapDance`] tells apart.
pub const MAX_DANCE_TAPS: usize = 4;

/// One key that does different things when tapped once, twice or more, and
/// when held. The taps count while each follows the one before within
/// `tapping_term_ms`; then the key does what that many taps do. Any other
/// key ends the count at once.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TapDance {
    /// What one, two, three and four taps do.
    pub taps: [Basic; MAX_DANCE_TAPS],
    /// What holding the key down does: on its first press, after one tap,
    /// after two and after three. [`Basic::None`] holds what that many taps
    /// do instead.
    pub holds: [Basic; MAX_DANCE_TAPS],
    /// How long the key waits for the next tap, and how long it must be held
    /// down to count as held.
    pub tapping_term_ms: u16,
}

impl TapDance {
    pub const EMPTY: TapDance =
        TapDance { taps: [Basic::None; MAX_DANCE_TAPS], holds: [Basic::None; MAX_DANCE_TAPS], tapping_term_ms: 200 };
}

impl Default for TapDance {
    fn default() -> Self {
        Self::EMPTY
    }
}

pub const MAX_COMBO_KEYS: usize = 8;

/// Keys that trigger an action when pressed together within `timeout_ms`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Combo {
    pub keys: Vec<u16, MAX_COMBO_KEYS>,
    pub action: Action,
    pub timeout_ms: u16,
}

/// What can be set for a combo besides its keys and action. Kept apart from
/// [`Combo`], whose stored form older firmware and saved setups share.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ComboOptions {
    /// The layers the combo works on, one bit each: it does when the highest
    /// active layer is among them. 0 means every layer.
    pub layers: u32,
    /// The keys are pressed one after the other in the order given, each
    /// within `timeout_ms` of the one before, and may be let go in between.
    /// Otherwise they are pressed together, in any order, within
    /// `timeout_ms` of the first.
    pub sequence: bool,
}

/// One step of a macro. Steps run a couple of milliseconds apart.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum MacroStep {
    /// Press and release a key (HID usage, modifiers included).
    Tap(u8),
    Press(u8),
    Release(u8),
    DelayMs(u16),
}
