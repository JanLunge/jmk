// Keyboards the app knows by their wiring: when the keys the user pressed
// join the same pins as a known keyboard's, the app can say which keyboard
// it is. The list is src/lib/keyboards.json: each keyboard first taken by
// scripts/keyboards/import.ts from QMK (github.com/qmk/qmk_firmware) or ZMK
// (github.com/zmkfirmware/zmk), as its `source` says, then corrected by hand.

import { boardsFor } from './boards'
import type { KeySignature } from './infer'
import type { KeyGeometry, Mcu, Pin } from './protocol'
import data from './keyboards.json'

export interface ShapeKey {
  x: number
  y: number
  r?: number
  key?: string
  cell?: [row: number, column: number]
  thumb?: number
}

/** A hand-drawn shape embedded directly on a keyboard entry in keyboards.json. */
export interface InlineShape {
  about: string
  /** How its keys get what they do: by the names of keys, or as an ergonomic hand's letters and thumb keys. */
  keymap: 'named' | 'ergo'
  /** The names of the layers above the first. */
  layers: string[]
  /** keymap "named": what each key does on the layer Fn brings up, by key name. */
  fn?: Record<string, string>
  /** keymap "named": keys that are other keys on a Mac. */
  mac?: Record<string, string>
  /** keymap "ergo": the hand its letters and thumb keys are those of. */
  hand?: { rows: number; columns: number; thumbs: number; flat?: boolean }
  /** Each half's keys row by row, as they are pressed; and where they sit when nothing is lower or turned, if not like that already. */
  halves: { rows: ShapeKey[][]; straight?: [x: number, y: number][][] }[]
}

/** A shared shape id (from lib/suggest.ts or lib/shapes.json) or an inline hand-drawn shape. */
export type Shape = string | InlineShape

export interface KnownKeyboard {
  id: string
  name: string
  /**
   * The socket for its controller, its pins named by their place in it
   * ("promicro", "elite_c", "zero", "pico", "xiao"); or "onboard", the chip
   * on the keyboard's own board, its pins named as the chip names them.
   */
  socket: string
  halves: {
    /**
     * Which way the matrix diodes conduct: omitted for keys with a pin of their own.
     * For "Both" (a duplex matrix), each key is listed in [driven, sensed] order.
     */
    diodes?: 'Col2Row' | 'Row2Col' | 'Both'
    /** Each key's pins, row by row. */
    rows: string[][][]
    /** The two pins of each rotary knob the keyboard can have. */
    knobs?: string[][]
  }[]
  /** The usual shape it is drawn as: the id of a suggestion of lib/suggest.ts, or an inline shape with its rows. */
  shape?: Shape
  /** Whether a person has checked its rows and shape. */
  reviewed: boolean
}

/** A controller of a Pro Micro's or Elite-C's shape with an RP2040, as QMK's converters have it. */
export interface Controller {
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
  /** The keyboards it is for: those with this socket, or "onboard" for those with the chip on their own board. */
  socket: string
  pins: Map<Pin, string>
}

/** A Pro Micro fits an Elite-C's socket, and the other way round: the Elite-C only has pads along the bottom too. */
const SAME_SOCKET: Record<string, string> = { elite_c: 'promicro' }
const socketOf = (socket: string) => SAME_SOCKET[socket] ?? socket
const fits = (naming: Naming, keyboard: KnownKeyboard) => socketOf(naming.socket) === socketOf(keyboard.socket)

/**
 * Every way a keyboard's data can name this chip's pins: by their place in
 * a socket, once for each controller with this chip that fits one (QMK's
 * converters, and the app's own boards), and by the chip's own names.
 */
