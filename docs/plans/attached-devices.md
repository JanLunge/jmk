# Attached devices

## Problem

- Boot and configuration changes set up devices with different code
- One change restarts every sensor and the display
- The main loop has to know which settings need a restart
- New devices need changes in several places

## Goal

- One path for boot and for changes
- A device knows how to create, recognize and configure itself
- A new device: its own file, and a few lines in its category's enum

## Interface

```rust
trait Attachment {
    type Settings; // of one device, e.g. `Pointer`
    type Channel;  // how it and the main loop exchange data
    fn create(settings: &Self::Settings, buses: &Buses) -> Created<Self>;
    fn matches(&self, settings: &Self::Settings) -> bool;
    fn configure(&self, settings: &Self::Settings);
    async fn run(&self, channel: &Self::Channel) -> BusStuck;
}

enum Created<D> {
    Device(D),
    NotMine,       // log it: no driver for this chip on this bus
    Failed(NoBus), // log it
}
```

- `matches`: same chip and wiring, for now
- `configure`: without a restart, where the chip allows it
- `Channel`: what the hardware saw, not what it means; each kind of device
  chooses its own type
- `Channel`: comes and goes with its device; the main loop asks the category for
  it, with `channel_for`
- Stopping: drop the device

## Update

At boot, nothing is running yet. Otherwise the same:

1. `clear_removed`: stop devices that match no settings, in every category
2. `buses.close_unused()`: close I2C buses without devices
3. `ensure_configured`, in every category:
   - a device matches: `configure` it
   - none does: `create` one
   - `NotMine`: log it
4. `claim_pins()`: keys can use the freed pins

## Categories

- Pointers: trackpads, trackballs
- Display

A new pointing device needs three lines in `pointers.rs`: in `Driver`, `create`
and `run`.

## Delineation of responsibility

- Finding devices: only changes the configuration
- Saving: only when the app asks
- Keymap: read when used

## Gesture management is collapsed

All touchpad processing in one place, as it all needs the same short history:
when a finger landed, how far and how fast it moved, whether it lifted.

```
     GestureChannel                MovementChannel
fingers ──► gestures ──► glide ──► movement ──► pointer or wheel
                                      ▲
trackball ────────────────────────────┘
```

- Driver: reads the chip, says where the fingers are
- `GestureChannel`: keeps the history; taps, scrolling, glide and their settings
- `MovementChannel`: gets movement and buttons, from a trackball or from
  `GestureChannel`; knows nothing about fingers

Steps:

1. (DONE) Move the glide and finger state from `Sensor` into `Gestures`
2. (DONE) Move `Gestures` into `GestureChannel`, which feeds `MovementChannel`
3. Potential normalization of structs and methods: see the options below

How it works since step 2:

- A trackpad's `PointerAttachment` has the `GestureChannel`, and runs it beside
  its driver, without the main loop; a trackball has none
- `PointerAttachment::configure` gives `GestureChannel` its settings; only
  changed tap or glide settings start afresh
- `Device::roles` says each millisecond whether the roles are swapped, a scroll
  key is held and scrolling is smooth
- A glide stops when that changes whether its pointer scrolls. A scroll glide
  stops before its last notches come as single jumps, unless scrolling is smooth
- `MovementChannel::hand_over` gives `Device` movement and buttons, the same for
  a trackball and a trackpad

Options for step 3, none chosen yet:

- A `gesture/` directory: `tap.rs` and `glide.rs` move into it and become
  private, so that everything goes through `Gestures`. Organizes the code, but
  leaves the duplicated history
- One history of a touch: since when, how far, movement held back, too far or
  too long for a tap. Now `Tap` has it for one finger and `Several` for more.
  Can change how taps feel
- `Gestures` tells the glide directly when a finger moves or lifts, instead of
  `glide_on` and `Finger` working it out at the next step
- Handle fingers as they arrive, without the queue; needs a clock in the
  driver's call

## Steps

All done. A commit each, with tests:

1. Interface and update, with pretend devices
   - added, removed, rewired, reordered
   - two devices swap pins
   - two devices share a bus, one is removed
2. Trackpads and trackballs
3. Display
4. Boot and changes both use it; remove `drivers_need_restart()` and
   `display_moved()` (gone since step 3)
   - `run()` keeps going during an update
   - stuck buses and changes: one place, one after the other
5. Loading from flash updates `Pointing` too, which has one struct per sensor

## To prove

Shown with pretend devices, not yet on hardware:

- One device stops while others on its bus keep running
- `configure` works while `run` is running
- It fits without a heap

## Future extracts

- Keyboard matrix
- LED strings
- Cable between the halves
