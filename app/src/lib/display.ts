// A small OLED display on a board (each half of a split has its own): an
// SSD1306 or SH1106, 128 pixels wide and 32 or 64 high. Like a pointing
// device it is a chip on a bus (pointers.ts); the firmware drives it on two
// I2C pins, which a trackpad may share. The
// app chooses what it shows from a few widgets; the firmware draws them
// (crates/jmk-device/src/display.rs), and so does the preview here, through
// the same code compiled to WebAssembly. GetDisplay / SetDisplay, from
// protocol 32; the RP2040 and RP2350 firmware drive it, and virtual
// keyboards draw it.

import { busPins } from './pointers'
import type { DisplayConfig, DisplayLook, FoundSensor, I2cPins, Mcu, Pin } from './protocol'
import { bridge } from './wasm'

/** Firmware that knows the display. */
export const DISPLAY_PROTOCOL = 32
/** Firmware that sets the display's brightness, text size and its own times to dim and go dark. */
export const DISPLAY_LOOK_PROTOCOL = 33
/** As firmware for protocol 32 draws it (jmk-proto `DisplayLook::DEFAULT`). */
export const DEFAULT_LOOK: DisplayLook = { brightness: 0x8f, text_size: 2, dim_after_s: 0, off_after_s: 0 }
/** The longest wait for dimming or going dark that can be set, in seconds (`DisplayLook::MAX_AFTER_S`). */
export const MAX_AFTER_S = 3600
/** Waits offered for dimming and going dark, in seconds; 0 is never. */
export const AFTER_CHOICES = [0, 10, 30, 60, 120, 300, 600, 1800, 3600]
/** A wait in words: "30 seconds", "5 minutes". */
export const afterLabel = (seconds: number) =>
  seconds % 60 ? `${seconds} seconds` : seconds === 60 ? '1 minute' : `${seconds / 60} minutes`

/** The addresses a display answers at: 0x3C, or 0x3D when set to it. */
export const DISPLAY_ADDRESSES = [0x3c, 0x3d]
/** Characters of a layer's name the display has room for (jmk-proto `MAX_DISPLAY_NAME`). */
export const MAX_DISPLAY_NAME = 10

/** What a display can show, one bit each, as `DisplayConfig::LAYER` and the others. */
export const WIDGETS = [
  { bit: 1, name: 'Layer', hint: 'The active layer, by the name given below or its number' },
  { bit: 2, name: 'Modifiers', hint: 'Ctrl, Shift, Alt and GUI while held' },
  { bit: 4, name: 'Caps Lock', hint: 'While it is on' },
  { bit: 8, name: 'Half', hint: 'On a split: left or right, and whether the other half is connected' },
] as const
export const ALL_WIDGETS = 15

/** Whether this firmware on this chip drives a display. */
export const drivesDisplay = (info: { protocol: number; mcu: Mcu }) => info.protocol >= DISPLAY_PROTOCOL && (info.mcu === 'Rp2040' || info.mcu === 'Rp2350' || info.mcu === 'Simulated')

/** The usual display: an SSD1306 of 128 by 32 at 0x3C on the I2C bus of these two pins, showing everything. */
export const newDisplay = (sda: Pin, scl: Pin, address = 0x3c): DisplayConfig => ({
  bus: { I2c: { sda, scl } },
  address,
  controller: 'Ssd1306',
  height: 32,
  flip: false,
  widgets: ALL_WIDGETS,
  layer_names: [],
})

/** The two pins of a display on I2C, or null for one on another bus. */
export const displayI2c = (config: DisplayConfig): I2cPins | null => ('I2c' in config.bus ? config.bus.I2c : null)
/** The pins a display uses. */
export const displayPins = (config: DisplayConfig): Pin[] => busPins(config.bus)

/** The first display a search for I2C devices found, if any. */
export const foundDisplay = (found: FoundSensor[]): FoundSensor | undefined => found.find((sensor) => DISPLAY_ADDRESSES.includes(sensor.address))

/**
 * Whether `sda` and `scl` can be one I2C bus on an RP2040 or RP2350: one of
 * its two I2C blocks must reach both (firmware/rp2040/src/i2c.rs). I2C0 has
 * SDA on GP0, 4, 8 … and SCL on GP1, 5, 9 …; I2C1 SDA on GP2, 6, 10 … and SCL
 * on GP3, 7, 11 ….
 */
export const isBus = (sda: Pin, scl: Pin) => (sda % 4 === 0 && scl % 4 === 1) || (sda % 4 === 2 && scl % 4 === 3)

/** Of `pins`, those that can carry the data line, and the clock pins that go with `sda`. */
export const dataPins = (pins: Pin[]) => pins.filter((pin) => pin % 2 === 0)
export const clockPins = (pins: Pin[], sda: Pin) => pins.filter((pin) => isBus(sda, pin))

/** A layer's name as the display can show it: printable ASCII, at most MAX_DISPLAY_NAME characters. */
export const displayName = (name: string) =>
  name
    .replace(/[^\x20-\x7e]/g, '?')
    .slice(0, MAX_DISPLAY_NAME)

/** `names` as the keyboard keeps them: one per layer up to the last that has one, each fitted to the display. */
export function layerNames(names: string[]): string[] {
  const fitted = names.slice(0, 8).map((name) => displayName(name.trim()))
  while (fitted.length && !fitted[fitted.length - 1]) fitted.pop()
  return fitted
}

/** What the display has to show (jmk-device `Screen`). */
export interface Screen {
  on: boolean
  /** How bright lit pixels are now, 0 to 255. */
  brightness: number
  /** How many times the font's size the layer's name is drawn. */
  text_size: number
  layer: number
  mods: number
  caps_lock: boolean
  half: { first: boolean; connected: boolean } | null
}

/** Pages of eight rows, each a byte per column with the top pixel in bit 0, as rows of pixels: `rows[y][x]`. */
const pixels = (pages: number[][]): boolean[][] =>
  [...Array(pages.length * 8).keys()].map((y) => pages[y >> 3].map((column) => ((column >> (y & 7)) & 1) === 1))

/** The display's pixels as the firmware draws them for `screen`. */
export function drawDisplay(config: DisplayConfig, screen: Screen): boolean[][] {
  return pixels(bridge<{ pages: number[][] }>({ op: 'draw_display', config, screen }).pages)
}

/** What a virtual keyboard's display shows right now, keys held and Caps Lock included; null without a display. */
export function virtualDisplay(id: number): boolean[][] | null {
  const shown = bridge<{ pages: number[][] } | null>({ op: 'display', id })
  return shown && pixels(shown.pages)
}
