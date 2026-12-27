//! From what the pointing devices see to movement of the pointer or the wheel,
//! here or on the other half.
//!
//! A trackball says how far it turned. What the fingers on a trackpad mean,
//! and its glide, is worked out before ([`crate::gesture`]), so both bring
//! movement and buttons.

use jmk_proto::Pointer;

use crate::gesture::Movement;
use crate::link::Motion;

/// What decides whether movement scrolls, besides a device's own settings.
#[derive(Clone, Copy, Debug, Default)]
pub struct Roles {
    /// See [`jmk_core::PointingKey::SwapRoles`].
    pub swapped: bool,
    /// A key held makes all of them scroll.
    pub scroll_held: bool,
    /// Scrolling is not bound to whole notches.
    pub smooth: bool,
}

/// What `movement` of a pointing device means with the settings of its
/// `pointer`. `None` if it did not move.
pub(crate) fn motion_of(pointer: &Pointer, movement: Movement) -> Option<Motion> {
    // The axes as the user sees them.
    let (x, y) = if pointer.swap_xy { (movement.y, movement.x) } else { (movement.x, movement.y) };
    let x = if pointer.invert_x { -x } else { x };
    let y = if pointer.invert_y { -y } else { y };
    if (x, y) == (0, 0) {
        return None;
    }
    let clamp = |value: i32| value.clamp(i16::MIN as i32, i16::MAX as i32) as i16;
    Some(Motion {
        x: clamp(x),
        y: clamp(y),
        scroll: pointer.scroll,
        fingers: movement.scroll,
        counts: pointer.scroll_counts,
    })
}
