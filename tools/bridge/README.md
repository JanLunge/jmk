# JMK typing bridge

A small nRF52840 board in the USB port of a computer types what a laptop or
a phone sends it over Bluetooth. Use it to type on a computer that has lost
its network, for example to repair a broken network setup on a small
Windows PC, without typing every command by hand. An agent can do the
typing too: it looks at the screen through a camera, types, and looks
again.

```
laptop or phone ──Bluetooth──► bridge (XIAO nRF52840) ──USB keyboard──► target PC
      ▲                                                                   │
      └──────────────── camera pointed at the target's screen ◄──────────┘
```

- Firmware: `firmware/nrf52840`, feature `bridge` (`src/bridge.rs` has the
  protocol and the safety rules). It is the normal JMK firmware with the
  keyboard parts switched off. The configurator channel stays, so
  `jmk flash` can still replace it over USB.
- Laptop tool: `jmk-bridge` (this folder). It turns text into key presses
  for the target's keyboard layout (`de-win`: German on Windows, `us`), and
  takes pictures with a camera.

## Safety

- The bridge serves only hosts it is bonded with, over an encrypted link.
  It keeps four. A new host can pair only while the **pairing window** is
  open, which happens:
  - for 2 minutes after the reset button is pressed **once**. Pressed
    twice quickly, it starts the UF2 bootloader instead.
  - for 2 minutes after **Caps Lock is switched four times within three
    seconds** on the target computer, with its own keyboard.
  - all the time, while no host is bonded yet.
- Built with a passkey (`JMK_BRIDGE_PASSKEY`), pairing also asks for that
  six-digit code on the host. That shuts out a device that listens in on
  the pairing.
- If the connection drops, the bridge drops whatever is still queued and
  lets go of every key. Keys held with a hold operation are also let go
  after 5 s without news. A tap always finishes on its own.
- Lights on the XIAO:
  - blue blinking: pairing window open
  - green steady: a trusted host is connected (it flickers while typing)
  - short green blink every 2 s: waiting for a host

## Build and flash the firmware

```sh
JMK_BRIDGE_PASSKEY=123456 scripts/bridge.sh   # pick your own six digits
```

This writes three images:

| Image | Use it for |
|---|---|
| `target/jmk-bridge-s140v7.uf2` | XIAO nRF52840 as shipped (SoftDevice S140 7.x) |
| `target/jmk-bridge-s140v6.uf2` | nice!nano (S140 6.1.x) |
| `target/jmk-bridge.uf2` | a board without a SoftDevice |

`INFO_UF2.TXT` on the bootloader drive says which SoftDevice the board has.

- On a board that runs JMK: `jmk flash target/jmk-bridge-s140v7.uf2`.
- Otherwise: press reset twice quickly and copy the file onto the drive.

To go back to the keyboard firmware, flash a keyboard image the same way.
The bridge and the keyboard share the bond table, so hosts paired with one
show up as profiles of the other.

## Set up a Mac

1. **Install the tool** from a checkout of this repository:
   ```sh
   cargo install --path tools/bridge     # puts jmk-bridge in ~/.cargo/bin
   brew install ffmpeg                   # for `jmk-bridge look`
   ```
2. **Pair.** The bridge has a Bluetooth address of its own, so a Mac
   that knew the board as a JMK keyboard does not mix the two up.
   1. Plug the bridge into the target PC, or any USB charger.
   2. Open the pairing window: press reset once, or switch Caps Lock four
      times on the target PC. The light blinks blue.
   3. Run `jmk-bridge status`. macOS asks whether the terminal may use
      Bluetooth (allow it under System Settings → Privacy & Security →
      Bluetooth). Then it asks for the pairing code: enter the bridge's
      passkey.
   4. `status` should then print something like `usb: computer listening;
      caps lock off …`.
