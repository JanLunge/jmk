// Keyboards the app knows by their wiring: when the keys the user pressed
// join the same pins as a known keyboard's, the app can say which keyboard
// it is. The list is src/lib/keyboards.json: each keyboard first taken by
// scripts/keyboards.ts from QMK (github.com/qmk/qmk_firmware) or ZMK
// (github.com/zmkfirmware/zmk), as its `source` says, then corrected by hand.

import { boardsFor } from './boards'
import type { KeySignature } from './infer'
import type { KeyGeometry, Mcu, Pin } from './protocol'
import data from './keyboards.json'

export interface KnownKeyboard {
  id: string
  name: string
  /**
   * The socket for its controller, its pins named by their place in it
   * ("promicro", "elite_c", "zero", "pico"). None where the chip is on the
   * keyboard's own board: its pins are named as the chip names them.
   */
  socket?: string
  halves: {
    /** Each key's pins, row by row. */
    rows: string[][][]
    /** The two pins of each rotary knob the keyboard can have. */
    knobs?: string[][]
  }[]
  /** The usual shape it is drawn as: the id of a suggestion of lib/suggest.ts with its rows. */
  shape?: string
}

/** A controller of a Pro Micro's or Elite-C's shape with an RP2040, as QMK's converters have it. */
interface Controller {
  socket: string
  /** QMK's names for it: controllers with the same pins in the same places are one. */
  names: string[]
  /** The chip's pin at each place of the socket. */
  pins: Record<string, number>
}

export const KNOWN = (data as unknown as { keyboards: KnownKeyboard[] }).keyboards
const CONTROLLERS = (data as unknown as { controllers: Controller[] }).controllers

/** One way to name a chip's pins as a keyboard's data does. */
export interface Naming {
  /** The keyboards it is for: those with this socket; none for those with the chip on their own board. */
  socket?: string
  pins: Map<Pin, string>
}

/** A Pro Micro fits an Elite-C's socket, and the other way round: the Elite-C only has pads along the bottom too. */
const SAME_SOCKET: Record<string, string> = { elite_c: 'promicro' }
const socketOf = (socket?: string) => (socket && SAME_SOCKET[socket]) ?? socket
const fits = (naming: Naming, keyboard: KnownKeyboard) => socketOf(naming.socket) === socketOf(keyboard.socket)

/**
 * Every way a keyboard's data can name this chip's pins: by their place in
 * a socket, once for each controller with this chip that fits one (QMK's
 * converters, and the app's own boards), and by the chip's own names.
 */
function namings(mcu: Mcu): Naming[] {
  const all: Naming[] = []
  const add = (socket: string | undefined, pins: Map<Pin, string>) => {
    const same = (each: Naming) => each.socket === socket && each.pins.size === pins.size && [...pins].every(([pin, name]) => each.pins.get(pin) === name)
    if (pins.size && !all.some(same)) all.push({ socket, pins })
  }
  for (const controller of mcu === 'Rp2040' || mcu === 'Simulated' ? CONTROLLERS : []) {
    add(controller.socket, new Map(Object.entries(controller.pins).map(([place, pin]) => [pin, place])))
  }
  for (const board of boardsFor(mcu).filter((each) => each.socket)) {
    const pins = new Map<Pin, string>()
    for (const [edge, pads] of [['L', board.left], ['R', board.right], ['B', board.bottom ?? []]] as const) {
      pads.forEach((pad, at) => pad.pin !== undefined && pins.set(pad.pin, `${edge}${at + 1}`))
    }
    add(board.socket!, pins)
  }
  if (mcu === 'Rp2040' || mcu === 'Simulated') add(undefined, new Map([...Array(30).keys()].map((pin) => [pin, `GP${pin}`])))
  // P0.n is pin n, P1.n is pin 32 + n.
  if (mcu === 'Nrf52840' || mcu === 'Simulated') add(undefined, new Map([...Array(48).keys()].map((pin) => [pin, `P${pin >> 5}.${String(pin & 0b11111).padStart(2, '0')}`])))
  return all
}

/** A key as a string of its pins, the same whichever way round they were found. */
const keyId = (pins: string[]) => [...pins].sort().join('+')

function idOf(key: KeySignature, names: Map<Pin, string>): string | undefined {
  const pins = key.kind === 'link' ? [key.driven, key.sensed] : [key.pin]
  const named = pins.map((pin) => names.get(pin))
  return named.every((name) => name !== undefined) ? keyId(named as string[]) : undefined
}

export interface Match {
  keyboard: KnownKeyboard
  /** For each half the user pressed, in order, the keyboard's half it is. */
  halves: number[]
  /** Keys the keyboard has that were not pressed. */
  missing: number
  /** Pressed keys that are where they come in the keyboard's order: its rows from the top, each from the left. */
  inOrder: number
  /** How the chip's pins are named on it: which controller is in its socket, as far as the keys show. */
  pins: Map<Pin, string>
  /**
   * The keys pressed leave one place for every key of the keyboard: each
   * controller they fit puts its keys on the same chip pins. Until then the
   * keys not pressed cannot be filled in.
   */
  settled: boolean
}

