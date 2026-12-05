// Trackballs and trackpads: a board's list of pointers, as the keyboard keeps it
// (GetPointers / SetPointers): each a chip on a bus, with a ready pin. Each kind
// has its own card in the Hardware tab; what every kind can be set to is in
// PointerSettings.vue.

import type { Bus, FoundSensor, I2cPins, Pin, Pointer, PointerWiring, PointingConfig, SpiPins } from './protocol'

/**
 * Firmware whose pointers this app reads and sets: a chip on a bus, with a
 * ready pin. Firmware from 27 to 30 kept a list in another shape; it is
 * updated before its pointers can be set (its saved ones carry over).
 */
export const POINTERS_PROTOCOL = 31
/** Pointers one board (one half of a split) holds at most (jmk-proto `MAX_POINTERS`). */
export const MAX_POINTERS = 4
/** Where a Cirque Pinnacle answers on I2C. */
export const CIRQUE_ADDRESS = 0x2a

/** The usual settings, as the firmware's `Pointer::new`. */
const DEFAULTS: Omit<Pointer, 'wiring' | 'settings'> = { cpi: 800, swap_xy: false, invert_x: false, invert_y: false, scroll: false, scroll_counts: 40 }

/** A pointer with the usual settings; its list of other settings is its own. */
export const newPointer = (wiring: PointerWiring): Pointer => ({ wiring, ...DEFAULTS, settings: [] })

/** A trackball's sensor on its four pins. */
export const trackballWiring = (pins: SpiPins): PointerWiring => ({ chip: 'Pmw33xx', bus: { Spi: pins }, ready: null })
/** A Cirque trackpad on I2C. */
export const i2cTrackpadWiring = (sda: Pin, scl: Pin): PointerWiring => ({ chip: 'Cirque', bus: { I2c: { sda, scl } }, ready: null })

/** The four pins of a pointer on SPI, or null for one on I2C. */
export const spiPins = (pointer: Pointer): SpiPins | null => ('Spi' in pointer.wiring.bus ? pointer.wiring.bus.Spi : null)
/** The two pins of a pointer on I2C, or null for one on SPI. */
export const i2cPins = (pointer: Pointer): I2cPins | null => ('I2c' in pointer.wiring.bus ? pointer.wiring.bus.I2c : null)

/** The four pins of a trackball's sensor, or null for a pointer that is not a trackball. */
export const sensorOf = (pointer: Pointer): SpiPins | null => (isTrackball(pointer) ? spiPins(pointer) : null)

export const isTrackball = (pointer: Pointer) => pointer.wiring.chip === 'Pmw33xx'
export const isTrackpad = (pointer: Pointer) => pointer.wiring.chip === 'Cirque'

const busPins = (bus: Bus): Pin[] => ('Spi' in bus ? Object.values(bus.Spi) : [bus.I2c.sda, bus.I2c.scl])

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
 * `pointers` with a trackpad added for each Cirque a search found that the
 * list does not have yet, as far as the list has room.
 */
export function withFoundTrackpads(pointers: Pointer[], found: FoundSensor[]): Pointer[] {
  const known = (sda: Pin, scl: Pin) =>
    pointers.some((pointer) => {
      const pins = i2cPins(pointer)
      return isTrackpad(pointer) && pins?.sda === sda && pins.scl === scl
    })
  const added = found.filter((sensor) => sensor.address === CIRQUE_ADDRESS && !known(sensor.sda, sensor.scl)).map((sensor) => newPointer(i2cTrackpadWiring(sensor.sda, sensor.scl)))
  return [...pointers, ...added].slice(0, MAX_POINTERS)
}
