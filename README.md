<p align="center"><img src="assets/icon.svg" width="96" height="96" alt=""></p>
<h1 align="center">JMK + POG v2</h1>
<h4 align="center">
Keyboard firmware you configure after flashing, and the app that does it
</h4>
<p align="center">
<a href="https://pogv2.janlunge.de">Website</a> ·
<a href="https://github.com/JanLunge/jmk/releases/latest">Download</a>
</p>

> **Built with a lot of AI help.** I design this, decide what goes in and test
> it on my own keyboards, but most of the code was written with AI coding
> tools and not typed by hand.

![The keymap of a split keyboard in POG](assets/editor.png)

**JMK** is the keyboard firmware written in Rust. You flash one prebuilt file, and pins,
wiring, keymap and everything else are set from the app afterwards and kept
on the keyboard. No config files, no compiling. you can export this state but the goal is that it is so simple to setup from scratch that you arent worrying about them.

**POG v2** is that app (`app/`). It is the follow-up to
[POG](https://github.com/JanLunge/pog), which did the same job for KMK.

The idea: flash a hand-wired board, press every key once so the app can work
out how it is wired, and start typing. built for keyboard builders and designers so they can iterate without thinking about the firmware or KLE

# Status

Early alpha. The protocol and the saved
format can still change. I use it on macOS and Ubuntu. I dont test on windows myself unless absolutely needed. though we have community menbers usign it succesfully on windows

What has actually run on hardware:

| | |
| --- | --- |
| RP2040 (Pi Pico and friends) | Runs on my own boards. This is the one to use. |
| RP2350 (Pi Pico 2 and friends) | Compiles, from the same code as the RP2040. Has not run on a board yet. |
| nRF52840 (nice!nano and friends) | Compiles. will wireup my first bluetooth board soon with it (wireless is not supported yet). |
| Split keyboards over a cable | Works both with 2 pin and 1pin serial connections; two wires run on any RP2040 pins at 1 Mbaud |
| Trackballs (PMW3360/PMW3389) | Both halves of a Svalboard, one pointing, one scrolling |
| widirng types | Direct pin, matrix, duplex matrix and rotary encoders work |
| RGB lights (WS2812) | RP2040 only (RP2350: built in, not tried). |

# What it does

- finds the wiring from key presses: one pin per key, a matrix with or
  without diodes, a duplex matrix, or a mix of them on one board
- rotary knobs, split keyboards over a serial cable, RGB underglow and
  per-key lights, which can look different on each layer or light only the
  keys a layer changes, with keys for effect, colour and brightness
- layers (also one further with each click of a knob), hold-tap, tap dance (one thing on one tap, another on two or more, and when held), combos (keys together or one after the other, per layer), one-shot modifiers, macros you can record
- keymap editor: click or drag keys, or just type on your normal keyboard to
  fill in key after key
- puts QWERTY, Colemak, Colemak-DH or Dvorak on the letter keys in one go
- layout editor for where the keys sit, with keyboard-layout-editor import;
  a key can be made of two rectangles, like an ISO Enter or a stepped Caps Lock
- every change is saved to the keyboard by itself, with undo and redo
- one file holds the whole keyboard (wiring, layout, keymap, lights) to back
  it up or set up the next one
- brings an RP2040 keyboard over from QMK or Vial (keyboard.json or info.json
  with keymap.c, keymap.json or a layout saved by Vial (.vil, with its tap
  dances and combos), and config.h for a split's cable) or from the first
  POG and KMK (its pog.json), with its macros and each half's lights,
  saying which keys had no equivalent
- firmware update from the app in one click, no reset button, both halves of a split
- the half of a split without a USB cable is set up through the other half
  and the cable between them
- trackballs (PixArt PMW3360 and PMW3389) on either half of a split: each one
  points or scrolls, with keys to swap them, scroll while held, keep scrolling
  to one axis or let it go free, and slow down or speed up the pointer;
  high-resolution scrolling where the computer supports it (Windows, Linux),
  and pixel-smooth scrolling on macOS through the desktop app
- small OLED displays (SSD1306 and SH1106, 128 by 32 or 64) on RP2040
  boards: the keyboard finds one by itself and shows the layer (by a name
  you give it, at the size you choose), held modifiers, Caps Lock and which
  half of a split it is, at the brightness you set, dimming and going dark
  after the times you set; mounted wide or upright, either way up, and with a
  picture of your own in place of the status, always or when idle
- virtual keyboards that run the real firmware logic, so you can try all of
  it without hardware

# Try it

You need [Rust](https://rustup.rs) and Node.js.

```sh
rustup target add wasm32-unknown-unknown
cd app
npm install
npm run start
```

Pick a virtual keyboard on the first screen, or plug in a board.

For a real Pi Pico build the firmware first, then hold BOOTSEL while
plugging it in. The app offers to install it.

```sh
rustup target add thumbv6m-none-eabi
(cd firmware/rp2040 && cargo build --release)
cargo run -p jmk-uf2 -- rp2040 \
    firmware/rp2040/target/thumbv6m-none-eabi/release/jmk-rp2040 target/jmk-rp2040.uf2
(cd app && npm run firmware)
```

For a Pi Pico 2 it is the same with `rp2350` and its target:

```sh
rustup target add thumbv8m.main-none-eabihf
(cd firmware/rp2350 && cargo build --release)
cargo run -p jmk-uf2 -- rp2350 \
    firmware/rp2350/target/thumbv8m.main-none-eabihf/release/jmk-rp2350 target/jmk-rp2350.uf2
(cd app && npm run firmware)
```

# Linux

POG finds the keyboard only once Linux lets it. The desktop app offers to
arrange that when you plug a keyboard in. By hand: save
[this file](https://raw.githubusercontent.com/JanLunge/jmk/main/app/linux/70-jmk-keyboard.rules)
into `/etc/udev/rules.d/` and plug the keyboard in again.

`./scripts/check.sh` runs every test and builds all firmwares. There is no
hosted CI yet, that script is it.

How the crates fit together, the pin safety rules and the protocol notes are
in [docs/internals.md](docs/internals.md).

# Tasks

## bugs and rough edges
- [ ] the keymap picture cannot be zoomed, big boards get small
- [ ] a duplex matrix can show a key that is not held with four or more keys down (true for the wiring itself, but untested on a real one)
- [ ] setting up a split with only one half plugged in restores only that half from a keyboard file
- [ ] the macro recorder cannot see shortcuts the system takes for itself
- [ ] the setups key presses need a bit of time because we check all variants so type slowly (i want to speed this up)

## next
- [ ] releases with installers for macOS, Windows and Linux
- [ ] CI that runs the check script
- [ ] run the nRF52840 port on a real board
- [ ] run the RP2350 port on a real board
- [ ] test duplex and mixed wiring on real boards

## wishlist
- [ ] split halves over Bluetooth
- [ ] more than one Bluetooth host, and a pairing mode
- [ ] key labels for German and other host layouts
- [ ] a wiring preview while soldering
- [ ] a registry for sharing keyboards and keymaps (was started, taken out until it works)

# License

[Apache License 2.0](LICENSE).

The wiring of the keyboards the setup recognises (app/src/lib/keyboards.json)
is taken from [QMK](https://github.com/qmk/qmk_firmware) and
[ZMK](https://github.com/zmkfirmware/zmk), and the pads of Pro Micro
controllers from QMK's converters.

