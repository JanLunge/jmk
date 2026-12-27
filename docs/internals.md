# How JMK is put together

Notes for working on the firmware or porting it. For what the project is and
how to run it, see the [README](../README.md).

## What lives where

| Path | What it is |
| --- | --- |
| `crates/jmk-core` | Keymap engine. No hardware knowledge. |
| `crates/jmk-proto` | Configuration data model and the wire protocol. |
| `crates/jmk-device` | Scanning, debouncing, wiring detection, split link, flash storage and request handling, written against small pin, flash and link traits. |
| `crates/jmk-sim` | Simulated wiring, flash and cable; virtual keyboards. |
| `crates/jmk-wasm` | The above compiled for the configurator. |
| `crates/jmk-embassy` | What the ports share: USB interfaces, queues, main loop, split cable. |
| `firmware/rp2040` | The RP2040 port (Embassy). Its `src` is also the RP2350 port's. |
| `firmware/rp2350` | The RP2350 port: the target, the memory layout and the features that pick the chip. No code of its own. Not yet run on a board. |
| `firmware/nrf52840` | The nRF52840 port with Bluetooth. Experimental. |
| `app/` | POG, the configurator. See its README. |
| `tools/cli` | `jmk`, a command-line client for the protocol (Linux). |
| `tools/uf2` | Turns a firmware ELF file into a UF2 image. |

A port for a new chip implements `jmk_device::Pins`, supplies a flash driver
and connects the transports. Everything else is shared.

## Pin safety

The firmware starts with no pins in use and touches none until told to. It
only ever drives a pin low, and only pins named in the hardware
configuration or offered to the wiring detection. Pins marked as protected
(display, LEDs, power) are refused for both. Detection uses the internal
weak pull resistors, so two probed pins cannot drive against each other.
The light chain's data pin is the one exception: the firmware drives it
high and low, and only the pin the user names for it; that pin is refused
for keys and for detection.
Finding the cable between two halves works the same way: one half holds a
pin low while the other half's detection watches, and the app first rules out
pins tied to supply voltage.

A cable usually has a data wire for each direction, on pins a UART can use.
One with a single data wire works too, on the RP2040 and RP2350 and on any pin: the
halves take turns on it (`LinkConfig::Wire`, `wire` in
`firmware/rp2040/src/link.rs`). Nobody drives that wire high, so two halves
talking at once garble a message but cannot harm the pins; each waits for
the wire to be quiet for a random while before it talks.

The cable also carries requests from the computer to a half that has no USB
cable of its own (`Request::Peer`, `crates/jmk-device/src/peer.rs`). The half
on USB passes on the request in the bytes it would take over USB; the other
half handles it as its own and sends back the bytes it would have sent over
USB, which reach the computer as `Event::Peer`. In the app a
`CableTransport` turns these back into reports, so the far half opens as a
keyboard like any other (`openFarHalf` in `app/src/lib/app.ts`). Messages
travel in 24-byte parts paced 8 ms apart. The asking half asks again when the
answer stops coming, and the answering half keeps its last answer to send
again instead of running a request twice. Over the cable a half refuses
wiring detection, holding a pin low and restarting into its bootloader:
the first two would stop it talking, and the bootloader only listens on USB.
Updating firmware over the cable is planned in
[firmware-over-the-cable.md](firmware-over-the-cable.md).

## Wiring the firmware can read

All of this is set at run time; nothing is compiled in.

- One pin per key, to ground or to supply voltage.
- A row/column matrix, with diodes in either direction or without diodes.
- A duplex matrix: two keys per crossing with their diodes pointing opposite
  ways, read once in each direction. Like any duplex matrix it can show a key
  that is not held when four or more are down.
- Any mix of the above on one board, up to eight groups, as long as no pin is
  in two of them. The groups take their key positions one after the other.
  Keys that join two pins and share none with the rest (the push switch of a
  knob on two pins of its own, say) are a matrix of their own, of one row and
  one column if need be.
- Keys with and without a diode in one matrix. Read one way, a key without a
  diode is a key like the others, though ghosting can pass through it. In a
  duplex matrix it closes both positions of its crossing; the second is
  listed in `Doubles` and never reported, so it is one key.
- Rotary knobs, two positions each, after the switches.

A press counts at once and the key is then ignored for the debounce time. A
release counts once the key has read open for the whole debounce time
(5 ms unless changed).

