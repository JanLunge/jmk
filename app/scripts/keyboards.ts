// Adds keyboards to src/lib/keyboards.json: for each, the pins each key
// joins, half by half and row by row, left to right: the order the wizard
// has the user press them in. Keyboards come from QMK, and from ZMK for
// those QMK does not have.
//
//   node scripts/keyboards.ts --qmk <path/to/qmk_firmware> [--zmk <path/to/zmk>]
//   node scripts/keyboards.ts --zmk <path/to/zmk>
//
// At least one of --qmk or --zmk must be provided; only the sources given
// are read.
//
// keyboards.json is the truth, corrected by hand: a keyboard's rows of keys
// where QMK's matrix rows are not them, a layout of QMK's that is wrong for
// the keyboard taken out, the usual shape it is drawn as (`shape`: one of
// lib/suggest.ts or lib/shapes.json with its rows). This script only gets a
// keyboard in to start from. A keyboard already there, any of its layouts,
// is left as it is; so are the controllers.
//
// A key is its pins: [row, column] for a matrix, [pin] for a key with a pin
// of its own. A keyboard with a socket for its controller names a pin by its
// place in the socket, so that it is found whatever controller is in it:
// L1, L2, … down the left edge from the USB end, R1, … down the right edge,
// B1, … along the bottom edge from the left, power and ground pads counted.
// `socket` says which socket: "promicro", "elite_c" (a Pro Micro's with pads
// along the bottom too), "zero" (an RP2040-Zero's), "pico" or "xiao". A keyboard
// with its chip on its own board has no socket, and names the chip's pins:
// GP0, … on an RP2040; P0.26, … on an nRF52840.
//
// With them, `controllers`: the RP2040's pin at each place of the socket,
// for each controller of a Pro Micro's or Elite-C's shape, from QMK's
// converters. The app's own boards (src/lib/boards.ts) add those QMK does
// not have, and those with other chips.
/// <reference types="node" />
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type { Board } from '../src/lib/boards'

/**
 * QMK keyboard folders to read: keyboards whose keys join pins, as JMK finds
 * them. Not those that read their keys through shift registers, as the
 * Elora and the Bad Wings do. Where the keyboard has its chip on a module
 * QMK does not say, which socket that is: QMK names the chip's pins.
 *
 * Not here yet: the Reviungs, whose matrix rows are not their rows of keys
 * at all.
 */
export const QMK_KEYBOARDS: { folder: string; socket?: Socket }[] = [
  // A Pro Micro's socket.
  { folder: 'crkbd/rev1' },
  { folder: 'ferris/sweep' },
  { folder: 'keebio/iris/rev2' },
  { folder: 'keebio/levinson/rev3' },
  { folder: 'keebio/nyquist/rev2' },
  { folder: 'lets_split/rev2' },
  { folder: 'lily58/rev1' },
  { folder: 'sofle/rev1' },
  // An Elite-C's socket.
  { folder: 'sofle/keyhive' },
  { folder: 'splitkb/aurora/corne/rev1' },
  { folder: 'splitkb/aurora/lily58/rev1' },
  { folder: 'splitkb/aurora/sofle_v2/rev1' },
  { folder: 'splitkb/aurora/sweep/rev1' },
  { folder: 'splitkb/kyria/rev3' },
  // "a RP2040 Zero based … split keyboard" (its readme).
  { folder: 'silakka54', socket: 'zero' },
  // Built on a Raspberry Pi Pico.
  { folder: 'beekeeb/piantor', socket: 'pico' },
  // "powered by two Seeed XIAO RP2040" (its readme); a XIAO nRF52840 fits too.
  { folder: 'janus', socket: 'xiao' },
  // An RP2040 on the keyboard's own board.
  { folder: 'cannonkeys/bastiontkl' },
  { folder: 'crkbd/rev4_1/standard' },
  { folder: 'keebio/iris/rev8' },
  { folder: 'keebio/nyquist/rev5' },
]