function namings(mcu: Mcu, controllers = CONTROLLERS): Naming[] {
  const all: Naming[] = []
  const add = (socket: string, pins: Map<Pin, string>) => {
    const same = (each: Naming) => each.socket === socket && each.pins.size === pins.size && [...pins].every(([pin, name]) => each.pins.get(pin) === name)
    if (pins.size && !all.some(same)) all.push({ socket, pins })
  }
  for (const controller of mcu === 'Rp2040' || mcu === 'Simulated' ? controllers : []) {
    add(controller.socket, new Map(Object.entries(controller.pins).map(([place, pin]) => [pin, place])))
  }
  for (const board of boardsFor(mcu).filter((each) => each.socket)) {
    const pins = new Map<Pin, string>()
    for (const [edge, pads] of [['L', board.left], ['R', board.right], ['B', board.bottom ?? []]] as const) {
      pads.forEach((pad, at) => pad.pin !== undefined && pins.set(pad.pin, `${edge}${at + 1}`))
    }
    add(board.socket!, pins)
  }
  if (mcu === 'Rp2040' || mcu === 'Simulated') add('onboard', new Map([...Array(30).keys()].map((pin) => [pin, `GP${pin}`])))
  // P0.n is pin n, P1.n is pin 32 + n.
  if (mcu === 'Nrf52840' || mcu === 'Simulated') add('onboard', new Map([...Array(48).keys()].map((pin) => [pin, `P${pin >> 5}.${String(pin & 0b11111).padStart(2, '0')}`])))
  return all
}

/**
 * A key as a string of its pins in driven→sensed order (or the single pin
 * for a direct key): Col2Row drives the row (`pins[0]`), Row2Col drives the
 * column (`pins[1]`), and Both (duplex) stores `[driven, sensed]` directly.
 */
const keyId = (pins: string[], diodes?: 'Col2Row' | 'Row2Col' | 'Both') => {
  if (pins.length === 1) return pins[0]
  const [a, b] = pins
  return diodes === 'Row2Col' ? `${b}>${a}` : `${a}>${b}`
}

function idOf(key: KeySignature, names: Map<Pin, string>): string | undefined {
  if (key.kind !== 'link') return names.get(key.pin)
  if (!key.diode) return undefined
  const driven = names.get(key.driven)
  const sensed = names.get(key.sensed)
  return driven !== undefined && sensed !== undefined ? `${driven}>${sensed}` : undefined
}

export interface Match {
  keyboard: KnownKeyboard
  /** For each half the user pressed, in order, the keyboard's half it is. */
  halves: number[]
  /** Keys the keyboard has that were not pressed. */
  missing: number
  /**
   * For each half pressed, how the chip's pins are named on it: which
   * controller is in its socket, as far as its keys show. Each half has its
   * own, as the two can have different controllers.
   */
  pins: Map<Pin, string>[]
  /**
   * The keys pressed leave one place for every key of each half that has
   * keys pressed, and one side for each half: every controller they fit
   * puts its keys on the same chip pins. Until then the keys not pressed
   * cannot be filled in. A half with no keys pressed says nothing yet.
   */
  settled: boolean
}

/** Each way the halves pressed can be the keyboard's: a list of distinct halves, one for each half pressed. */
function ordersOf(pressed: number, halves: number): number[][] {
  if (pressed === 0) return [[]]
  return ordersOf(pressed - 1, halves).flatMap((order) => [...Array(halves).keys()].filter((half) => !order.includes(half)).map((half) => [...order, half]))
}

/** Precomputed comma-terminated prefix string for a half's keys in press order. */
const halfPrefix = (half: KnownKeyboard['halves'][number]) => half.rows.flat().map((pins) => `${keyId(pins, half.diodes)},`).join('')

const prefixCache = new WeakMap<KnownKeyboard, { prefixes: string[]; total: number }>()
function compiledOf(keyboard: KnownKeyboard) {
  let entry = prefixCache.get(keyboard)
  if (!entry) {
    entry = {
      prefixes: keyboard.halves.map(halfPrefix),
      total: keyboard.halves.reduce((sum, half) => sum + half.rows.flat().length, 0),
    }
    prefixCache.set(keyboard, entry)
  }
  return entry
}

