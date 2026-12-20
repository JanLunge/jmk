# JMK on the nRF52840

Runs on a Seeed XIAO nRF52840 Sense (Adafruit bootloader 0.6.1 as shipped)
and on a nice!nano clone (bootloader 0.6.0): USB, the configurator channel,
saving, typing over Bluetooth to a Mac, and two boards as the halves of a
split linked over Bluetooth. "Checked on hardware" below says what has been
tried and what is still open.

## What is implemented

- `jmk_device::Pins` for all 48 GPIOs, claimed by number at run time. No pad
  is touched before the hardware configuration or the wiring detection asks
  for it.
- Configuration storage in internal flash, and a separate region for
  Bluetooth bonds.
- USB: the same three HID interfaces, descriptors and IDs as the RP2040 port
  (shared code in `crates/jmk-embassy`), the configurator channel, reboot
  and reboot to the UF2 bootloader.
- Bluetooth LE keyboard (HID over GATT) with `trouble-host` on Nordic's
  SoftDevice Controller (`nrf-sdc`, `nrf-mpsl`); no SoftDevice is used.
  HID service with keyboard and consumer reports, battery service, device
  information service, LE Secure Connections pairing ("Just Works"), one
  bond kept in flash, advertising whenever no host is connected.
- Output routing: key reports go over USB while a computer has the keyboard
  configured on the bus, otherwise over Bluetooth. When the route changes,
  everything is released on the one being left.
- Wired split: the same serial link as on the RP2040, on any two free pins
  (UARTE0, 115200 baud).
- Split over Bluetooth (`LinkConfig::Ble { main }`); see "The link between
  halves" in `src/ble.rs`. The main half, set in the configuration and
  independent of which half holds the first keys, is the one hosts pair
  with, and it connects to the other half; the other half advertises the
  link and does not show up as a keyboard. The halves pair on first
  contact, keep each other's keys in the bond region, and from then on
  talk only to each other, encrypted. Switching the split off forgets the
  other half; both halves have to do that before they pair with a
  different board. A change of main half waits 2 s before it ends the link
  (`src/link.rs`), so the configurator can save the far half over it first;
  swapping the main half needs no new pairing between the halves, but
  hosts pair with the new main half.
- A watchdog (10 s) that resets the chip if the main loop stops.

## What is not implemented

- A code for the first pairing of the halves. Like a host pairing without
  a code, whichever board answers first is taken; afterwards a foreign
  board gets nowhere.
- Profiles shown anywhere: nothing tells which profile is in use, and the
  configurator cannot list or forget the paired hosts. A host of another
  profile keeps trying to connect, about once a second, and is turned away
  each time.
- The choice between USB and Bluetooth is not stored; after a restart USB
  comes first again.
- A battery level checked against a real cell: the boards tried so far
  had none attached (see below).
- Power saving while awake. The matrix is scanned every millisecond, the
  32 MHz crystal is kept running for USB at all times, and the DC/DC
  converters are off. The keyboard does switch itself off when idle (see
  "Sleep" below), so a battery lasts as long as it is not typed on for days.
- Sleep for matrices read both ways, for keys that read high when pressed,
  and for wiring that idles its driven lines high: such keyboards stay awake
  (`WakePlan` in `jmk-device`).
- The configurator channel over Bluetooth, boot protocol over Bluetooth,
  passkey pairing.
- Flashing from the command line: `jmk flash` writes to the drive that
  appears on the keyboard's USB port, as it does for an RP2040, but has
  not been tried with this bootloader yet.
- Board power switches (for example the nice!nano's P0.13, which cuts
  power to external parts): mark such pins as reserved.

## Pin numbering

P0.n is pin n, P1.n is pin 32 + n, as in `jmk_proto::Pin`. For example
P0.06 is 6, P0.31 is 31, P1.00 is 32 and P1.15 is 47.

Never offered for wiring, on any board:

| Pin | Why |
| --- | --- |
| P0.00, P0.01 | 32.768 kHz crystal pins |
| P0.18 | reset (embassy-nrf configures it as the reset pin in UICR) |

P0.09 and P0.10 are the NFC antenna pins of the bare chip. Keyboard
controller boards wire them to the edge as ordinary pins, so the firmware is
built with embassy-nrf's `nfc-pins-as-gpio` and offers them. That setting
lives in UICR: on the first start the firmware clears the NFC bit there and
resets itself once. The bit stays cleared when other firmware is flashed
later.

