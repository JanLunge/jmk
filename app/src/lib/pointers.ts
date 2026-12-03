// Trackballs and trackpads: a board's list of pointers, as the keyboard keeps it
// (GetPointers / SetPointers, from protocol 27). Each kind has its own card in the
// Hardware tab; what every kind can be set to is in PointerSettings.vue.

import type { FoundSensor, Pin, Pointer, PointingConfig, SensorWiring } from './protocol'

/** Firmware that keeps a list of pointers. */
export const POINTERS_PROTOCOL = 27
/** Pointers one board (one half of a split) holds at most (jmk-proto `MAX_POINTERS`). */
export const MAX_POINTERS = 4
/** Where a Cirque Pinnacle answers on I2C. */
export const CIRQUE_ADDRESS = 0x2a

/** The usual settings, as the firmware's `Pointer::new`. */
const DEFAULTS: Omit<Pointer, 'wiring'> = { cpi: 800, swap_xy: false, invert_x: false, invert_y: false, scroll: false, scroll_counts: 40 }

/** A pointer with the usual settings. */
export const newPointer = (wiring: Pointer['wiring']): Pointer => ({ wiring, ...DEFAULTS })

/** The four pins of a trackball's sensor, or null for a pointer that is not a trackball. */
export const sensorOf = (pointer: Pointer): SensorWiring | null => ('Pmw33xx' in pointer.wiring ? pointer.wiring.Pmw33xx : null)

export const isTrackball = (pointer: Pointer) => 'Pmw33xx' in pointer.wiring
export const isTrackpad = (pointer: Pointer) => 'Cirque' in pointer.wiring

/** The pins a pointer uses. */
export function pointerPins(pointer: Pointer): Pin[] {
  if ('Pmw33xx' in pointer.wiring) return Object.values(pointer.wiring.Pmw33xx)
  return [pointer.wiring.Cirque.sda, pointer.wiring.Cirque.scl]
}

/** A trackball as keyboard files from before the list wrote it: one per board, or none. */
export function fromPointing(config: PointingConfig): Pointer[] {
  const { sensor, ...settings } = config
  return sensor ? [{ wiring: { Pmw33xx: sensor }, ...settings }] : []
}

/**
 * `pointers` with a trackpad added for each Cirque a search found that the
 * list does not have yet, as far as the list has room.
 */
export function withFoundTrackpads(pointers: Pointer[], found: FoundSensor[]): Pointer[] {
  const known = (sda: Pin, scl: Pin) => pointers.some((pointer) => 'Cirque' in pointer.wiring && pointer.wiring.Cirque.sda === sda && pointer.wiring.Cirque.scl === scl)
  const added = found.filter((sensor) => sensor.address === CIRQUE_ADDRESS && !known(sensor.sda, sensor.scl)).map((sensor) => newPointer({ Cirque: { sda: sensor.sda, scl: sensor.scl } }))
  return [...pointers, ...added].slice(0, MAX_POINTERS)
}