/** Formats a half's pressed keys as a comma-terminated prefix string for `names`, or undefined if any pin is unmapped. */
function pressedPrefix(keys: KeySignature[], names: Map<Pin, string>): string | undefined {
  let out = ''
  for (const key of keys) {
    const id = idOf(key, names)
    if (id === undefined) return undefined
    out += `${id},`
  }
  return out
}

/**
 * The known keyboards whose keys begin with every key pressed so far (in
 * row-by-row, left-to-right order), the fewest keys left over first. Each
 * half has to be one of the keyboard's halves; which one does not matter,
 * since either may be set up first. A half not pressed yet, or not plugged
 * in yet, can be left out.
 */
export function matchKnown(
  pressed: KeySignature[][],
  /** The chip of each half pressed, or one for all of them. */
  mcu: Mcu | Mcu[],
  catalog: { keyboards: KnownKeyboard[]; controllers: Controller[] } = { keyboards: KNOWN, controllers: CONTROLLERS },
): Match[] {
  const pressedCount = pressed.reduce((sum, keys) => sum + keys.length, 0)
  if (pressedCount === 0) return []
  // One list of namings for each chip, so that halves with the same chip share its namings.
  const byChip = new Map<Mcu, Naming[]>()
  const waysOf = (chip: Mcu) => byChip.get(chip) ?? byChip.set(chip, namings(chip, catalog.controllers)).get(chip)!
  const chips = pressed.map((_, at) => (Array.isArray(mcu) ? mcu[at] : mcu))
  const matches: Match[] = []
  for (const keyboard of catalog.keyboards) {
    if (keyboard.halves.length < pressed.length) continue
    const { prefixes, total } = compiledOf(keyboard)
    /** For each pressed half, the controllers of its chip that fit the keyboard's socket. */
    const fitting = chips.map((chip) => waysOf(chip).filter((way) => fits(way, keyboard)))
    /** Each pressed half's keys as named by each controller that fits. */
    const queries = pressed.map((keys, at) => fitting[at].map((way) => pressedPrefix(keys, way.pins)))
    /** Where every key of a keyboard's half is, on the chip, with a controller: so that two controllers that agree on them are one. */
    const placeOf = (index: number, way: Naming) => {
      const pinOf = new Map([...way.pins].map(([pin, name]) => [name, pin]))
      return JSON.stringify(keyboard.halves[index].rows.flat().map((names) => names.map((name) => pinOf.get(name))))
    }
    /** Each way the keys fit: an order of the halves, with the controllers each half's keys fit, by index in `fitting`. */
    const found: { order: number[]; ways: number[][] }[] = []
    for (const order of ordersOf(pressed.length, keyboard.halves.length)) {
      const ways = queries.map((byWay, at) => [...byWay.keys()].filter((way) => byWay[way] !== undefined && prefixes[order[at]].startsWith(byWay[way]!)))
      if (ways.every((each) => each.length)) found.push({ order, ways })
    }
    if (!found.length) continue
    const [first] = found
    // The same controller in both halves where that fits, as is usual; the first that fits each half where not.
    const shared = first.ways[0].map((way) => fitting[0][way]).find((way) => first.ways.every((ways, at) => ways.some((each) => fitting[at][each] === way)))
    const settled =
      found.length === 1 &&
      first.ways.every((ways, at) => !pressed[at].length || new Set(ways.map((way) => placeOf(first.order[at], fitting[at][way]))).size === 1)
    matches.push({
      keyboard,
      halves: first.order,
      missing: total - pressedCount,
      pins: first.ways.map((ways, at) => (shared && ways.some((each) => fitting[at][each] === shared) ? shared : fitting[at][ways[0]]).pins),
      settled,
    })
  }
  return matches.sort((a, b) => a.missing - b.missing)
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
  const { keyboard } = match
  const counts = keyboard.halves.map((half) => half.rows.flat().length)
  if (shape.length !== counts.reduce((sum, count) => sum + count, 0)) return undefined
  const lit: number[] = []
  for (const [side, presses] of pressed.entries()) {
    const index = match.halves[side]
    const start = counts.slice(0, index).reduce((sum, count) => sum + count, 0)
    const half = keyboard.halves[index]
    const order = half.rows.flat().map((pins) => keyId(pins, half.diodes))
    for (const key of presses) lit.push(start + order.indexOf(idOf(key, match.pins[side]) ?? ''))
  }
  return { layout: shape, lit }
}