/** Each way the halves pressed can be the keyboard's: a list of distinct halves, one for each half pressed. */
function ordersOf(pressed: number, halves: number): number[][] {
  if (pressed === 0) return [[]]
  return ordersOf(pressed - 1, halves).flatMap((order) => [...Array(halves).keys()].filter((half) => !order.includes(half)).map((half) => [...order, half]))
}

/**
 * The known keyboards that have every key pressed, the likeliest first: the
 * most keys pressed in the keyboard's order, then the fewest keys left over.
 * Each half has to be one of the keyboard's halves; which one does not
 * matter, since either may be set up first. A half not pressed yet, or not
 * plugged in yet, can be left out.
 */
export function matchKnown(pressed: KeySignature[][], mcu: Mcu): Match[] {
  const ways = namings(mcu)
  const matches: Match[] = []
  for (const keyboard of KNOWN) {
    if (keyboard.halves.length < pressed.length) continue
    const halfIds = keyboard.halves.map((half) => half.rows.flat().map(keyId))
    const total = halfIds.reduce((sum, keys) => sum + keys.length, 0)
    let best: Match | undefined
    /** For each controller the keys fit, the chip pins of all the keyboard's keys. */
    const placed = new Set<string>()
    for (const { pins } of ways.filter((way) => fits(way, keyboard))) {
      const ids = pressed.map((keys) => keys.map((key) => idOf(key, pins)))
      for (const order of ordersOf(pressed.length, keyboard.halves.length)) {
        const fits = ids.every((keys, at) => keys.length === new Set(keys).size && keys.every((id) => id !== undefined && halfIds[order[at]].includes(id)))
        if (!fits) continue
        const pinOf = new Map([...pins].map(([pin, name]) => [name, pin]))
        placed.add(JSON.stringify(keyboard.halves.map((half) => half.rows.flat().map((names) => names.map((name) => pinOf.get(name))))))
        const missing = total - ids.reduce((sum, keys) => sum + keys.length, 0)
        const inOrder = ids.reduce((sum, keys, at) => sum + keys.filter((id, n) => halfIds[order[at]][n] === id).length, 0)
        if (!best || inOrder > best.inOrder || (inOrder === best.inOrder && missing < best.missing)) best = { keyboard, halves: order, missing, inOrder, pins, settled: true }
      }
    }
    if (best) matches.push({ ...best, settled: placed.size === 1 })
  }
  return matches.sort((a, b) => b.inOrder - a.inOrder || a.missing - b.missing)
}

/** A known keyboard drawn whole, with the keys pressed so far lit. */
export interface KnownPicture {
  layout: KeyGeometry[]
  /** Positions in `layout` of the keys pressed. */
  lit: number[]
}

/**
 * The whole keyboard drawn as `shape`, a shape for each of its keys in the
 * keyboard's order, half after half, with the pressed keys lit. Undefined
 * when the shape has another number of keys.
 */
export function knownPicture(match: Match, pressed: KeySignature[][], shape: KeyGeometry[]): KnownPicture | undefined {
  const { keyboard, pins: own } = match
  const counts = keyboard.halves.map((half) => half.rows.flat().length)
  if (shape.length !== counts.reduce((sum, count) => sum + count, 0)) return undefined
  const lit: number[] = []
  for (const [side, presses] of pressed.entries()) {
    const index = match.halves[side]
    const start = counts.slice(0, index).reduce((sum, count) => sum + count, 0)
    const order = keyboard.halves[index].rows.flat().map(keyId)
    for (const key of presses) lit.push(start + order.indexOf(idOf(key, own) ?? ''))
  }
  return { layout: shape, lit }
}

/**
 * Every key of the keyboard, for each half pressed, in the keyboard's order,
 * as if each had been pressed: for a keyboard the user said is theirs, so
 * the rest need not be. The keys pressed so far show which way round a
 * key's pins are and whether it has a diode. Undefined if a pin has no
 * name on the controller found, or nothing was pressed at all.
 */
export function knownKeys(match: Match, pressed: KeySignature[][]): KeySignature[][] | undefined {
  const pinOf = new Map([...match.pins].map(([pin, name]) => [name, pin]))
  const result: KeySignature[][] = []
  for (const at of pressed.keys()) {
    // A half's own keys say best how it is wired; a half not pressed yet is taken to be wired like the other.
    const sample = pressed[at][0] ?? pressed.flat()[0]
    if (!sample) return undefined
    const half = match.keyboard.halves[match.halves[at]]
    const keys = half.rows.flat()
    // The first pin of a key is its row: is that the pin that was driven?
    const rowsDriven = sample.kind === 'link' && keys.some((pins) => pinOf.get(pins[0]) === sample.driven)
    const signatures: KeySignature[] = []
    for (const pins of keys) {
      const [a, b] = pins.map((name) => pinOf.get(name))
      if (a === undefined || (pins.length === 2 && b === undefined)) return undefined
      if (b === undefined) signatures.push({ kind: sample.kind === 'supply' ? 'supply' : 'ground', pin: a })
      else signatures.push({ kind: 'link', driven: rowsDriven ? a : b, sensed: rowsDriven ? b : a, diode: sample.kind === 'link' ? sample.diode : true })
    }
    result.push(signatures)
  }
  return result
}
