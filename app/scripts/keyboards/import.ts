// Adds keyboards to src/lib/keyboards.json: for each, the pins each key
// joins, half by half and row by row, left to right: the order the wizard
// has the user press them in. Keyboards come from:
//
// - QMK.
// - Vial's fork of QMK, for those only Vial has.
// - ZMK, for those QMK does not have.
//
//   node scripts/keyboards/import.ts --qmk <path/to/qmk_firmware> [--vial <path/to/vial-qmk>] [--zmk <path/to/zmk>]
//
// At least one of --qmk, --vial or --zmk must be provided; only the sources
// given are read.
//
// keyboards.json is the truth, corrected by hand: a keyboard's rows of keys
// where QMK's matrix rows are not them, a layout of QMK's that is wrong for
// the keyboard taken out, the usual shape it is drawn as (`shape`: one of
// lib/suggest.ts or lib/shapes.json with its rows). This script only gets a
// keyboard in to start from. A keyboard already in it, any of its layouts,
// is left as it is; so are the controllers.
//
// A key is its pins: [row, column] for a matrix, [pin] for a key with a pin
// of its own. A keyboard with a socket for its controller names a pin by its
// place in the socket, so that it is found whatever controller is in it:
// L1, L2, … down the left edge from the USB end, R1, … down the right edge,
// B1, … along the bottom edge from the left, power and ground pads counted.
// `socket` says which socket: "promicro", "elite_c" (a Pro Micro's with pads
// along the bottom too), "zero" (an RP2040-Zero's), "pico" or "xiao". A keyboard
// with its chip on its own board is "onboard", and names the chip's pins:
// GP0, … on an RP2040; P0.26, … on an nRF52840.
//
// With them, `controllers`: the RP2040's pin at each place of the socket,
// for each controller of a Pro Micro's or Elite-C's shape, from QMK's
// converters. The app's own boards (src/lib/boards.ts) add those QMK does
// not have, and those with other chips.
/// <reference types="node" />
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type { Shape } from '../../src/lib/known'
import { writeReport } from './report.ts'
import { QmkSource } from './sources/qmk.ts'
import type { Controller, Keyboard, Source, SourceName } from './sources/keyboard.ts'
import type { Diodes, Wiring } from './sources/wiring.ts'
import { ZmkSource } from './sources/zmk.ts'

/**
 * The keyboards to read: keyboards whose keys join pins, as JMK finds them.
 * Not those that read their keys through shift registers, as the Elora and
 * the Bad Wings do.
 *
 * Not here yet: the Reviungs, whose matrix rows are not their rows of keys
 * at all.
 */
export const KEYBOARDS_TO_IMPORT: Keyboard[] = [
  // QMK sourced

  // A Pro Micro's socket.
  { source: 'qmk', folder: 'a_dux', socket: 'promicro' },
  { source: 'qmk', folder: 'boardsource/3x4', socket: 'promicro' },
  { source: 'qmk', folder: 'crkbd/rev1', socket: 'promicro' },
  { source: 'qmk', folder: 'ferris/sweep', socket: 'promicro' },
  { source: 'qmk', folder: 'keebio/iris/rev2', socket: 'promicro' },
  { source: 'qmk', folder: 'keebio/levinson/rev3', socket: 'promicro' },
  { source: 'qmk', folder: 'keebio/nyquist/rev2', socket: 'promicro' },
  { source: 'qmk', folder: 'lets_split/rev2', socket: 'promicro' },
  { source: 'qmk', folder: 'lily58/rev1', socket: 'promicro' },
  { source: 'qmk', folder: 'rarepotato8de/3x3macropad', socket: 'promicro' },
  { source: 'qmk', folder: 'sofle/rev1', socket: 'promicro' },

  // An Elite-C's socket.
  { source: 'qmk', folder: 'sofle/keyhive', socket: 'elite_c' },
  { source: 'qmk', folder: 'splitkb/aurora/corne/rev1', socket: 'elite_c' },
  { source: 'qmk', folder: 'splitkb/aurora/lily58/rev1', socket: 'elite_c' },
  { source: 'qmk', folder: 'splitkb/aurora/sofle_v2/rev1', socket: 'elite_c' },
  { source: 'qmk', folder: 'splitkb/aurora/sweep/rev1', socket: 'elite_c' },
  { source: 'qmk', folder: 'splitkb/kyria/rev3', socket: 'elite_c' },

  // "a RP2040 Zero based … split keyboard" (its readme).
  { source: 'qmk', folder: 'silakka54', socket: 'zero' },

  // Built on a Raspberry Pi Pico.
  { source: 'qmk', folder: 'beekeeb/piantor', socket: 'pico' },
  { source: 'qmk', folder: 'piantoruv44', socket: 'pico' },
  { source: 'qmk', folder: 'sofle_pico', socket: 'pico' },

  // "powered by two Seeed XIAO RP2040" (its readme); a XIAO nRF52840 fits too.
  { source: 'qmk', folder: 'janus', socket: 'xiao' },

  // An RP2040 on the keyboard's own board.
  { source: 'qmk', folder: '1upkeyboards/pi60', socket: 'onboard' },
  { source: 'qmk', folder: 'boardsource/unicorne', socket: 'onboard' },
  { source: 'qmk', folder: 'cannonkeys/bastion60', socket: 'onboard' },
  { source: 'qmk', folder: 'cannonkeys/bastiontkl', socket: 'onboard' },
  { source: 'qmk', folder: 'cbkbd/acai', socket: 'onboard' },
  { source: 'qmk', folder: 'controllerworks/mini36', socket: 'onboard' },
  { source: 'qmk', folder: 'controllerworks/mini42', socket: 'onboard' },
  { source: 'qmk', folder: 'crkbd/rev4_1/standard', socket: 'onboard' },
  { source: 'qmk', folder: 'dztech/tofu/jr/v1', socket: 'onboard' },
  { source: 'qmk', folder: 'dztech/tofu60', socket: 'onboard' },
  { source: 'qmk', folder: 'keebart/sofle_choc_pro', socket: 'onboard' },
  { source: 'qmk', folder: 'keebio/iris/rev8', socket: 'onboard' },
  { source: 'qmk', folder: 'keebio/nyquist/rev5', socket: 'onboard' },
  { source: 'qmk', folder: 'keycapsss/3w6_2040', socket: 'onboard' },
  { source: 'qmk', folder: 'kiserdesigns/madeline', socket: 'onboard' },
  { source: 'qmk', folder: 'sawnsprojects/re65', socket: 'onboard' },
  { source: 'qmk', folder: 'waveshare/rp2040_keyboard_3', socket: 'onboard' },

  // An RP2040 on the keyboard's own board, in Vial's fork of QMK only.
  { source: 'vial', folder: 'alko/cantordeon', socket: 'onboard' },
  { source: 'vial', folder: 'hlb/hyperbolas/hyp_s', socket: 'onboard' },
  { source: 'vial', folder: 'takayoshiotake/harmony_42', socket: 'onboard' },

  // An nRF52840 on the keyboard's own board.
  { source: 'zmk', folder: 'moergo/glove80', socket: 'onboard' },
]