3. **Use it:**
   ```sh
   jmk-bridge keys win+r                         # Run dialog
   jmk-bridge type "cmd" --enter
   jmk-bridge type "ipconfig /all" --enter
   jmk-bridge look -o /tmp/screen.jpg            # picture from the webcam
   jmk-bridge type --file fix-network.cmd        # a whole script, line by line
   jmk-bridge keys ctrl+alt+del                  # works on the login screen too
   ```
   The layout defaults to `de-win`. Change it with `--layout us` or
   `JMK_BRIDGE_LAYOUT=us`.
   - `look` finds the screen in the picture, straightens and crops it, and
     keeps the camera's picture with the screen outlined as
     `NAME-camera.jpg`. If it finds no screen it keeps the picture as
     taken; `--raw` skips this, `--from PICTURE` straightens a saved one.
   - `look` uses camera 0. List the cameras with
     `ffmpeg -f avfoundation -list_devices true -i ""` and pick one with
     `--camera 1`.
   - The first time, macOS asks whether the terminal may use the camera.

`--dry-run` shows the key presses without a bridge.

If characters go missing on a slow target, raise the pause: `--gap-ms 20`.
To go faster over a good link: `--packet 64`.

## Letting an agent drive it

Give the agent, for example Claude Code on the Mac, this as its brief:

> A JMK typing bridge is plugged into a Windows PC with a German keyboard
> layout, and the webcam points at its screen. Run
> `jmk-bridge look -o /tmp/screen.jpg` and read the image to see the
> screen. Type with `jmk-bridge type "…" [--enter]`, and press shortcuts
> with `jmk-bridge keys win+r`, `enter`, `alt+f4` and so on. Look again
> after every step: typing is blind. Before typing commands that change
> the system (netsh, registry, deleting files), say what they do and wait
> for my go.

`jmk-bridge type` returns once the bridge has typed everything. It fails
loudly in these cases:
- the target is not listening on USB (asleep or unplugged), or a key got
  lost
- the layout has no key for a character. `--alt-codes` then falls back to
  Windows Alt codes.

It switches Caps Lock off on the target before typing, because a forgotten
Caps Lock spoils every line.

## Through a phone (`--via`)

The tool can also reach the bridge through a phone that keeps the
Bluetooth connection: the phone app is in `android/`, its README explains
it.

```sh
jmk-bridge --via http://PHONE:8765 --token TOKEN look -o screen.jpg
jmk-bridge --via http://PHONE:8765 --token TOKEN type "ipconfig" --enter
```

The relay protocol is in `src/relay.rs`.

## Linux

BlueZ has to be installed and running. Pair once with `bluetoothctl`:

```
power on
agent KeyboardOnly
default-agent
scan le        # wait for "JMK Bridge …"
pair XX:XX:XX:XX:XX:XX
trust XX:XX:XX:XX:XX:XX
```

After that, `jmk-bridge` finds it like on the Mac.

## Tested

20 December 2026, XIAO nRF52840 Sense (S140 7.3.0) with wdesk (Ubuntu
24.04, Intel AX200, BlueZ 5.72) as the laptop, and the bridge also plugged
into wdesk:

- Pairing: the window opened with Caps Lock switched four times (the LED
  reports a computer sends). BlueZ paired with the passkey, and the bridge
  logged the request, the pairing and the trust.
- Typing: a 168-character test text (umlauts, AltGr characters, the dead
  keys `^ ´ \``, accented vowels, y/z, a Windows command line, tab and
  newline) went out in 5.3 s, connection included.
  - Read back from the bridge's input device, held exclusively so that
    nothing reached wdesk, and decoded with the German xkb layout, every
    character matched.
  - The one exception: dead acute + space decodes as `'` in the Linux
    compose table; Windows types `´` there.

The same test also passed through the Android relay app (phone paired
with the passkey, 4.9 s): see `android/README.md`.

Not yet tried:
- a real Windows target. wdesk's Windows VM could not start: the disk was
  too full.
- the Mac as the laptop
- the reset-button window
- the lights