export type Socket = 'promicro' | 'elite_c' | 'zero' | 'pico' | 'xiao'
export type Diodes = 'Col2Row' | 'Row2Col' | 'Both'

type Pins = { rows: string[]; cols: string[]; direct?: undefined } | { direct: (string | null)[][]; rows?: undefined; cols?: undefined }
interface Rotary {
  pin_a: string
  pin_b: string
}
/** The parts of a QMK keyboard.json read here. */
export interface Qmk {
  keyboard_name: string
  development_board?: string
  processor?: string
  diode_direction?: 'COL2ROW' | 'ROW2COL'
  matrix_pins: Pins
  encoder?: { rotary?: Rotary[] }
  split?: { enabled?: boolean; matrix_pins?: { right?: Pins }; encoder?: { right?: { rotary?: Rotary[] } } }
  layouts: Record<string, { layout: { matrix: [number, number]; x: number }[] }>
}
export interface Half {
  /** Which way the matrix diodes conduct: omitted for keys with a pin of their own. */
  diodes?: Diodes
  rows: string[][][]
  knobs?: string[][]
}
export interface Entry {
  id: string
  name: string
  source: string
  /** None where the chip is on the keyboard's own board. */
  socket?: Socket
  halves: Half[]
  /** The usual shape it is drawn as. */
  shape?: string
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Objects merge key by key; anything else from `over` replaces what `under` had. */
export function merge(under: unknown, over: unknown): unknown {
  if (!isObject(under) || !isObject(over)) return over
  const merged = { ...under }
  for (const [key, value] of Object.entries(over)) merged[key] = key in under ? merge(under[key], value) : value
  return merged
}

/** JSON with the `// …` comments QMK allows in it taken out; not inside strings, where a URL has `//` too. */
export function withoutComments(text: string): string {
  let out = ''
  let inString = false
  for (let at = 0; at < text.length; at++) {
    const char = text[at]
    if (inString) {
      out += char
      if (char === '\\') out += text[++at] ?? ''
      else if (char === '"') inString = false
    } else if (char === '"') {
      inString = true
      out += char
    } else if (char === '/' && text[at + 1] === '/') {
      while (at < text.length && text[at] !== '\n') at++
      out += '\n'
    } else out += char
  }
  return out
}

function readJson(file: string): unknown {
  return existsSync(file) ? JSON.parse(withoutComments(readFileSync(file, 'utf8'))) : undefined
}

/** The folders of a keyboard, from the top one down: crkbd, crkbd/rev1. */
const foldersOf = (folder: string) => folder.split('/').map((_, depth, parts) => parts.slice(0, depth + 1).join('/'))

/** A keyboard's data as QMK sees it: the files of every folder down to its own, the deepest winning. */
export function loadQmk(qmk: string, folder: string): Qmk {
  let data: unknown = {}
  for (const dir of foldersOf(folder)) {
    for (const file of ['info.json', 'keyboard.json']) {
      const found = readJson(join(qmk, 'keyboards', dir, file))
      if (found) data = merge(data, found)
    }
  }
  if (!isObject(data) || !data.matrix_pins) throw new Error(`${folder}: no matrix_pins`)
  return data as unknown as Qmk
}

/** How many rows and columns QMK's matrix has, both halves together. */
export function matrixSize(keyboard: Qmk): { rows: number; cols: number } {
  const pins = keyboard.matrix_pins
  const halves = keyboard.split?.enabled ? 2 : 1
  return pins.direct ? { rows: pins.direct.length * halves, cols: pins.direct[0].length } : { rows: pins.rows.length * halves, cols: pins.cols.length }
}

/**
 * One entry per layout of a keyboard: QMK layouts that leave keys out are
 * the smaller builds of it. Its rows are QMK's matrix rows, each from the
 * left by where its keys sit. `place` turns QMK's name for a pin into this
 * file's.
 */
export function entriesOf(folder: string, keyboard: Qmk, socket: Socket | undefined, place: (pin: string) => string): Entry[] {
  const split = !!keyboard.split?.enabled
  const pins = [keyboard.matrix_pins, keyboard.split?.matrix_pins?.right ?? keyboard.matrix_pins]
  const knobs = [keyboard.encoder?.rotary, keyboard.split?.encoder?.right?.rotary ?? keyboard.encoder?.rotary]
  // In a split, each half has the rows of matrix_pins; the right half's come after the left's.
  const height = matrixSize(keyboard).rows / (split ? 2 : 1)
  const layouts = Object.entries(keyboard.layouts)
  return layouts.map(([name, { layout: keys }]) => {
    const halves = (split ? [0, 1] : [0]).map((side) => {
      const own = pins[side]
      const rows: string[][][] = []
      const mine = keys.filter((key) => Math.floor(key.matrix[0] / height) === side).sort((a, b) => a.x - b.x)
      for (const { matrix: at } of mine) {
        const [row, col] = [at[0] % height, at[1]]
        const key = own.direct ? [own.direct[row][col]] : [own.rows[row], own.cols[col]]
        if (key.some((pin) => !pin)) throw new Error(`${folder} ${name}: no pin for [${at}]`)
        ;(rows[row] ??= []).push((key as string[]).map(place))
      }
      const half: Half = { rows: rows.filter(Boolean) }
      if (!own.direct) {
        if (keyboard.diode_direction !== 'COL2ROW' && keyboard.diode_direction !== 'ROW2COL') {
          throw new Error(`${folder}: missing or unsupported diode_direction`)
        }
        half.diodes = keyboard.diode_direction === 'ROW2COL' ? 'Row2Col' : 'Col2Row'
      }
      const halfKnobs = (knobs[side] ?? []).map((knob) => [place(knob.pin_a), place(knob.pin_b)])
      if (halfKnobs.length) half.knobs = halfKnobs
      return half
    })
    const short = name.replace(/^LAYOUT_?/, '') || 'default'
    const entry: Entry = {
      id: layouts.length > 1 ? `${folder}:${short}` : folder,
      name: keyboard.keyboard_name,
      source: `qmk keyboards/${folder} ${name}`,
      halves,
    }
    if (socket) entry.socket = socket
    return entry
  })
}

/** Lists drawn one item per line, each item on a line of its own; and lists drawn on one line whole. */
const ITEM_PER_LINE = new Set(['rows'])
const ONE_LINE = new Set(['knobs', 'names', 'pins'])

/**
 * JSON with object keys in order, so a change shows up as a small diff, and
 * each row of keys on one line, so the file reads like the keyboard.
 */
export function write(value: unknown, indent = '', inline = false): string {
  const inner = `${indent}  `
  if (Array.isArray(value)) {
    if (inline) return `[${value.map((item) => write(item, '', true)).join(', ')}]`
    return `[\n${value.map((item) => inner + write(item, inner)).join(',\n')}\n${indent}]`
  }
  if (isObject(value)) {
    const keys = Object.keys(value).sort()
    if (inline) return `{${keys.map((key) => `${JSON.stringify(key)}: ${write(value[key], '', true)}`).join(', ')}}`
    const field = (key: string) => {
      const item = value[key]
      if (ONE_LINE.has(key)) return write(item, inner, true)
      if (ITEM_PER_LINE.has(key) && Array.isArray(item)) return `[\n${item.map((row) => `${inner}  ${write(row, '', true)}`).join(',\n')}\n${inner}]`
      return write(item, inner)
    }
    return `{\n${keys.map((key) => `${inner}${JSON.stringify(key)}: ${field(key)}`).join(',\n')}\n${indent}}`
  }
  return JSON.stringify(value)
}

// --- Sockets ----------------------------------------------------------------------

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
export function converterPads(defs: string): ConverterPad[] {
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

/**
 * A controller of a Pro Micro's or Elite-C's shape with an RP2040, as QMK's
 * converters have it: the chip pin at each place of the socket. Converters
 * whose pins are the same are one entry, with all their names. QMK has no
 * converters to the other chips JMK runs on.
 */
export interface Controller {
  socket: 'promicro' | 'elite_c'
  names: string[]
  pins: Record<string, number>
}

/** Converter files by folder, each with what it holds: the chip, its pins, or the converter it stands for. */
export function controllersOf(converters: { folder: string; mk?: string; pre?: string; defs?: string }[]): Controller[] {
  const controllers = new Map<string, Controller>()
  const byFolder = new Map<string, Controller>()
  const nameOf = (folder: string) => folder.replace(/^(promicro|elite_c)_to_/, '')
  for (const { folder, mk, defs } of converters) {
    if (!mk || !/^MCU\s*:?=\s*RP2040\s*$/m.test(mk) || !defs) continue
    const socket = folder.startsWith('elite_c_') ? 'elite_c' : 'promicro'
    const pins = Object.fromEntries(converterPads(defs).flatMap((pad) => (pad.pin === undefined ? [] : [[pad.place, pad.pin]])))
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

const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined)

function loadConverters(qmk: string) {
  const dir = join(qmk, 'platforms', 'chibios', 'converters')
  return readdirSync(dir)
    .filter((folder) => /^(promicro|elite_c)_to_/.test(folder))
    .map((folder) => ({
      folder,
      mk: read(join(dir, folder, 'converter.mk')),
      pre: read(join(dir, folder, 'pre_converter.mk')),
      defs: read(join(dir, folder, '_pin_defs.h')),
    }))
}

/** The place of each pad by QMK's name for it (D3 is L1), from a converter of an Elite-C's shape: it has every pad a Pro Micro has. */
export function qmkPlaces(defs: string): Map<string, string> {
  return new Map(converterPads(defs).flatMap((pad) => (pad.pin === undefined ? [] : [[pad.name, pad.place] as const])))
}

/** The place of each chip pin on a board of the app's: L1 for the first pad down its left edge. */
export function boardPlaces(board: Board): Map<number, string> {
  const places = new Map<number, string>()
  for (const [edge, pads] of [['L', board.left], ['R', board.right], ['B', board.bottom ?? []]] as const) {
    pads.forEach((pad, at) => pad.pin !== undefined && places.set(pad.pin, `${edge}${at + 1}`))
  }
  return places
}

/** How a keyboard's pins are named here, from QMK's names for them. */
function placer(folder: string, socket: Socket | undefined, qmk: Map<string, string>, boards: Board[]): (pin: string) => string {
  if (socket === 'promicro' || socket === 'elite_c') {
    return (pin) => qmk.get(pin) ?? fail(`${folder}: pad ${pin} is not on a ${socket} socket`)
  }
  if (socket === 'zero' || socket === 'pico' || socket === 'xiao') {
    const board = boards.find((each) => each.socket === socket && each.mcu === 'Rp2040') ?? fail(`no board of src/lib/boards.ts has the ${socket} socket`)
    const places = boardPlaces(board)
    return (pin) => places.get(Number(/^GP(\d+)$/.exec(pin)?.[1])) ?? fail(`${folder}: ${pin} is on no pad of the ${board.name}`)
  }
  return (pin) => pin
}

function fail(message: string): never {
  throw new Error(message)
}

/** The socket of a QMK keyboard: as its folder is listed, else as QMK says; none for an RP2040 on its own board. */
function socketOf(keyboard: Qmk, listed?: Socket): Socket | undefined {
  if (listed) return listed
  if (keyboard.development_board === 'promicro' || keyboard.development_board === 'elite_c') return keyboard.development_board
  if (keyboard.processor === 'RP2040') return undefined
  return fail(`${keyboard.keyboard_name}: no socket JMK fits, and a chip JMK does not run on`)
}

// --- ZMK --------------------------------------------------------------------------

/** ZMK boards to read: a folder of app/boards, and the board of each half, left first. */
const ZMK_KEYBOARDS = [
  { folder: 'moergo/glove80', halves: ['glove80_lh', 'glove80_rh'] },
]

/** An nRF52840 pin as ZMK's `&gpio1 8` names it: P1.08. */
const nrfPin = (port: string, pin: string) => `P${port}.${pin.padStart(2, '0')}`

/** The pins of a kscan list, such as `row-gpios`, in order. */
export function zmkPins(dts: string, list: string): string[] {
  const found = new RegExp(`${list}\\s*=([^;]*);`).exec(dts)
  if (!found) throw new Error(`no ${list}`)
  return [...found[1].matchAll(/<&gpio(\d)\s+(\d+)/g)].map(([, port, pin]) => nrfPin(port, pin))
}

/** The matrix transform's key positions, one list per line of its map, as [row, column]. */
export function zmkTransform(dts: string): [number, number][][] {
  const map = /compatible = "zmk,matrix-transform";[^]*?map = <([^>]*)>/.exec(dts)
  if (!map) throw new Error('no matrix transform')
  return map[1]
    .split('\n')
    .map((line) => [...line.matchAll(/RC\((\d+),\s*(\d+)\)/g)].map(([, row, col]) => [Number(row), Number(col)] as [number, number]))
    .filter((line) => line.length)
}

/** Each key position's turn in the physical layout, in hundredths of a degree. */
export function zmkTurns(dts: string): number[] {
  return [...dts.matchAll(/&key_physical_attrs([^>]*)>/g)].map(([, values]) => Number(values.trim().split(/\s+/)[4].replace(/[()]/g, '')))
}

/** The kscan's diode direction, from the half's .dts or the shared .dtsi. */
export function zmkDiodes(dts: string, shared = ''): Diodes {
  const found = /diode-direction\s*=\s*"(col2row|row2col)"/.exec(dts) ?? /diode-direction\s*=\s*"(col2row|row2col)"/.exec(shared)
  if (!found) throw new Error('no diode-direction')
  return found[1] === 'row2col' ? 'Row2Col' : 'Col2Row'
}

/**
 * A ZMK keyboard: each half's keys in the order of the transform's lines,
 * left to right. Turned keys (a thumb cluster) come after the rest, a row
 * for each line they were on, as the wizard has them pressed.
 */
export function zmkEntry(folder: string, name: string, shared: string, halves: string[]): Entry {
  const lines = zmkTransform(shared)
  const turns = zmkTurns(shared)
  let position = 0
  const keys = lines.map((line) => line.map(([row, col]) => ({ row, col, turned: !!turns[position++] })))
  const entry: Entry = {
    id: folder.split('/').pop() ?? folder,
    name,
    source: `zmk app/boards/${folder}`,
    halves: halves.map((dts) => {
      const rows = zmkPins(dts, 'row-gpios')
      const cols = zmkPins(dts, 'col-gpios')
      const offset = Number(/col-offset = <(\d+)>/.exec(dts)?.[1] ?? 0)
      const mine = keys.map((line) => line.filter(({ col }) => col >= offset && col < offset + cols.length))
      const ordered = [...mine.map((line) => line.filter((key) => !key.turned)), ...mine.map((line) => line.filter((key) => key.turned))].filter((line) => line.length)
      return { diodes: zmkDiodes(dts, shared), rows: ordered.map((line) => line.map(({ row, col }) => [rows[row], cols[col - offset]])) }
    }),
  }
  return entry
}

function loadZmk(zmk: string, folder: string, halves: string[]): Entry {
  const dir = join(zmk, 'app', 'boards', folder)
  const shared = readdirSync(dir)
    .filter((file) => file.endsWith('.dtsi'))
    .map((file) => readFileSync(join(dir, file), 'utf8'))
    .join('\n')
  const name = /^name:\s*(.+)$/m.exec(readFileSync(join(dir, `${folder.split('/').pop()}.zmk.yml`), 'utf8'))?.[1].trim() ?? folder
  return zmkEntry(folder, name, shared, halves.map((half) => readFileSync(join(dir, `${half}.dts`), 'utf8')))
}

// --- Writing it -------------------------------------------------------------------

/** Where an entry was read from, without its layout: "qmk keyboards/crkbd/rev1", "zmk app/boards/moergo/glove80". */
export const readFrom = (entry: Entry) => entry.source.split(' ').slice(0, 2).join(' ')

/** The keyboards there are, and after them those of `more` read from somewhere none of them was. */
export function withNew(there: Entry[], more: Entry[]): Entry[] {
  const read = new Set(there.map(readFrom))
  return [...there, ...more.filter((entry) => !read.has(readFrom(entry)))]
}

export const USAGE =
  'Usage: node scripts/keyboards.ts [--qmk <path/to/qmk_firmware>] [--zmk <path/to/zmk>]\n\nAt least one source path (--qmk or --zmk) must be provided.'

export interface CliOptions {
  qmk?: string
  zmk?: string
  help?: boolean
}

/** Parses CLI flags; throws if unknown arguments are passed or no source path is given. */
export function parseCliArgs(args: string[]): CliOptions {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      qmk: { type: 'string' },
      zmk: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) return { help: true }
  const qmk = values.qmk ? resolve(values.qmk) : undefined
  const zmk = values.zmk ? resolve(values.zmk) : undefined
  if (!qmk && !zmk) fail(`Missing required source path.\n${USAGE}`)
  return { qmk, zmk }
}

async function main() {
  let options: CliOptions
  try {
    options = parseCliArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
  if (options.help) {
    console.log(USAGE)
    return
  }
  if (options.qmk && !existsSync(options.qmk)) fail(`QMK directory not found: ${options.qmk}`)
  if (options.zmk && !existsSync(options.zmk)) fail(`ZMK directory not found: ${options.zmk}`)

  const out = fileURLToPath(new URL('../src/lib/keyboards.json', import.meta.url))
  const there = (readJson(out) ?? {}) as { controllers?: Controller[]; keyboards?: Entry[] }
  const kept = there.keyboards ?? []
  const read = new Set(kept.map(readFrom))
  const more: Entry[] = []
  let controllers = there.controllers

  if (options.qmk) {
    // Loaded as it is: its only import is of types.
    const { BOARDS } = (await import(new URL('../src/lib/boards.ts', import.meta.url).href)) as typeof import('../src/lib/boards')
    const converters = loadConverters(options.qmk)
    const elite = converters.find((each) => each.folder === 'elite_c_to_rp2040_ce')?.defs ?? fail('no elite_c_to_rp2040_ce converter')
    const qmkNames = qmkPlaces(elite)
    for (const { folder, socket: listed } of QMK_KEYBOARDS) {
      if (read.has(`qmk keyboards/${folder}`)) continue
      const keyboard = loadQmk(options.qmk, folder)
      const socket = socketOf(keyboard, listed)
      more.push(...entriesOf(folder, keyboard, socket, placer(folder, socket, qmkNames, BOARDS)))
    }
    controllers ??= controllersOf(converters)
  }
  if (!controllers) fail('keyboards.json has no controllers yet; pass --qmk <path/to/qmk_firmware> to generate them')
  if (options.zmk) {
    for (const { folder, halves } of ZMK_KEYBOARDS) {
      if (!read.has(`zmk app/boards/${folder}`)) more.push(loadZmk(options.zmk, folder, halves))
    }
  }
  const keyboards = withNew(kept, more)
  writeFileSync(out, `${write({ controllers, keyboards })}\n`)
  const { writeReport } = (await import(new URL('./keyboard-report.ts', import.meta.url).href)) as typeof import('./keyboard-report')
  await writeReport()
  const added = keyboards.slice(kept.length).map((entry) => entry.id)
  console.log(added.length ? `Added ${added.join(', ')}: give them a shape where one fits, and check their rows.` : 'Nothing to add.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
