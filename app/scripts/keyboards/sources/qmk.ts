// QMK's keyboards, and Vial's, whose fork of QMK keeps its files: a
// keyboard's keyboard.json and info.json files, down its folders, read as
// wiring. And QMK's converters, which say which RP2040 pin is at each place of
// a Pro Micro's or Elite-C's socket.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BOARDS, type Board } from '../../../src/lib/boards.ts'
import type { Controller, Keyboard, Source } from './keyboard.ts'
import { renamePins, type Pins, type Wiring } from './wiring.ts'

/** A key of a QMK layout, as QMK's data/schemas/keyboard.jsonschema has it: where it sits, in key widths. */
interface QmkLayoutKey {
  matrix: [number, number]
  x: number
  y: number
}
interface QmkEncoder {
  pin_a: string
  pin_b: string
}
/** The parts of a QMK keyboard.json read here: assertQmkKeyboardJson checks each of them. */
export interface QmkKeyboardJson {
  keyboard_name?: string
  development_board?: string
  processor?: string
  diode_direction?: 'COL2ROW' | 'ROW2COL'
  matrix_pins: Pins
  encoder?: { rotary?: QmkEncoder[] }
  split?: { enabled?: boolean; matrix_pins?: { right?: Pins }; encoder?: { right?: { rotary?: QmkEncoder[] } } }
  layouts: Record<string, { layout: QmkLayoutKey[] }>
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const fail = (message: string): never => {
  throw new Error(message)
}

/** Objects merged key by key; anything else from `over` replaces what `under` had. */
export function deepMerge(under: unknown, over: unknown): unknown {
  if (!isObject(under) || !isObject(over)) return over
  const merged = { ...under }
  for (const [key, value] of Object.entries(over)) merged[key] = key in under ? deepMerge(under[key], value) : value
  return merged
}

/** JSON with the `// …` comments QMK allows in it taken out; not inside strings, where a URL has `//` too. */
export function stripJsonComments(text: string): string {
  let kept = ''
  let inString = false
  for (let at = 0; at < text.length; at++) {
    const char = text[at]
    if (inString) {
      kept += char
      if (char === '\\') kept += text[++at] ?? ''
      else if (char === '"') inString = false
    } else if (char === '"') {
      inString = true
      kept += char
    } else if (char === '/' && text[at + 1] === '/') {
      while (at < text.length && text[at] !== '\n') at++
      kept += '\n'
    } else kept += char
  }
  return kept
}

function readQmkJson(file: string): unknown {
  return existsSync(file) ? JSON.parse(stripJsonComments(readFileSync(file, 'utf8'))) : undefined
}

/** The folders of a keyboard, from the top one down: crkbd, crkbd/rev1. */
const folderAndParents = (folder: string) => folder.split('/').map((_, depth, parts) => parts.slice(0, depth + 1).join('/'))

/** A keyboard's data as QMK sees it: the files of every folder down to its own, the deepest winning. */
export function readQmkKeyboardJson(qmk: string, folder: string): unknown {
  let data: unknown = {}
  for (const dir of folderAndParents(folder)) {
    for (const file of ['info.json', 'keyboard.json']) {
      const found = readQmkJson(join(qmk, 'keyboards', dir, file))
      if (found) data = deepMerge(data, found)
    }
  }
  return data
}

const isString = (value: unknown): value is string => typeof value === 'string'
const isNumber = (value: unknown): value is number => typeof value === 'number'
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean'

/** A check that also lets the value be missing. */
const optional =
  <T>(ok: (value: unknown) => value is T) =>
  (value: unknown): value is T | undefined =>
    value === undefined || ok(value)

/** A pin, or null where QMK has none. */
const isPinOrNone = (value: unknown): value is string | null => value === null || isString(value)
const isPinList = (value: unknown): value is (string | null)[] => Array.isArray(value) && value.every(isPinOrNone)

function isQmkPins(value: unknown): value is Pins {
  if (!isObject(value)) return false
  if (value.direct === undefined) return isPinList(value.rows) && isPinList(value.cols)
  if (!Array.isArray(value.direct)) return false
  return value.direct.every(isPinList)
}

function isQmkEncoders(value: unknown): value is QmkEncoder[] {
  if (!Array.isArray(value)) return false
  return value.every((knob) => isObject(knob) && isString(knob.pin_a) && isString(knob.pin_b))
}

function isQmkLayoutKey(value: unknown): value is QmkLayoutKey {
  if (!isObject(value) || !Array.isArray(value.matrix)) return false
  const [row, col] = value.matrix
  return value.matrix.length === 2 && Number.isInteger(row) && Number.isInteger(col) && isNumber(value.x) && isNumber(value.y)
}

/** Fails, naming the folder and where in its QMK data, unless the value is as `ok` says. */
function assertField<T>(folder: string, path: string, value: unknown, ok: (value: unknown) => value is T): asserts value is T {
  if (!ok(value)) throw new Error(`${folder}: QMK's ${path} is not as this script reads it`)
}

/** Fails unless every field QmkKeyboardJson names is in the data as QmkKeyboardJson has it. */
export function assertQmkKeyboardJson(folder: string, data: unknown): asserts data is QmkKeyboardJson {
  assertField(folder, 'data', data, isObject)
  assertField(folder, 'keyboard_name', data.keyboard_name, optional(isString))
  assertField(folder, 'development_board', data.development_board, optional(isString))
  assertField(folder, 'processor', data.processor, optional(isString))
  assertField(folder, 'diode_direction', data.diode_direction, optional((value) => value === 'COL2ROW' || value === 'ROW2COL'))
  assertField(folder, 'matrix_pins', data.matrix_pins, isQmkPins)

  const encoder = data.encoder ?? {}
  assertField(folder, 'encoder', encoder, isObject)
  assertField(folder, 'encoder.rotary', encoder.rotary, optional(isQmkEncoders))

  const split = data.split ?? {}
  assertField(folder, 'split', split, isObject)
  assertField(folder, 'split.enabled', split.enabled, optional(isBoolean))
  const splitPins = split.matrix_pins ?? {}
  assertField(folder, 'split.matrix_pins', splitPins, isObject)
  assertField(folder, 'split.matrix_pins.right', splitPins.right, optional(isQmkPins))
  const splitEncoder = split.encoder ?? {}
  assertField(folder, 'split.encoder', splitEncoder, isObject)
  const rightEncoder = splitEncoder.right ?? {}
  assertField(folder, 'split.encoder.right', rightEncoder, isObject)
  assertField(folder, 'split.encoder.right.rotary', rightEncoder.rotary, optional(isQmkEncoders))

  assertField(folder, 'layouts', data.layouts, isObject)
  for (const [name, layout] of Object.entries(data.layouts)) {
    assertField(folder, `layouts.${name}`, layout, isObject)
    assertField(folder, `layouts.${name}.layout`, layout.layout, Array.isArray)
    layout.layout.forEach((key, at) => assertField(folder, `layouts.${name}.layout[${at}]`, key, isQmkLayoutKey))
  }
}

/** How many rows and columns QMK's matrix has, both halves together. */
export function matrixSize(keyboard: QmkKeyboardJson): { rows: number; cols: number } {
  const pins = keyboard.matrix_pins
  const halves = keyboard.split?.enabled ? 2 : 1
  return pins.direct ? { rows: pins.direct.length * halves, cols: pins.direct[0].length } : { rows: pins.rows.length * halves, cols: pins.cols.length }
}

/**
 * A QMK keyboard's wiring. Each layout's rows are QMK's matrix rows, each
 * from the left by where its keys sit; in a split, the right half's matrix
 * rows come after the left's.
 */
export function wiringFromQmk(folder: string, keyboard: QmkKeyboardJson): Wiring {
  const split = !!keyboard.split?.enabled
  const sides = split ? [0, 1] : [0]
  const pins = [keyboard.matrix_pins, keyboard.split?.matrix_pins?.right ?? keyboard.matrix_pins]
  const knobs = [keyboard.encoder?.rotary, keyboard.split?.encoder?.right?.rotary ?? keyboard.encoder?.rotary]
  const height = matrixSize(keyboard).rows / (split ? 2 : 1)
  const halves = sides.map((side) => {
    const half: Wiring['halves'][number] = {
      pins: pins[side],
      knobs: (knobs[side] ?? []).map((knob) => [knob.pin_a, knob.pin_b]),
    }
    if (!pins[side].direct) {
      if (keyboard.diode_direction !== 'COL2ROW' && keyboard.diode_direction !== 'ROW2COL') {
        throw new Error(`${folder}: missing or unsupported diode_direction`)
      }
      half.diodes = keyboard.diode_direction === 'ROW2COL' ? 'Row2Col' : 'Col2Row'
    }
    return half
  })
  const layouts = Object.entries(keyboard.layouts).map(([name, { layout: keys }]) => ({
    name,
    halves: sides.map((side) => {
      const rows: [number, number][][] = []
      const mine = keys.filter((key) => Math.floor(key.matrix[0] / height) === side).sort((a, b) => a.x - b.x)
      for (const { matrix } of mine) {
        const row = matrix[0] % height
        ;(rows[row] ??= []).push([row, matrix[1]])
      }
      return rows.filter(Boolean)
    }),
  }))
  return { name: keyboard.keyboard_name || folder.split('/').pop() || folder, halves, layouts }
}

/** QMK's tree, or Vial's fork of it: its keyboards, read as wiring, and its converters. */
export class QmkSource implements Source {
  #converters: ConverterFiles[] | undefined

