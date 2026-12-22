// Trackballs and trackpads: a board's list of pointers, as the keyboard keeps it
// (GetPointers / SetPointers): each a chip on a bus, with a ready pin. Each kind
// has its own card in the Hardware tab; what every kind can be set to is in
// PointerSettings.vue.

import { bridge } from './wasm'
import type { Bus, Chip, FoundSensor, I2cPins, Pin, Pointer, PointerWiring, PointingConfig, SpiPins } from './protocol'

/**
 * Firmware whose pointers this app reads and sets: a chip on a bus, with a
 * ready pin. Firmware from 27 to 30 kept a list in another shape; it is
 * updated before its pointers can be set (its saved ones carry over).
 */
export const POINTERS_PROTOCOL = 31
/** Pointers one board (one half of a split) holds at most (jmk-proto `MAX_POINTERS`). */
export const MAX_POINTERS = 4

/** What the firmware this app carries knows of a chip (jmk-proto `Chip`). */
interface ChipFacts {
  /** Where it answers on I2C, or null for a chip that does not talk I2C. */
  address: number | null
  sees_several_fingers: boolean
}
let facts: Record<Chip, ChipFacts> | undefined
const chips = () => (facts ??= bridge<Record<Chip, ChipFacts>>({ op: 'chips' }))

/** The usual settings, as the firmware's `Pointer::new`. */
const DEFAULTS: Omit<Pointer, 'wiring' | 'settings'> = { cpi: 800, swap_xy: false, invert_x: false, invert_y: false, scroll: false, scroll_counts: 40 }

/** A pointer with the usual settings; its list of other settings is its own. */
export const newPointer = (wiring: PointerWiring): Pointer => ({ wiring, ...DEFAULTS, settings: [] })

/** A trackball's sensor on its four pins. */
export const trackballWiring = (pins: SpiPins): PointerWiring => ({ chip: 'Pmw33xx', bus: { Spi: pins }, ready: null })
/** A Cirque trackpad on I2C, or another chip's. */
export const i2cTrackpadWiring = (sda: Pin, scl: Pin, chip: Chip = 'Cirque'): PointerWiring => ({ chip, bus: { I2c: { sda, scl } }, ready: null })

/** The four pins of a pointer on SPI, or null for one on I2C. */
export const spiPins = (pointer: Pointer): SpiPins | null => ('Spi' in pointer.wiring.bus ? pointer.wiring.bus.Spi : null)
/** The two pins of a pointer on I2C, or null for one on SPI. */
export const i2cPins = (pointer: Pointer): I2cPins | null => ('I2c' in pointer.wiring.bus ? pointer.wiring.bus.I2c : null)

/** The four pins of a trackball's sensor, or null for a pointer that is not a trackball. */
export const sensorOf = (pointer: Pointer): SpiPins | null => (isTrackball(pointer) ? spiPins(pointer) : null)

export const isTrackball = (pointer: Pointer) => pointer.wiring.chip === 'Pmw33xx'
export const isTrackpad = (pointer: Pointer) => pointer.wiring.chip === 'Cirque' || pointer.wiring.chip === 'Iqs5xx'

/** Whether its chip sees more than one finger: two scroll, and taps with two or three are the other buttons. */
export const seesSeveralFingers = (pointer: Pointer) => chips()[pointer.wiring.chip].sees_several_fingers

/** What each chip is called on screen. */
export const CHIP_NAMES: Record<Chip, string> = {
  Pmw33xx: 'PixArt',
  Cirque: 'Cirque',
  Iqs5xx: 'Azoteq',
}
const CHIPS = Object.keys(CHIP_NAMES) as Chip[]

/** The heading of the trackpad at `at` of `pads`: its chip, and its place among the pads with that chip if there are several. */
export function trackpadHeading(pads: Pointer[], at: number): string {
  const chip = pads[at].wiring.chip
  const name = `${CHIP_NAMES[chip]} trackpad`
  const same = pads.filter((pad) => pad.wiring.chip === chip)
  return same.length > 1 ? `${name} ${same.indexOf(pads[at]) + 1}` : name
}

/** The pins of a bus: SDA and SCL, or the four of SPI. */
export const busPins = (bus: Bus): Pin[] => ('Spi' in bus ? Object.values(bus.Spi) : [bus.I2c.sda, bus.I2c.scl])

/** The pins a pointer uses: its bus's and its ready pin. */
export function pointerPins(pointer: Pointer): Pin[] {
  const { bus, ready } = pointer.wiring
  return ready === null ? busPins(bus) : [...busPins(bus), ready]
}

/** A trackball as keyboard files from before the list wrote it: one per board, or none. */
export function fromPointing(config: PointingConfig): Pointer[] {
  const { sensor, ...fields } = config
  return sensor ? [{ wiring: trackballWiring(sensor), ...fields, settings: [] }] : []
}

/**
 * `pointers` with a trackpad added for each one a search found that the
 * list does not have yet, as far as the list has room.
 */
export function withFoundTrackpads(pointers: Pointer[], found: FoundSensor[]): Pointer[] {
  const known = (chip: Chip, sda: Pin, scl: Pin) =>
    pointers.some((pointer) => {
      const pins = i2cPins(pointer)
      return pointer.wiring.chip === chip && pins?.sda === sda && pins.scl === scl
    })
  const added: Pointer[] = []
  for (const sensor of found) {
    const chip = CHIPS.find((chip) => chips()[chip].address === sensor.address)
    if (chip && !known(chip, sensor.sda, sensor.scl)) added.push(newPointer(i2cTrackpadWiring(sensor.sda, sensor.scl, chip)))
  }
  return [...pointers, ...added].slice(0, MAX_POINTERS)
}