export interface EntryHalf {
  /** Which way the matrix diodes conduct: omitted for keys with a pin of their own. */
  diodes?: Diodes
  rows: string[][][]
  knobs?: string[][]
}
/** A keyboard entry of src/lib/keyboards.json: where it was read from, and what was read. */
export interface Entry extends Omit<Keyboard, 'source'> {
  /**
   * As it was read, or "manual" for one a person wrote from somewhere the
   * script does not read: its folder is then the folder's address on GitHub.
   */
  source: SourceName | 'manual'
  id: string
  name: string
  /** The layout read: QMK's layout name, or ZMK's matrix transform. */
  layout: string
  halves: EntryHalf[]
  /** The usual shape it is drawn as. */
  shape?: Shape
  /** Whether a person has checked its rows and shape. */
  reviewed: boolean
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * One entry per set of keys among a keyboard's layouts: layouts that leave
 * keys out are the smaller builds of it, and layouts with the same keys are
 * one.
 */
export function wiringToEntries({ source, folder, socket }: Keyboard, wiring: Wiring): Entry[] {
  // Layouts with the same keys are one build of the keyboard: the first of them names it.
  const byKeys = new Map<string, Wiring['layouts'][number]>()
  for (const layout of wiring.layouts) {
    const cells = layout.halves.map((rows) => rows.flat().map(String).sort().join(' '))
    const keys = cells.join(' | ')
    if (!byKeys.has(keys)) byKeys.set(keys, layout)
  }
  const layouts = [...byKeys.values()]
  return layouts.map((layout) => {
    const halves = layout.halves.map((rows, side) => {
      const { pins, diodes, knobs } = wiring.halves[side]
      const pinsOf = ([row, col]: [number, number]) => (pins.direct ? [pins.direct[row][col]] : [pins.rows[row], pins.cols[col]])
      const half: EntryHalf = {
        rows: rows.map((cells) =>
          cells.map((cell) => {
            const key = pinsOf(cell)
            if (key.some((pin) => !pin)) throw new Error(`${folder} ${layout.name}: no pin for [${cell}]`)
            return key as string[]
          }),
        ),
      }
      if (diodes) half.diodes = diodes
      if (knobs.length) half.knobs = knobs
      return half
    })
    const short = layout.name.replace(/^LAYOUT_?/, '') || 'default'
    return {
      source,
      folder,
      socket,
      id: layouts.length > 1 ? `${folder}:${short}` : folder,
      name: wiring.name,
      layout: layout.name,
      halves,
      reviewed: false,
    }
  })
}

/** The value with the keys of every object in it sorted, so a change to keyboards.json shows up as a small diff. */
export function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys)
  if (!isObject(value)) return value
  const keys = Object.keys(value).sort()
  return Object.fromEntries(keys.map((key) => [key, sortedKeys(value[key])]))
}