Everything else a board uses for itself (LEDs, power switch, battery
divider) has to be marked as reserved in the hardware configuration.

## Memory map

| Address | Size | Content |
| --- | --- | --- |
| `0x00000000` | 4 KiB | MBR, left untouched |
| `0x00001000` | 932 KiB | this firmware |
| `0x000EA000` | 32 KiB | saved configuration |
| `0x000F2000` | 8 KiB | Bluetooth bonds |
| `0x000F4000` | 48 KiB | bootloader, MBR parameters, bootloader settings |

RAM starts at `0x20000008`: the MBR keeps the address it forwards interrupts
to in the first bytes of RAM. The firmware sets VTOR to its own vector table
at start (`set-vtor` in cortex-m-rt), so the MBR is not in the interrupt
path afterwards; the 8 bytes are left alone regardless.

### Where the firmware starts

The target is a board with the Adafruit nRF52 bootloader as shipped, for
example a nice!nano v2, which comes with SoftDevice S140 in flash. Sources
below are files in github.com/adafruit/Adafruit_nRF52_Bootloader, read at
commit `ab17aef`.

- The bootloader decides where the application starts each time it boots
  (`bootloader_app_start` in
  `lib/sdk11/components/libraries/bootloader_dfu/bootloader.c`): if a
  SoftDevice is present, directly after it, at the size the SoftDevice
  states about itself; otherwise at `0x1000`, directly after the MBR. A
  SoftDevice counts as present if the word at `0x3004` is its magic number
  (`is_sd_existed` in `dfu_types.h`).
- A UF2 file may write anywhere from `0x1000` up to `0xEA000`
  (`USER_FLASH_START`, `USER_FLASH_END` in `src/usb/uf2/uf2cfg.h`); "the
  SoftDevice is considered as part of application" (`write_block` in
  `src/usb/uf2/ghostfat.c`). Blocks addressed below `0x1000` are skipped,
  so the MBR cannot be overwritten this way, and it must not be: the
  bootloader is reached through it.
- After the last block the bootloader marks the application as valid in its
  settings page, with a CRC of zero, which means "do not check"
  (`tud_msc_write10_complete_cb` in `src/usb/msc_uf2.c`,
  `bootloader_app_is_valid` in `bootloader.c`). The image needs no marker,
  header or checksum of its own.
- Blocks must carry 256 bytes at an address that is a multiple of 256 and
  the family ID `0xADA52840` (`is_uf2_block`, `uf2cfg.h`). `tools/uf2`
  already writes exactly that.

This firmware does not use the SoftDevice, so there are two places it could
go, and three images: `jmk-nrf52840.uf2` at `0x1000`, and
`jmk-nrf52840-s140v6.uf2` at `0x26000` and `jmk-nrf52840-s140v7.uf2` at
`0x27000`, behind S140 6.1.x (nice!nano, Glove80) and 7.x (XIAO BLE)
(`behind-s140-6`, `behind-s140-7` in `build.rs`). The configurator reads
`INFO_UF2.TXT` on the bootloader drive and picks the image behind the
SoftDevice it names (`app/electron/uf2.cjs`), so a SoftDevice that is there
stays. Firmware built to sit behind it (ZMK, CircuitPython, Arduino cores)
then goes back on with its own UF2 file, nothing else.

At `0x1000` the image overwrites the SoftDevice, the magic number
disappears, and the bootloader starts the firmware at `0x1000` from then
on. The configurator uses it where the drive reports no SoftDevice (a board
that already runs JMK that way, or came without one) or one JMK has no
image for; on a Glove80 it refuses the latter instead, since its bootloader
always starts behind the SoftDevice. `jmk-nrf52840.uf2` copied by hand
does the same on any board. RMK, which runs the same Bluetooth stack on
the same boards, uses this layout (`examples/use_rust/nrf52840_ble/memory.x`
in github.com/HaoboGu/rmk).

