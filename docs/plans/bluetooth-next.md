# Plan: what Bluetooth still needs

Written down on 2026-11-29, before flashing the Glove80, so we can pick it
up afterwards. Done so far on branch `t3/bluetooth-keyboard-glove80-support`:
HID over Bluetooth, the Bluetooth split with an encrypted link and a
main half chosen and swapped in the app, sleep with wake on any key, four
host profiles switched by keys, keys that choose USB or Bluetooth, and the
battery level read from VDDH or a divider. `firmware/nrf52840/README.md`
has what was checked on hardware.

## Next, in this order

1. **Profiles in the configurator.** Show which profile is in use and which
   profiles have a computer; let the user forget one profile, or all, from
   the app (today only the "Forget this profile" key can). Needs a request
   pair (`GetBluetooth` / `ForgetProfile`), answered by the main half.
2. **Remember USB or Bluetooth.** `PreferBluetooth` / `ToggleOutput` are
   lost on restart. Store the choice with the bonds or in `PowerConfig`.
3. **Try profiles with a second computer.** Pair a phone or the Linux box
   into profile 2, switch back and forth, forget a profile and pair another
   host there. Also: does the Mac knocking about once a second while it is
   not the profile's host slow down another host's connection? If so,
   advertise less often to a refused host, or use an accept list.
4. **Lock-key lights over Bluetooth.** Implemented, untried: needs an LED
   (the XIAO's red one on P0.26, active low, as a plain light).
5. **A profile indicator.** On the Glove80, light the number key of the
   profile in use for a moment after switching (needs the LED driver).

## Later

- **Configurator over Bluetooth.** Today the app needs USB. A GATT service
  carrying the same framed requests, and Web Bluetooth / Electron on the
  app side.
- **Battery of the other half.** Only the main half reports its level.
  Send the other half's over the link; offer it as a second battery level
  (macOS shows one per device, so maybe the lower of the two).
- **Power saving while awake.** DC/DC converters on (per board: needs the
  inductor), the 32 MHz crystal only while USB is plugged in, a slower
  matrix scan after some idle seconds, a longer connection interval to the
  host when idle.
- **Passkey pairing**, so the first pairing cannot be taken by whoever is
  in range. Also for the halves.
- **The halves over a cable while on Bluetooth to the host**: untried.
- **Other hosts:** Linux, Windows, Android, iOS (README step 10). Linux
  udev rules for the configurator over USB.
- **`jmk flash` with the Adafruit bootloader**, untried.
- **ESP32-C5 port**, possible later; not started.

## Putting the SoftDevice back

The configurator now leaves an installed SoftDevice alone and places JMK
behind it (`app/electron/uf2.cjs`). Boards that got JMK at `0x1000` before
that, or by hand, have lost theirs, and ZMK, CircuitPython or Arduino no
longer start on them until it is back. Tried by hand on a nice!nano clone
and a XIAO nRF52840 Sense: a UF2 file holding only the SoftDevice's flash
(`0x1000` up to where it ends) restores it through the bootloader drive,
no debugger needed. A drive that says "SoftDevice: not found" could offer
it as "Prepare for other firmware".

- **Source:** Nordic's own hex files, as the Adafruit bootloader carries
  them with their licence (`lib/softdevice/s140_nrf52_6.1.1`, `…_7.3.0`
  in github.com/adafruit/Adafruit_nRF52_Bootloader). The licence allows
  redistributing the binary with the notice, for Nordic chips only. Built
  into UF2 files at build time; the app ships them with the notice. Dumps
  read from boards before JMK matched these byte for byte, but the
  official files come with a licence and cover versions nobody dumped.
- **Which version:** the drive no longer says. By board: nice!nano 6.1.1;
  XIAO nRF52840 came with either (one here 6.1.1, the Sense 7.3.0), so
  pick what the firmware to install expects (to check: where ZMK's
  `xiao_ble` image starts). Otherwise ask.
- **Blank the first page behind it** in the same file, so the bootloader
  does not start the rest of JMK left there. Check that the Adafruit
  bootloader then stays on its drive (its app-valid check looks at the
  first word, as far as remembered) so the next firmware can go straight on.