  /** The tree's folder. */
  readonly dir: string

  constructor(dir: string) {
    this.dir = dir
  }

  /** A keyboard from the files of its folder, checked, its pins named by their places where it has a socket. */
  read(keyboard: Keyboard): Wiring {
    const qmk = readQmkKeyboardJson(this.dir, keyboard.folder)
    assertQmkKeyboardJson(keyboard.folder, qmk)
    assertListedSocket(keyboard, qmk)
    return renamePins(wiringFromQmk(keyboard.folder, qmk), this.#pinRenamer(keyboard))
  }

  /** The RP2040 controllers that fit a Pro Micro's or Elite-C's socket, from the converters. */
  controllers(): Controller[] {
    return controllersFromConverters(this.#converterFiles())
  }

  /** The converters' files, read the first time they are needed. */
  #converterFiles(): ConverterFiles[] {
    this.#converters ??= readConverterFiles(this.dir)
    return this.#converters
  }

  /** How a keyboard's pins are named in keyboards.json, from QMK's names for them. */
  #pinRenamer({ folder, socket }: Keyboard): (pin: string) => string {
    if (socket === 'promicro' || socket === 'elite_c') {
      // An Elite-C's converter has every pad a Pro Micro's has, and the bottom row too.
      const elite = this.#converterFiles().find((each) => each.folder === 'elite_c_to_rp2040_ce')?.defs
      const places = socketPlaceByQmkPin(elite ?? fail('no elite_c_to_rp2040_ce converter'))
      return (pin) => places.get(pin) ?? fail(`${folder}: pad ${pin} is not on a ${socket} socket`)
    }
    if (socket === 'zero' || socket === 'pico' || socket === 'xiao') {
      const board = BOARDS.find((each) => each.socket === socket && each.mcu === 'Rp2040') ?? fail(`no board of src/lib/boards.ts has the ${socket} socket`)
      const places = socketPlaceByChipPin(board)
      return (pin) => places.get(Number(/^GP(\d+)$/.exec(pin)?.[1])) ?? fail(`${folder}: ${pin} is on no pad of the ${board.name}`)
    }
    return (pin) => pin
  }
}

/** Fails where QMK says the keyboard's chip is somewhere other than where it is listed. */
export function assertListedSocket({ folder, socket }: Keyboard, keyboard: QmkKeyboardJson): void {
  const board = keyboard.development_board
  if ((board === 'promicro' || board === 'elite_c') && board !== socket) {
    fail(`${folder}: QMK puts it in a ${board} socket, not ${socket}`)
  }
  if (socket === 'onboard' && keyboard.processor !== 'RP2040') {
    fail(`${folder}: its chip is ${keyboard.processor ?? 'not named'}, not an RP2040 JMK runs on`)
  }
}

// --- Converters -------------------------------------------------------------------

/** A pad of a converter's pin file: QMK's name for it, its place in the socket, and the chip pin on it. */
export interface ConverterPad {
  name: string
  place: string
  pin?: number
}

/**
 * The pads of a QMK converter's _pin_defs.h, in their places: a pad is a
 * line under "Left side", "Right side" or "Bottom row", either a pin
 * (`#define D3 0U`) or a pad without one (`//      GND`).
 */
export function parseConverterPads(defs: string): ConverterPad[] {
  const pads: ConverterPad[] = []
  let edge: string | undefined
  let count = 0
  for (const line of defs.split('\n')) {
    const heading = /^\/\/ (\S.*)$/.exec(line)?.[1]
    if (heading) {
      edge = /^Left side/.test(heading) ? 'L' : /^Right side/.test(heading) ? 'R' : /^Bottom row/.test(heading) ? 'B' : undefined
      count = 0
      continue
    }
    if (!edge) continue
    const pin = /^#define (\w+) (\d+)U\b/.exec(line)
    const other = /^\/\/\s{2,}(\S+)/.exec(line)
    if (pin) pads.push({ name: pin[1], place: `${edge}${++count}`, pin: Number(pin[2]) })
    else if (other) pads.push({ name: other[1], place: `${edge}${++count}` })
  }
  return pads
}

/** A converter's folder, and its files that are there: the chip, its pins, or the converter it stands for. */
export interface ConverterFiles {
  folder: string
  mk?: string
  pre?: string
  defs?: string
}

/** The controllers of the converters with an RP2040. */
export function controllersFromConverters(converters: ConverterFiles[]): Controller[] {
  const controllers = new Map<string, Controller>()
  const byFolder = new Map<string, Controller>()
  const nameOf = (folder: string) => folder.replace(/^(promicro|elite_c)_to_/, '')
  for (const { folder, mk, defs } of converters) {
    if (!mk || !/^MCU\s*:?=\s*RP2040\s*$/m.test(mk) || !defs) continue
    const socket = folder.startsWith('elite_c_') ? 'elite_c' : 'promicro'
    const pins = Object.fromEntries(parseConverterPads(defs).flatMap((pad) => (pad.pin === undefined ? [] : [[pad.place, pad.pin]])))
    const key = socket + JSON.stringify(Object.entries(pins).sort())
    const controller = controllers.get(key) ?? { socket, names: [], pins }
    controller.names.push(nameOf(folder))
    controllers.set(key, controller)
    byFolder.set(folder, controller)
  }
  // A converter that only stands for another: CONVERTER:=platforms/chibios/converters/promicro_to_rp2040_ce
  for (const { folder, pre } of converters) {
    const target = pre && /CONVERTER\s*:?=\s*\S*\/(\w+)\s*$/m.exec(pre)?.[1]
    const controller = target && byFolder.get(target)
    if (controller && !controller.names.includes(nameOf(folder))) controller.names.push(nameOf(folder))
  }
  return [...controllers.values()].map((controller) => ({ ...controller, names: controller.names.sort() }))
}

/** A file's text, or nothing where the converter has no such file. */
const readFileIfExists = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined)