/** Fields whose lists have one item per line, each item on one line: a half's rows of keys. */
const ITEM_PER_LINE = new Set(['rows', 'straight'])
/** Fields whose short lists or maps go on one line whole. */
const ONE_LINE = new Set(['knobs', 'names', 'pins', 'layers', 'fn', 'mac'])

/** A value as JSON on one line, with a space after each comma and colon: [["D4", "F4"], ["D4", "F5"]]. */
function oneLine(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(oneLine).join(', ')}]`
  if (!isObject(value)) return JSON.stringify(value)
  const fields = Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${oneLine(item)}`)
  return `{${fields.join(', ')}}`
}

/**
 * JSON text for keyboards.json, laid out to read like the keyboards: each
 * row of keys on one line, and short lists and maps on one line whole;
 * everything else one item per line, as JSON.stringify(value, null, 2) does.
 */
export function formatKeyboardsJson(value: unknown, indent = ''): string {
  const inner = `${indent}  `
  if (Array.isArray(value)) {
    const items = value.map((item) => inner + formatKeyboardsJson(item, inner))
    return `[\n${items.join(',\n')}\n${indent}]`
  }
  if (!isObject(value)) return JSON.stringify(value)
  const fields = Object.entries(value).map(([key, item]) => `${inner}${JSON.stringify(key)}: ${formatField(key, item, inner)}`)
  return `{\n${fields.join(',\n')}\n${indent}}`
}

/** A field's value, laid out by the field's name. */
function formatField(key: string, item: unknown, indent: string): string {
  if (ONE_LINE.has(key)) return oneLine(item)
  if (ITEM_PER_LINE.has(key) && Array.isArray(item)) {
    const lines = item.map((row) => `${indent}  ${oneLine(row)}`)
    return `[\n${lines.join(',\n')}\n${indent}]`
  }
  return formatKeyboardsJson(item, indent)
}

function fail(message: string): never {
  throw new Error(message)
}

// --- Writing it -------------------------------------------------------------------

export const USAGE =
  'Usage: node scripts/keyboards/import.ts [--qmk <path/to/qmk_firmware>] [--vial <path/to/vial-qmk>] [--zmk <path/to/zmk>]\n\n' +
  'At least one source path (--qmk, --vial or --zmk) must be provided.'

export interface CliOptions {
  qmk?: string
  vial?: string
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
      vial: { type: 'string' },
      zmk: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) return { help: true }
  const qmk = values.qmk ? resolve(values.qmk) : undefined
  const vial = values.vial ? resolve(values.vial) : undefined
  const zmk = values.zmk ? resolve(values.zmk) : undefined
  if (!qmk && !vial && !zmk) fail(`Missing required source path.\n${USAGE}`)
  return { qmk, vial, zmk }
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
  if (options.vial && !existsSync(options.vial)) fail(`Vial directory not found: ${options.vial}`)
  if (options.zmk && !existsSync(options.zmk)) fail(`ZMK directory not found: ${options.zmk}`)

  const keyboardsFile = fileURLToPath(new URL('../../src/lib/keyboards.json', import.meta.url))
  const existing = (existsSync(keyboardsFile) ? JSON.parse(readFileSync(keyboardsFile, 'utf8')) : {}) as { controllers?: Controller[]; keyboards?: Entry[] }
  const existingKeyboards = existing.keyboards ?? []
  // Each by its source and folder: the same folder in Vial's fork is somewhere else than in QMK.
  const alreadyImported = new Set(existingKeyboards.map(({ source, folder }) => `${source} ${folder}`))
  const newEntries: Entry[] = []
  let controllers = existing.controllers

  const sources: Record<SourceName, Source | undefined> = {
    qmk: options.qmk ? new QmkSource(options.qmk) : undefined,
    vial: options.vial ? new QmkSource(options.vial) : undefined,
    zmk: options.zmk ? new ZmkSource(options.zmk) : undefined,
  }
  // The first source with controllers gives them: QMK's before Vial's older copy of its converters.
  for (const source of [sources.qmk, sources.vial, sources.zmk]) {
    if (controllers?.length) break
    controllers = source?.controllers()
  }
  if (!controllers?.length) fail('keyboards.json has no controllers yet; pass --qmk <path/to/qmk_firmware> to generate them')

  for (const keyboard of KEYBOARDS_TO_IMPORT) {
    const source = sources[keyboard.source]
    if (!source || alreadyImported.has(`${keyboard.source} ${keyboard.folder}`)) continue
    newEntries.push(...wiringToEntries(keyboard, source.read(keyboard)))
  }
  const keyboards = [...existingKeyboards, ...newEntries]
  writeFileSync(keyboardsFile, `${formatKeyboardsJson(sortedKeys({ controllers, keyboards }))}\n`)
  await writeReport()
  const added = keyboards.slice(existingKeyboards.length).map((entry) => entry.id)
  console.log(added.length ? `Added ${added.join(', ')}: give them a shape where one fits, and check their rows.` : 'Nothing to add.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