Once the SoftDevice is overwritten, firmware built to sit behind it no
longer starts: copying its UF2 file writes it at `0x26000`, but without a
SoftDevice the bootloader keeps starting whatever is at `0x1000`. To go
back, put the SoftDevice back first, either with the bootloader's update
package (`<board>_bootloader-<version>_s140_<version>.zip` from the
bootloader's release page, sent with `adafruit-nrfutil dfu serial`), or
with a UF2 file made from the SoftDevice hex file. The bootloader itself is
never touched and stays reachable with a double press of reset.

One theoretical trap: if a build happened to have the SoftDevice's magic
number `0x51B1E5DB` in the word at `0x3004`, the bootloader would take the
firmware for a SoftDevice. That word is part of the code and changes with
every build.

### The storage regions

The bootloader keeps the 40 KiB below itself for application data
(`DFU_APP_DATA_RESERVED`, set to `10*4096` for the nRF52840 in
`CMakeLists.txt`): UF2 files cannot write there, so the configuration and
the bond survive a firmware update. Other firmware uses the same region for
its own data. Both stores check a magic number and a CRC and start empty if
they find something else; saving then overwrites it.

While the radio is in use, flash may only be erased and written in time
slots handed out by the radio scheduler, in pieces of 10 ms. Saving the
configuration takes about 36 such slots, a factory reset about 72, and the
firmware waits in place for them. That is why the watchdog allows 10 s
where the RP2040 port allows 3 s.

## Hosts and profiles

The keyboard keeps a host in each of four profiles (`BLUETOOTH_PROFILES` in
`jmk-proto`) and connects to the host of the profile in use, which is
stored with the bonds and kept across restarts. Keys switch profiles
(`Wireless::Profile`, `NextProfile`, `PreviousProfile`). An empty profile
takes the next host that pairs. A profile with a host serves only that
host: a stranger is not given keys to pair with and is dropped after 30 s,
and a host of another profile is dropped as soon as it encrypts with its
keys. `ForgetProfile` empties the profile in use so that another host can
pair there; a host that pairs into a second profile leaves its first.

Keys go over USB while a computer is configured there, else over
Bluetooth. `PreferBluetooth` (or `ToggleOutput`) sends them over Bluetooth
whenever a host is connected, for a computer that only charges the
keyboard; the bring-up build starts that way.

A bond table written by firmware before profiles is read as profile 1 and
the other half, so neither has to pair again.

## Battery

Hardware → Battery and sleep says how the level is read
(`Request::SetPower`): from VDDH (nice!nano, Glove80), or through a divider
on an analog pin (P0.02 to P0.05, P0.28 to P0.31), perhaps switched on by
pulling a second pin low (the XIAO nRF52840: P0.31, ratio 2.961, P0.14).
`src/battery.rs` converts once a minute and reports 3.45 V as empty and
4.2 V as full, nearly straight in between. Not measured, hosts see 100 %.

## Sleep

After 15 minutes without a key (or as set under Hardware → Battery and
sleep, where it can also be never), with every key released and no USB power,
the chip switches off (System OFF, a few µA). The wiring decides how it
wakes: the lines the matrix drives are held low, and the lines it reads get
a pull-up and wake the chip when one is pulled low, so any key wakes it.
Waking is a restart, which takes a moment: the key that woke it types only
if it is still held once the board runs, and a Bluetooth host reconnects
within about 2 s. Knobs do not wake it.

`--features sleep-soon` shortens the wait to 20 s and sleeps on USB too, to
try this without waiting; the board then also leaves the computer's USB
list while it sleeps.

## Low-frequency clock

A build-time choice, in `Cargo.toml` and `mod lfclk` in `src/main.rs`:

- default: the internal RC oscillator, calibrated by the radio scheduler.
  Works on every board.
- `--features lfxo`: a 32.768 kHz crystal on P0.00/P0.01. Uses less power.
  On a board without the crystal the firmware stops at start, waiting for
  the oscillator.

`scripts/check.sh` builds the default.

## Build and flash

Besides the Rust target, the build needs libclang with clang's own C
headers, because the Nordic libraries' bindings are generated at build
time. On Debian and Ubuntu that is the package `libclang-dev`.

```sh
rustup target add thumbv7em-none-eabihf
cd firmware/nrf52840 && cargo build --release && cd ../..
cargo run -p jmk-uf2 -- nrf52840 \
    firmware/nrf52840/target/thumbv7em-none-eabihf/release/jmk-nrf52840 jmk-nrf52840.uf2
```

Press reset twice quickly; a drive appears. Copy `jmk-nrf52840.uf2` to it.

`jmk flash` writes the image straight to the drive that appears on the
board's USB port, which the Adafruit bootloader should take as the RP2040's
does; this is untried. If it fails, the drive is still there and the file
can be copied by hand.

The Nordic SoftDevice Controller and MPSL libraries that get linked in are
closed source and have their own licence (see the `nrf-sdc` and `nrf-mpsl`
crates).

## The typing bridge

Built with `--features bridge` (`scripts/bridge.sh`), this firmware is no
keyboard but a USB keyboard that types what a paired laptop or phone sends
over Bluetooth, through a service of its own (`src/bridge.rs`). The matrix,
the keyboard's Bluetooth and sleep are off; USB, the configurator channel,
flash and the bond table are the same, so `jmk flash` replaces it like any
other image. The laptop side, set-up and what was tested are in
`tools/bridge/README.md`.

## Bringing up a new board

`cargo build --release --features bringup` is for a first start without a
debugger (`src/bringup.rs`). It writes what happens since the last start to four flash
pages from `0xA9000`: the points of the start-up it passed, a panic's message, a hard
fault, and, after six seconds without a computer configuring it over USB,
the processor's state and the stack of the code that was running. After a
panic, a fault or such a hang it restarts into the UF2 bootloader, whose
`CURRENT.UF2` contains that page; the record ends up on the computer
without pressing reset. A watchdog reset cannot do this: it clears the
register that asks for the bootloader.

This build also types over Bluetooth whenever a Bluetooth host is
connected, even with USB plugged in, so that Bluetooth can be tried on a
board powered from the computer.

## Checked on hardware

On a XIAO nRF52840 Sense, 28 November 2026, numbered as in the list below.

| Step | Result |
| --- | --- |
| 1, 2 | Starts from the UF2 file at `0x1000`, the SoftDevice (S140 7.3.0) overwritten; stays up. |
| 3 | Answers as `Nrf52840` with usable pins `0x0000_FFFF_FFFB_FFFC`. |
| 4 | One-key matrix on P0.02 and P0.03 types over USB. Port 1 pins and P0.09/P0.10 untried. |
| 5 | Save 460 ms, factory reset 920 ms, both while advertising; back after a restart. |
| 6 | Bootloader drive appears 3 s after the request and stays. |
| 7 | Configuration kept across a firmware update. |
| 9 | Advertises as "JMK Keyboard". |
| 10 | macOS only: pairs without a code, lists a keyboard, keys arrive. Media keys untried. |
| 11 | After a restart of the keyboard the Mac reconnects within 2 s. Host side untried. |
| 12 | Profiles: the Mac, paired before the update, came back as profile 1. Switching to an empty profile let it go; its attempts to come back, about one a second, were each refused; the profile-1 key brought it back within seconds, twice. Pairing a second host and forgetting a profile untried. |
| 14 | Save while connected: 550 ms, connection kept. Factory reset untried. |
| 15 | Battery level read without a cell attached: the nice!nano clone's VDDH gives 3.45 V on USB, the XIAO's divider 0.39 V; the chip's own supply reads 3.28 V, which checks the conversion. |
| 17 | Untried with a cable. Over Bluetooth, XIAO as first half and a nice!nano clone as second: linked 2 s after start, a key on the second half types through the first, over USB and over Bluetooth to the Mac. Encrypted link: back within 9 s after every restart of either half (6 of the first, 4 of the second, the Mac connected throughout); pairs anew after both forget; a second half that alone forgot stays locked out. Main half swapped: encrypted again within 2 s with the stored keys, the roles kept over a restart; a change of main half holds the link for 2.0 s. |
| 19 | `sleep-soon` build, one-key matrix on P0.02/P0.03: off 20 s after the last key, still off an hour later; bridging the key woke it and keys typed over Bluetooth again. Battery current untried. |

The nice!nano clone (SoftDevice S140 6.1.1 before) starts and answers the
same way; flashing either board through `Reboot { bootloader: true }` and
the drive takes about a second.

After many restarts in a row the Mac stopped reconnecting by itself, with
and without a split. Once it was connected from its own side again, three
restarts in a row each reconnected within 2 to 4 s: macOS backing off from
a keyboard that kept vanishing, not a fault here.

Two faults stopped the first start, both fixed: the loops reading from USB
retried at once when a read failed, which on this chip it does for as long
as the bus is down, and that kept everything else from running
(`crates/jmk-embassy/src/usb.rs`); and saving polled the flash driver in a
tight loop, which made the driver panic (`block_on` in `src/flash.rs`).

Still open: steps 8, the rest of 12, 13, 16, 18, a cable in 17, the other operating
systems in step 10, `jmk flash`, and lock-key lights following a computer
connected by Bluetooth.

## The checks

In the order to test. Keep a second way into the bootloader at hand (double
press of reset) before starting.

1. **It starts.** Copy the UF2 file. The drive disappears and a USB device
   `1209:0001` "JMK Keyboard" appears; on the very first start there may be
   one or two extra resets while UICR is written (NFC pins, reset pin). If
   nothing appears: the start address, VTOR, the radio scheduler's start or
   the RC clock are wrong. This also tests that overwriting the SoftDevice
   makes the bootloader start the firmware at `0x1000`.
2. **It keeps running.** No re-enumeration for a minute. A reset every 10 s
   means the main loop is stuck and the watchdog fires.
3. **Configurator channel.** `jmk info` answers with `Nrf52840` and usable
   pins `0x0000_FFFF_FFFB_FFFC`. Three HID interfaces are listed (`lsusb -v`):
   boot keyboard, consumer control, vendor page `0xFF4A`.
4. **Pins.** Run the wiring detection and set a matrix or direct pins; keys
   type over USB. Check a pin on port 1 (number 32 or higher) and P0.09 or
   P0.10. Ghost keys or missed keys in a matrix point at the settle time in
   `src/pins.rs` (10 µs, counted in CPU cycles).
5. **Saving.** Save, unplug, plug in: the configuration is back. Then a
   factory reset. This is the first use of flash through the radio
   scheduler's time slots; a hang here ends in a watchdog reset after 10 s.
6. **Reboot to the bootloader.** Send a reboot request with
   `bootloader: true` (`jmk bootloader` does): the UF2 drive appears and stays for longer than
   10 s. If it resets after 10 s, the installed bootloader version does not
   feed the watchdog the firmware left running.
7. **Update keeps the configuration.** After flashing a new UF2 file the
   saved configuration is still there.
8. **Without USB.** Power the board from a battery only: it starts (step 9
   shows that it does).
9. **Advertising.** A phone or computer sees "JMK Keyboard". If not, the
   Bluetooth controller refused to start (most likely `CONTROLLER_MEMORY`
   in `src/main.rs`) or the host stack stopped; USB keeps working in both
   cases, which is how to tell this from a crash.
10. **Pairing and typing.** Pair from Linux, Windows, macOS, Android and
    iOS in turn. Each should pair without a code, list a keyboard, and
    receive keys and media keys. Hosts differ in how strictly they read the
    HID service; note which ones fail.
11. **Reconnecting.** Switch the host's Bluetooth off and on; power-cycle
    the keyboard. Both must reconnect without pairing again (bond in flash,
    and for hosts with private addresses the resolving list).
12. **Profiles.** Pair a second host into an empty profile; switch back and
    forth with profile keys, each host connecting only in its own profile.
    Forget a profile and pair another host there. Remove the keyboard on a
    host, forget its profile, and pair again.
13. **Routing.** With a Bluetooth host connected, plug into a computer:
    keys go to USB only. Unplug: they go to Bluetooth again. Hold a key
    while plugging in; it must not stay stuck on the Bluetooth host after
    it is released.
14. **Saving while connected.** Save and factory-reset with a Bluetooth
    host connected. The connection should survive, and the save must finish
    well inside the watchdog's 10 s.
15. **Battery service.** The host shows 100 %.
16. **USB and Bluetooth together for hours.** The clock interrupt is shared
    between the radio scheduler and USB power detection; look for USB
    dropouts or a keyboard that stops reconnecting.
17. **Wired split.** Two halves with a serial link on freely chosen pins,
    with and without a Bluetooth host connected.
18. **Crystal build.** `--features lfxo` on a board that has the 32.768 kHz
    crystal.
19. **Sleep.** With the `sleep-soon` build the board switches off 20 s after
    the last key; any key wakes it and the Bluetooth host reconnects. On a
    battery, measure the current while off: it should be a few µA.