function readConverterFiles(qmk: string): ConverterFiles[] {
  const dir = join(qmk, 'platforms', 'chibios', 'converters')
  return readdirSync(dir)
    .filter((folder) => /^(promicro|elite_c)_to_/.test(folder))
    .map((folder) => ({
      folder,
      mk: readFileIfExists(join(dir, folder, 'converter.mk')),
      pre: readFileIfExists(join(dir, folder, 'pre_converter.mk')),
      defs: readFileIfExists(join(dir, folder, '_pin_defs.h')),
    }))
}

/** The place of each pad by QMK's name for it (D3 is L1), from a converter of an Elite-C's shape: it has every pad a Pro Micro has. */
export function socketPlaceByQmkPin(defs: string): Map<string, string> {
  return new Map(parseConverterPads(defs).flatMap((pad) => (pad.pin === undefined ? [] : [[pad.name, pad.place] as const])))
}


/** The place of each chip pin on a board of the app's: L1 for the first pad down its left edge. */
export function socketPlaceByChipPin(board: Board): Map<number, string> {
  const places = new Map<number, string>()
  for (const [edge, pads] of [['L', board.left], ['R', board.right], ['B', board.bottom ?? []]] as const) {
    pads.forEach((pad, at) => pad.pin !== undefined && places.set(pad.pin, `${edge}${at + 1}`))
  }
  return places
}