/**
 * Every key of the keyboard, for each half pressed, in the keyboard's order,
 * as if each had been pressed: for a keyboard the user said is theirs, so
 * the rest need not be. Matrix diode direction comes from the keyboard's
 * data (`diodes`); direct keys keep whether the pressed ones tie to ground
 * or supply. Undefined if a pin has no name on the controller found, or
 * nothing was pressed at all.
 */
export function knownKeys(match: Match, pressed: KeySignature[][]): KeySignature[][] | undefined {
  const flat = pressed.flat()
  if (!flat.length) return undefined
  const directSample = flat.find((key) => key.kind !== 'link')
  const directKind = directSample?.kind === 'supply' ? 'supply' : 'ground'
  const result: KeySignature[][] = []
  for (const at of pressed.keys()) {
    const half = match.keyboard.halves[match.halves[at]]
    const pinOf = new Map([...match.pins[at]].map(([pin, name]) => [name, pin]))
    const rowsDriven = half.diodes !== 'Row2Col'
    const signatures: KeySignature[] = []
    for (const pins of half.rows.flat()) {
      const [a, b] = pins.map((name) => pinOf.get(name))
      if (a === undefined || (pins.length === 2 && b === undefined)) return undefined
      if (b === undefined) signatures.push({ kind: directKind, pin: a })
      else signatures.push({ kind: 'link', driven: rowsDriven ? a : b, sensed: rowsDriven ? b : a, diode: true })
    }
    result.push(signatures)
  }
  return result
}

/** The result of confirming a matched keyboard across the connected halves. */
export interface ConfirmedMatch {
  /** Confirmed match normalized so `halves` is in left-to-right order (`[0, 1]` for a split). */
  match: Match
  /** Connected half IDs reordered left-first (`order[0]` is the left half). */
  order: string[]
  /** Every key of the keyboard, keyed by connected half ID. */
  keysByHalf: Map<string, KeySignature[]>
}

/**
 * Resolves a settled `match` onto the currently connected `halves` (in their
 * current wizard order). When the right half of a split was pressed first
 * (`match.halves` is `[1, 0]`), `order` puts the left half first and
 * `match.halves` is normalized to `[0, 1]` so layout and keymap match the
 * physical sides. Returns undefined if the match is not settled, does not
 * match the number of connected halves, a half has no key pressed (its
 * wiring and controller are not seen yet), or it cannot be mapped to chip pins.
 */
export function applyKnownMatch(match: Match, halves: { id: string; keys: KeySignature[] }[]): ConfirmedMatch | undefined {
  if (!match.settled || halves.length !== match.keyboard.halves.length || halves.some((half) => !half.keys.length)) return undefined
  const keys = knownKeys(match, halves.map((half) => half.keys))
  if (!keys) return undefined
  const keysByHalf = new Map(halves.map((half, at) => [half.id, keys[at]]))
  if (halves.length === 2 && match.halves[1] === 0) {
    return {
      match: { ...match, halves: [0, 1], pins: [match.pins[1], match.pins[0]] },
      order: [halves[1].id, halves[0].id],
      keysByHalf,
    }
  }
  return {
    match,
    order: halves.map((half) => half.id),
    keysByHalf,
  }
}

/** Flips a confirmed split match's half order when the user swaps sides. */
export function swapConfirmedMatch(match: Match): Match {
  return match.halves.length === 2 ? { ...match, halves: [match.halves[1], match.halves[0]], pins: [match.pins[1], match.pins[0]] } : match
}