## Key shapes

The firmware stores a picture of the keyboard for the app to draw: one
`KeyGeometry` per key position (`x`, `y`, `w`, `h` in hundredths of a key,
`r` in tenths of a degree around the key's centre). It never reads it; the
two halves of a split hold the same one, and it counts in the digest they
compare.

A key made of two rectangles, like an ISO Enter, a big-ass Enter or a
stepped Caps Lock, has a `KeyPart` besides: the second rectangle, placed from
the key's top-left corner like `x2`, `y2`, `w2`, `h2` on
keyboard-layout-editor, and turned with the key around the first rectangle's
centre. The parts are a list of their own (`Request::SetKeyParts`, at most
16, by ascending key) rather than a field of `KeyGeometry`, so that saves and
messages of older firmware read as before and plain keys cost nothing. They
are in the halves' digest only
when there are any, so a keymap without them has the digest it had on older
firmware. `SetLayout` drops the parts of the keys it replaces: an app that
knows nothing of them cannot leave a stray rectangle behind, and the app
sends the parts after the layout.

In the app a key carries its second rectangle as `KeyGeometry.second`, in
keyboard files too; `client.ts` splits it off for the keyboard and joins it
on again. `outline()` in `lib/layout.ts` draws the edge around both
rectangles as one path (an inset outline with rounded corners, for the cap
and its top face), `labelBox()` puts the legend in the larger rectangle, and
`contains()` and `touches()` hit and select the whole shape.

## Build and test

```sh
./scripts/check.sh    # all tests, firmware build, app tests
```

There is no hosted CI; this script is the gate. It needs the Rust targets
`wasm32-unknown-unknown`, `thumbv6m-none-eabi`, `thumbv8m.main-none-eabihf`
and `thumbv7em-none-eabihf`,
Node.js, and libclang for the nRF52840 build. It leaves the firmware images
in `target/` (`jmk-rp2040.uf2`, `jmk-rp2350.uf2`, `jmk-nrf52840.uf2`). Hold BOOTSEL while
plugging the board in and copy the file to the drive that appears. A board
already running JMK is updated
with `cargo run -p jmk-cli -- flash target/jmk-rp2040.uf2` or from the app.
The image assumes 2 MB of flash and keeps the saved configuration in the
last 32 KiB.

## RP2040 and RP2350

Both are built from `firmware/rp2040/src`. `firmware/rp2350` is a package
without code: its `Cargo.toml` names that `src` as its program and turns on
the feature `rp235x`, which marks the few places where the chips differ:

- the chip the firmware reports, and where its serial number comes from
  (the flash chip on the RP2040, the chip itself on the RP2350);
- the pins a UART can use for the split cable: the RP2350 has more
  (`ports` in `link.rs`, and the same lists in `app/src/lib/cable.ts`);
- the name of the GPIO function in the pin registers.

What a build needs besides is in its own folder: the target
(`.cargo/config.toml`) and the memory layout (`memory.x`). An RP2350 has no
second-stage boot loader in its image; a small block after the vector table
tells the boot ROM what the image is, and `embassy-rp` supplies it.

The RP2350 image also uses 2 MB of flash only, with the saved configuration
in the last 32 KiB of those. That fits every RP2350: the RP2354 has 2 MB
built in, and on a board with a larger flash chip (the Pico 2 has 4 MB) the
rest stays unused. Its UF2 file carries the family `rp2350-arm-s`; the boot
ROM refuses the RP2040's.

The default feature `rp235xa` is for the package with 30 GPIOs (RP2350A,
RP2354A), and the image the app carries is that one. `--no-default-features
--features rp235xb` builds for the one with 48 (RP2350B, RP2354B). There a
cable with a single data wire is limited to GPIO 0 to 31, and the app does
not know that yet, nor does it carry that image.

## Attachments

Trackballs, trackpads and the display are attachments: chips on a bus,
which can be added, changed and removed while the keyboard runs.

```
configuration
     │  clear_removed, ensure_configured
     ▼
 AttachmentManager                               attachment_manager.rs
     │
     ├──► Category ────► PointerAttachment ──► driver ──► bus ──► chip
     │                   pointers.rs           iqs5xx.rs
     │                                         cirque.rs
     │                                         pmw33xx.rs
     │
     └──► Category ────► Oled ──────────────────────────► bus ──► chip
          attachment.rs  display.rs                       buses.rs
```

A `Category` keeps the devices that run the same as the ones that are
configured, and starts and stops only those that differ. What it runs is an
`Attachment`. Devices on the same two pins share an I2C bus. Each has a
channel, through which it and the main loop (`run.rs`) exchange data. The files
are in `crates/jmk-embassy/src`, what is special to a chip in its directories
`pointers` and `display`.

## Trackballs and trackpads

A board (each half of a split) keeps a list of up to four pointers,
`Request::SetPointers`: trackballs and trackpads, each with its own
settings (direction, pointing or scrolling, sensitivity). Each is a chip on a
bus (`PointerWiring`):

- a trackball's sensor on SPI
- a Cirque on I2C or on SPI as its module is set (one driver,
  `jmk-embassy/src/pointers/cirque.rs`, over either bus behind its `Registers`)
- an Azoteq on I2C (`jmk-embassy/src/pointers/iqs5xx.rs`)

Each may have a ready pin, which counts as used but which the drivers do
not read yet.

From the chip to the pointer:

```
fingers ──► GestureChannel ──► MovementChannel ──► Device ──► pointer or wheel
            taps, scrolling,         ▲
            glide                    │
trackball ───────────────────────────┘
```

What fingers mean is worked out on the keyboard, not by the chips' own
gestures. A driver only says what its chip saw: a trackball how far it turned
(`MovementChannel`), a trackpad which fingers are where (`GestureChannel`).
Both channels are in `jmk-embassy/src/pointers.rs`. A `GestureChannel` has the
`Gestures` of its trackpad (`jmk-device/src/gesture.rs`), which make pointing,
two-finger scrolling and clicks of the fingers (one-finger taps are in
`tap.rs`; a Cirque sees one finger only). `glide.rs` adds inertia, for both
pointing and scrolling. The movement and buttons go into the
`MovementChannel`. The trackpad's attachment runs this by itself: the main loop
and `Device` know nothing about fingers.
None of them knows which chip it is.
A glide loses the same share of its speed every step, so it fades out. On a
wheel that takes whole notches it stops once a notch would take over 100 ms, as
the last ones would come as single jumps. The half of a split that does not
type cannot tell which wheel the computer has, so its scroll glides stop there
too.
Tuning beyond the fields (glide, taps) is a list of `PointerSetting`s, only
those changed from their defaults: a new setting is a new variant at the end
of that enum, so it needs no new format.
Firmware before protocol 27 kept one trackball (`Request::SetPointing`); a
save from it becomes the first entry of the list, and the old requests still
read and set the first trackball, so that an app from before the list opens
the keyboard. Protocol 27 to 30 kept chip and bus in one enum; protocol 31
changed `SetPointers` in place, so an app for 27 to 30 must not set pointers
on newer firmware. Its saves carry over (`storage/jmk2.rs`). The app finds
trackpads with `Request::FindSensors` (the setup does that by itself) and
shows a card per kind in the Hardware tab; what every kind can be set to is
one component, `PointerSettings.vue`.

A trackball is a PixArt PMW3360 or PMW3389 on four pins of its own. Its SPI
is clocked by hand (`crates/jmk-embassy/src/spi.rs`), as the SPI blocks only
reach fixed pins; the port only supplies the four pins
(`firmware/rp2040/src/spi.rs`). The clock's mode is chosen when the device
is opened (mode 3 for the PMW), so other SPI chips can use the same code.
The driver itself (`crates/jmk-embassy/src/pointers/pmw33xx.rs`) is shared by every
Embassy port. It wakes the sensor, tells the models apart by their product
ID, sets the sensitivity and reads a motion burst once a millisecond. A burst
that moves further than a hand could in the time since the last one is a
misread and dropped: one bad byte otherwise becomes a leap, often the wrong
way. No firmware is uploaded into the sensor ("SROM"); QMK does without it too.

The movement goes to the cursor stage (`crates/jmk-device/src/cursor.rs`),
which also runs the mouse keys. On the half that types it moves the pointer or
turns the wheel, as that ball's own half is set up; the other half sends its
ball's movement over the cable (link message `TYPE_MOTION`), every
millisecond on a cable with two wires and added up over 8 ms on a cable of
one. The roles swap with a key; another key makes every ball scroll while
held, one slows the pointer to a quarter, two step its speed between a
quarter and four times, and one switches scrolling between keeping to one
axis (the one the ball first moves along, until it rests for 300 ms) and
free. The swap, the axis and the speed are not saved.

Scrolling is in whole notches, one per `scroll_counts` of sensor movement.
The USB mouse also offers a Resolution Multiplier per wheel
(`MOUSE_FINE_WHEEL_DESCRIPTOR` in `crates/jmk-embassy/src/usb.rs`): Windows and
Linux set it, and then get 1/120 of a notch per step for smooth scrolling.
macOS does not, and keeps getting notches. Bluetooth keeps the plain mouse.

A cable with two wires now runs on any RP pin pair: on a UART where one
reaches those pins, and on PIO1 otherwise, both at 1 Mbaud, so either end
may use either. The PIO's input holds 8 bytes, 80 µs at that speed, which a
busy pass of the main loop outlasts: DMA channel 1 moves every byte into a
ring the moment it arrives. The Svalboard sends on GP0 from the left half
and on GP1 from the right, as its own firmware does.

## Displays

A board (each half of a split) can have one OLED display: an SSD1306 or
SH1106, 128 pixels wide and 32 or 64 high, on I2C at 0x3C or 0x3D
(`Request::SetDisplay`, protocol 32). Content is not code: the app turns
widgets on and off and names the layers, and the firmware draws them
(`crates/jmk-device/src/display.rs`): the active layer in large letters, Caps
Lock and the half of a split on the next line, the held modifiers below.
The app's preview is drawn by the same code compiled to WebAssembly; for a
virtual keyboard it is that keyboard's display as it is now.

`Device::screen` says what to show, and the main loop hands it to the
display's `DisplayChannel`. The driver (`crates/jmk-embassy/src/display.rs`) is
an attachment, so a display and a trackpad on the same two pins share one
bus; the pin checks allow that as they do for two trackpads.
It draws only after a change, at most 20 times a second, and sends only the
rows of eight pixels that changed, so the key scan never waits for it. It
turns the display off while the computer sleeps and once no key was touched
for the board's sleep time (`PowerConfig::sleep_after_min`) or the display's
own (`DisplayLook::off_after_s`), and dims it to a quarter of its brightness
after `DisplayLook::dim_after_s`. The brightness is the controller's
contrast (command 0x81), sent whenever `Screen::brightness` changes; the
layer's name is drawn at `DisplayLook::text_size`, or smaller when it does
not fit (`Request::SetDisplayLook`, protocol 33). Mounted upright
(`DisplayLook::portrait`) the widgets are laid out on a canvas as wide as
the display is high and turned a quarter round onto the panel; the chip's
own half turn (`DisplayConfig::flip`) makes the other two orientations. A
picture of one bit per pixel (`Request::SetDisplayPicture`, sent in parts
of 256 bytes, at most 128 by 64) shows in place of the widgets always or
after `DisplayLook::picture_after_s` without a key. The driver waits half a
second after power-up, and switches the display on together with its
settings: one powered through the cable between the halves can restart and
lose what it got before. Every five seconds the driver reads the display's
status, and switches it on again in the same way unless that says it is on.
Only the RP2040
and RP2350 ports run it; the nRF52840 accepts the setting and shows nothing,
and the app offers the card only for the RP chips.

The setting is saved after everything else, and only when there is a
display: a save without one ends where firmware 0.14.4 expects it, so going
back to that firmware keeps the settings. The look follows it, only when it
differs from the usual one, so a save at the usual look still loads on
firmware 0.14.5; the picture follows the look, only when there is one. The
app gives both halves' displays the same layer names, and shows every
virtual board's display on the bench. Held modifiers show on the half
that types; the other half's display shows none.

## Protocol stability

`Request::GetInfo` and `Request::Reboot` keep their wire positions for ever,
so any configurator can identify and update any firmware. Nothing else that
was released moves either: new requests, answers and events go at the end,
and a struct that is sent or saved stays as it is.
`crates/jmk-sim/tests/wire.rs` checks that against the list in `wire.txt`
beside it.

Work on two branches at once can add to the same end and take the same
protocol version. The branch merged second moves its additions behind the
first one's and takes the next version. To avoid that, a branch can claim its
place first: a small change to `main` with the new requests (answered with
`Unsupported`), the version and the app's constant for it.

## Firmware updates

The app carries one firmware file per chip (`npm run firmware` copies them
from `target/`) and knows their version from `FIRMWARE_VERSION` in
`jmk-proto`, which the firmware reports in `GetInfo`. A keyboard that reports
an older one is offered the update: the app saves, asks the board to restart
into its UF2 bootloader, copies the file onto the drive that appears and
waits for the keyboard to come back, one half of a split after the other.

Count `FIRMWARE_VERSION` up with every firmware change a keyboard should
get. Without that the app has no way to tell and offers nothing.

An update keeps the settings: every firmware reads what every earlier one
saved. New settings are written after the ones already there, and a save
that ends before them gets the defaults (`crates/jmk-device/src/storage.rs`).
A save starts with the name of its format: "JMK1" up to protocol 27 (read by
`storage/jmk1.rs`, frozen), "JMK2" up to protocol 30, "JMK3" since, which
this firmware writes. JMK2 is JMK3 with the pointers in the shape before
protocol 31. Going back to firmware that only knows an older format finds no
save it can read and starts from defaults; the newer save stays in flash
until that firmware saves.
`crates/jmk-sim/tests/upgrade.rs` loads a save made by each earlier version's
own code, kept in `crates/jmk-sim/tests/saves/`. A change to what is saved
adds its version's file there before it is released; the test's header says
how.

## Linux

Linux gives a keyboard's settings channel (a hidraw device) to root alone, so
the app needs the udev rule in `app/linux/`. The desktop app installs it
through `pkexec` when it sees a keyboard it may not open.

- The rule opens only the third USB interface, the settings channel. A
  program that could read the first one would see every key pressed.
- It matches the maker's name `JMK`, not USB numbers, so it survives a change
  of those (see [usb-id.md](usb-id.md)).
- It relies on systemd-logind (`uaccess`). Without it, `GROUP="plugdev",
  MODE="0660"` in place of the tag does the same for that group.
- A browser installed as a snap or flatpak may be kept from USB keyboards by
  its own sandbox whatever the rule says.
- A firmware update copies a file onto the drive the board shows up as, which
  the desktop has to mount by itself, as GNOME and KDE do.

## Smooth trackball scrolling on macOS

A ball that scrolls turns the USB wheel: one step per `scroll_counts` of
movement (`crates/jmk-device/src/cursor.rs`). macOS ignores the finer steps
a wheel can announce and makes every step a jump of several lines, so a
slowly rolled ball scrolls in jerks. The Mac app can scroll for the ball
instead, by the pixel, the way a trackpad does.

- The app sends `Request::HostScroll(true)` (protocol 19) to each board on
  USB that belongs to a keyboard with a trackball, every 500 ms. While it
  lasts, ball movement that would turn the wheel (the scroll branch of
  `move_cursor` in `device.rs`, the other half's ball over the cable
  included) is summed and sent as `Event::Scroll { x, y }` every 4 ms, in
  sensor counts with right and down positive. Wheel keys stay on USB.
- The keyboard turns the wheel again by itself when no request came for
  `HOST_SCROLL_MS` (1.5 s), when USB goes, or on `HostScroll(false)`, which
  the app sends when the setting is turned off or the window closes. So
  quitting POG, a crash or unplugging never leaves the ball dead for long.
- Only the typing half scrolls. The other half refuses the request when it
  comes over the cable (`Request::Peer`), since its events would not reach
  the computer.
- `app/src/lib/smoothscroll.ts` turns counts into pixels (speed in pixels
  per count, fractions kept for the next step) and frames them as a gesture:
  began, changed, and ended after an 80 ms pause. The direction follows
  macOS's natural scrolling setting like the wheel does, and can be reversed.
- `app/electron/scroll.cjs` posts them with Core Graphics:
  `CGEventCreateScrollWheelEvent2` in pixel units, marked continuous, with
  the scroll phase set, so apps rubber-band and scroll as for a trackpad.
  It reaches Core Graphics through koffi, a foreign function interface that
  comes ready-built for each platform: building the app needs no compiler or
  helper program, and the events come from POG itself.
- Posting events for other apps needs the Accessibility permission. The
  setting asks macOS for it (`CGRequestPostEventAccess`) and links to the
  list in System Settings; until it is given, the keyboard is not asked and
  the ball keeps the wheel. Started with `npm start` from a terminal, macOS
  asks on behalf of the terminal app, not POG.
