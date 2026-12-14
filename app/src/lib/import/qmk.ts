// A QMK keyboard: its keyboard.json or info.json (pins, the picture, the
// halves) and its keymap, as keymap.json or keymap.c.
//
// QMK numbers a key by its row and column in the matrix; on a split the
// right half's rows follow the left's. This firmware counts row by row too,
// each half on its own, so a key's place follows from its row and column.

import { DEFINITION_SCHEMA, switchCount, type Definition, type Half } from '../definition'
import type { Action, Combo, EncoderConfig, HardwareConfig, LinkConfig, MatrixConfig, Mcu, Pin } from '../protocol'
import { NO_SCAN } from '../protocol'
import { buildLayout, fitLayers, keymapOf, lightsOf, offsets, type Imported, type PlacedKey } from './build'
import { KeyReader, parseKey, splitTopLevel, type Node } from './keys'

type QmkPin = string | null

interface QmkLayoutKey extends PlacedKey {
  matrix: [number, number]
  encoder?: number
}

interface QmkEncoder {
  pin_a: QmkPin
  pin_b: QmkPin
  resolution?: number
}

export interface QmkKeyboard {
  keyboard_name?: string
  manufacturer?: string
  processor?: string
  development_board?: string
  diode_direction?: 'COL2ROW' | 'ROW2COL'
  debounce?: number
  matrix_pins?: { rows?: QmkPin[]; cols?: QmkPin[]; direct?: QmkPin[][] }
  encoder?: { rotary?: QmkEncoder[] }
  split?: {
    enabled?: boolean
    soft_serial_pin?: QmkPin
    serial?: { pin?: QmkPin }
    /** From config.h: both wires of a full-duplex cable, the same on both halves (the cable crosses them). */
    uart?: { tx: QmkPin; rx: QmkPin }
    matrix_pins?: { right?: { rows?: QmkPin[]; cols?: QmkPin[]; direct?: QmkPin[][] } }
    encoder?: { right?: { rotary?: QmkEncoder[] } }
  }
  ws2812?: { pin?: QmkPin }
  rgblight?: { led_count?: number }
  rgb_matrix?: { layout?: unknown[] }
  layouts?: Record<string, { layout: QmkLayoutKey[] }>
  layout_aliases?: Record<string, string>
}

/** A keymap as QMK's configurator saves it (keymap.json), or as read from a keymap.c. */
export interface QmkKeymap {
  keyboard?: string
  layout?: string
  layers: string[][]
  /** Per layer, per knob: counter-clockwise, then clockwise. */
  encoders?: [string, string][][]
  /** keymap.json's macros: text, or `{ action, keycodes, duration }` steps. */
  macros?: (string | { action: string; keycodes?: string[]; duration?: number })[][]
  /** keymap.c's combos: the keys (by what they type) and the action. */
  combos?: { keys: string[]; action: string }[]
  /** keymap.c's names for layers and other numbers (`enum layers { _BASE, _LOWER }`). */
  numbers?: Map<string, number>
  /** keymap.c's `#define`s: a name and what it stands for. */
  defines?: Map<string, string>
}

const isObject = (data: unknown): data is Record<string, unknown> => !!data && typeof data === 'object' && !Array.isArray(data)

/** The keyboard's description in a keyboard.json, an info.json, or QMK's API answer around one. */
export function qmkKeyboardOf(data: unknown): QmkKeyboard | undefined {
  if (isObject(data) && isObject(data.keyboards)) data = Object.values(data.keyboards)[0]
  if (!isObject(data)) return undefined
  return 'matrix_pins' in data || ('layouts' in data && isObject(data.layouts)) ? (data as QmkKeyboard) : undefined
}

export const isQmkKeymapJson = (data: unknown): data is QmkKeymap => isObject(data) && Array.isArray(data.layers) && 'layout' in data

/** Merge keyboard.json and info.json the way QMK does: the later one's fields win, objects field by field. */
export function mergeKeyboards(parts: QmkKeyboard[]): QmkKeyboard {
  const merge = (a: unknown, b: unknown): unknown => (isObject(a) && isObject(b) ? Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => [key, key in b ? merge(a[key], b[key]) : a[key]])) : b)
  return parts.reduce((all, part) => merge(all, part) as QmkKeyboard, {} as QmkKeyboard)
}

// --- keymap.c ---------------------------------------------------------------------

/** The text between the brace after `start` and its partner. */
function braced(text: string, start: number): string {
  const open = text.indexOf('{', start)
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}' && --depth === 0) return text.slice(open + 1, i)
  }
  return text.slice(open + 1)
}

/** `[INDEX] = rest` as INDEX and rest; no INDEX for an entry without one. */
function designated(entry: string): { index?: string; value: string } {
  const match = /^\[\s*([^\]]+?)\s*\]\s*=\s*([\s\S]*)$/.exec(entry)
  return match ? { index: match[1], value: match[2].trim() } : { value: entry }
}

/** Read the parts of a keymap.c this firmware can use: layers, knobs, combos, layer names and `#define`s. */
export function parseKeymapC(source: string): QmkKeymap {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/gm, '').replace(/\\\r?\n/g, ' ')
  const defines = new Map<string, string>()
  for (const match of text.matchAll(/^[ \t]*#define[ \t]+(\w+)[ \t]+(.+)$/gm)) defines.set(match[1], match[2].trim())
  const numbers = new Map<string, number>()
  for (const match of text.matchAll(/enum\s*\w*\s*\{([^}]*)\}/g)) {
    let next = 0
    for (const entry of splitTopLevel(match[1])) {
      const [name, value] = entry.split('=').map((part) => part.trim())
      const number = value === undefined ? next : /^\d+$/.test(value) ? Number(value) : numbers.get(value) ?? NaN
      if (!Number.isNaN(number)) numbers.set(name, number)
      next = number + 1
    }
  }
  for (const [name, value] of defines) if (/^\d+$/.test(value)) numbers.set(name, Number(value))
  const indexOf = (index: string | undefined, fallback: number) => (index === undefined ? fallback : /^\d+$/.test(index) ? Number(index) : numbers.get(index) ?? fallback)

  const found = /keymaps\s*\[[^\]]*\]\s*\[[^\]]*\]\s*\[[^\]]*\]\s*=\s*\{/.exec(text)
  if (!found) throw new Error('This keymap.c has no keymaps[] to read.')
  let layout: string | undefined
  const layers: string[][] = []
  splitTopLevel(braced(text, found.index)).forEach((entry, order) => {
    const { index, value } = designated(entry)
    const call = /^(\w+)\s*\(([\s\S]*)\)$/.exec(value)
    if (!call) return
    layout ??= call[1]
    layers[indexOf(index, order)] = splitTopLevel(call[2])
  })

  let encoders: [string, string][][] | undefined
  const map = /encoder_map\s*\[[^\]]*\]\s*\[[^\]]*\]\s*\[[^\]]*\]\s*=\s*\{/.exec(text)
  if (map) {
    encoders = []
    splitTopLevel(braced(text, map.index)).forEach((entry, order) => {
      const { index, value } = designated(entry)
      const turns = [...value.matchAll(/ENCODER_CCW_CW\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)].map((m) => splitTopLevel(m[1]) as [string, string])
      encoders![indexOf(index, order)] = turns
    })
  }

  const sequences = new Map<string, string[]>()
  for (const match of text.matchAll(/(\w+)\s*\[\s*\]\s*=\s*\{([^}]*COMBO_END[^}]*)\}/g)) sequences.set(match[1], splitTopLevel(match[2]).filter((key) => key !== 'COMBO_END'))
  const combos = [...text.matchAll(/COMBO\s*\(\s*(\w+)\s*,([^;]*?)\)\s*(?:,|\}|$)/gm)]
    .filter((match) => sequences.has(match[1]))
    .map((match) => ({ keys: sequences.get(match[1])!, action: match[2].trim() }))

  return { layout, layers: Array.from(layers, (layer) => layer ?? []), encoders, combos, numbers, defines }
}

// --- config.h ---------------------------------------------------------------------

/** The settings of a config.h that data files do not hold: the cable's pins and the light chain's. */
export function parseConfigH(source: string): QmkKeyboard {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/gm, '')
  const defines = new Map<string, string>()
  for (const match of text.matchAll(/^[ \t]*#define[ \t]+(\w+)(?:[ \t]+(.+))?$/gm)) defines.set(match[1], (match[2] ?? '').trim())
  const board: QmkKeyboard = {}
  const tx = defines.get('SERIAL_USART_TX_PIN')
  const rx = defines.get('SERIAL_USART_RX_PIN')
  if (defines.has('SERIAL_USART_FULL_DUPLEX') && tx && rx) board.split = { uart: { tx, rx } }
  else if (defines.get('SOFT_SERIAL_PIN') || tx) board.split = { soft_serial_pin: defines.get('SOFT_SERIAL_PIN') || tx }
  const light = defines.get('WS2812_DI_PIN')
  if (light) board.ws2812 = { pin: light }
  return board
}

/** A config.h, told apart from a keymap.c. */
export const isConfigH = (text: string) => /^[ \t]*#define[ \t]+\w+/m.test(text) && !/keymaps\s*\[/.test(text)

// --- The keyboard -------------------------------------------------------------------

function pinOf(pin: QmkPin | undefined): Pin | undefined {
  if (pin === null || pin === undefined) return undefined
  const gp = /^GP(\d+)$/i.exec(pin.trim())
  if (gp) return Number(gp[1])
  throw new Error(`The pin ${pin} is not a GP pin of an RP2040. Only RP2040 keyboards can be brought over from QMK.`)
}

function mcuOf(keyboard: QmkKeyboard): Mcu {
  const processor = (keyboard.processor ?? '').toUpperCase()
  if (processor === 'RP2350' || processor.startsWith('RP2350')) return 'Rp2350'
  if (processor === 'RP2040' || !processor) return 'Rp2040'
  throw new Error(`This keyboard runs on a ${keyboard.processor} in QMK. This firmware runs on RP2040, RP2350 and nRF52840 boards.`)
}

const CONTROLLERS: Record<string, string> = { promicro_rp2040: 'promicro-rp2040' }

/** One half's switches, and a key's place among them by its row and column there. */
function wiringOf(pins: QmkKeyboard['matrix_pins'], diodes: QmkKeyboard['diode_direction']) {
  if (pins?.direct) {
    const place = new Map<string, number>()
    const list: Pin[] = []
    pins.direct.forEach((row, r) =>
      row.forEach((pin, c) => {
        const gpio = pinOf(pin)
        if (gpio === undefined) return
        place.set(`${r},${c}`, list.length)
        list.push(gpio)
      }),
    )
    const matrix: MatrixConfig = { Direct: { pins: list, active_high: false } }
    return { matrix, rows: pins.direct.length, at: (r: number, c: number) => place.get(`${r},${c}`) }
  }
  const rows = (pins?.rows ?? []).map(pinOf)
  const cols = (pins?.cols ?? []).map(pinOf)
  if (!rows.length || !cols.length || [...rows, ...cols].some((pin) => pin === undefined)) throw new Error('This keyboard file has no complete row and column pins.')
  const matrix: MatrixConfig = { Matrix: { rows: rows as Pin[], cols: cols as Pin[], diodes: diodes === 'ROW2COL' ? 'Row2Col' : 'Col2Row' } }
  return { matrix, rows: rows.length, at: (r: number, c: number) => (r < rows.length && c < cols.length ? r * cols.length + c : undefined) }
}

const encodersOf = (list: QmkEncoder[] | undefined): EncoderConfig[] =>
  (list ?? []).map((encoder) => ({ a: pinOf(encoder.pin_a)!, b: pinOf(encoder.pin_b)!, steps_per_detent: encoder.resolution ?? 4 }))

export function fromQmk(keyboard: QmkKeyboard, keymap: QmkKeymap | undefined): { definition: Definition } & Imported {
  const mcu = mcuOf(keyboard)
  const notes: string[] = []
  const left = wiringOf(keyboard.matrix_pins, keyboard.diode_direction)
  const split = !!keyboard.split?.enabled
  const right = split ? wiringOf(keyboard.split?.matrix_pins?.right ?? keyboard.matrix_pins, keyboard.diode_direction) : undefined
  const hardware = (matrix: MatrixConfig, encoders: EncoderConfig[], link: LinkConfig | null): HardwareConfig => ({
    matrix,
    reserved_pins: [],
    debounce_ms: Math.min(30, Math.max(1, keyboard.debounce ?? 5)),
    encoders,
    split: link ? { Half: { link, offset: 0 } } : 'None',
    scan: NO_SCAN,
  })
  let halves: Half[]
  if (!right) halves = [{ hardware: hardware(left.matrix, encodersOf(keyboard.encoder?.rotary), null) }]
  else {
    const uart = keyboard.split?.uart
    const pin = pinOf(keyboard.split?.soft_serial_pin ?? keyboard.split?.serial?.pin ?? null)
    if (!uart && pin === undefined) throw new Error('The keyboard file names no pin for the cable between the halves. Pick the keyboard’s config.h too: it holds them.')
    const link: LinkConfig = uart ? { Uart: { tx: pinOf(uart.tx)!, rx: pinOf(uart.rx)! } } : { Wire: { pin: pin! } }
    halves = [
      { hardware: hardware(left.matrix, encodersOf(keyboard.encoder?.rotary), link) },
      { hardware: hardware(right.matrix, encodersOf(keyboard.split?.encoder?.right?.rotary ?? keyboard.encoder?.rotary), link) },
    ]
    halves[1].hardware.split = { Half: { link, offset: offsets(halves)[1] } }
  }
  const starts = offsets(halves)
  /** A key's place here from its row and column in QMK's matrix. */
  const positionOf = ([row, col]: [number, number]): number | undefined => {
    if (row < left.rows) return left.at(row, col)
    if (!right) return undefined
    const own = right.at(row - left.rows, col)
    return own === undefined ? undefined : starts[1] + own
  }

  // --- The picture: the layout the keymap was written for, or the fullest one ---
  const layouts = keyboard.layouts ?? {}
  const wanted = keymap?.layout && (keyboard.layout_aliases?.[keymap.layout] ?? keymap.layout)
  const name = wanted && layouts[wanted] ? wanted : Object.keys(layouts).sort((a, b) => layouts[b].layout.length - layouts[a].layout.length)[0]
  if (wanted && name !== wanted) notes.push(`The keyboard file has no layout ${wanted}; ${name} was used.`)
  const keys = name ? layouts[name].layout.filter((key) => key.encoder === undefined) : []
  const placed = new Map<number, PlacedKey>()
  const order = keys.map((key) => positionOf(key.matrix))
  keys.forEach((key, index) => order[index] !== undefined && placed.set(order[index]!, key))
  const layout = buildLayout(halves, placed)

  // --- The keymap ---
  const numbers = keymap?.numbers ?? new Map<string, number>()
  const layerOf = (node: Node) => (node.kind === 'num' ? node.value : node.kind === 'name' && !node.args ? numbers.get(node.name) : undefined)
  const reader = new KeyReader('qmk', layerOf, { flavor: 'TapPreferred', tapping_term_ms: 200, require_prior_idle_ms: 0 }, keymap?.defines)
  for (const [index, macro] of (keymap?.macros ?? []).entries()) {
    const steps = macro.flatMap((part) => {
      if (typeof part === 'string') return reader.macroSteps({ kind: 'str', value: part }) ?? []
      if (part.action === 'delay') return [{ DelayMs: part.duration ?? 0 }]
      const usages = (part.keycodes ?? []).flatMap((code) => reader.macroKeys(parseKey(code)) ?? [])
      if (part.action === 'down') return usages.map((usage) => ({ Press: usage }))
      if (part.action === 'up') return usages.map((usage) => ({ Release: usage }))
      if (part.action === 'tap') return [...usages.map((usage) => ({ Press: usage })), ...usages.reverse().map((usage) => ({ Release: usage }))]
      return []
    })
    reader.addMacro(steps, `Macro ${index}`)
  }
  const layers: Action[][] = (keymap?.layers ?? []).map((written, layerIndex) => {
    if (written.length !== keys.length && keys.length) reader.note(`Layer ${layerIndex} has ${written.length} keys where the layout has ${keys.length}.`)
    const layer: Action[] = new Array(layout.length)
    written.forEach((text, index) => {
      const position = order[index]
      if (position !== undefined) layer[position] = reader.action(text)
    })
    // Knobs: counter-clockwise first, as here; the left half's knobs, then the right's.
    const knobs = halves.flatMap((half, h) => half.hardware.encoders.map((_, k) => starts[h] + switchCount(half.hardware) + 2 * k))
    keymap?.encoders?.[layerIndex]?.forEach((turns, knob) => {
      if (knob >= knobs.length) return
      layer[knobs[knob]] = reader.action(turns[0])
      layer[knobs[knob] + 1] = reader.action(turns[1])
    })
    return layer
  })
  if (!keymap) notes.push('No keymap came along, so every key is empty. Add the keymap.c or keymap.json to bring the keys over too.')

  const combos: Combo[] = []
  for (const combo of keymap?.combos ?? []) {
    const positions = combo.keys.map((text) => {
      const wantedAction = JSON.stringify(reader.action(text))
      return layers[0]?.findIndex((action) => JSON.stringify(action) === wantedAction)
    })
    if (positions.some((position) => position === undefined || position < 0)) {
      reader.note('A combo whose keys are not on the first layer was left out.')
      continue
    }
    combos.push({ keys: positions as number[], action: reader.action(combo.action), timeout_ms: 50 })
  }

  const lightPin = pinOf(keyboard.ws2812?.pin ?? null)
  const lightCount = keyboard.rgblight?.led_count ?? keyboard.rgb_matrix?.layout?.length ?? 0
  const lighting = lightPin !== undefined && lightCount > 0 ? lightsOf(lightPin, lightCount, layout) : undefined

  return {
    definition: {
      schema: DEFINITION_SCHEMA,
      name: keyboard.keyboard_name || keymap?.keyboard || 'Keyboard from QMK',
      controller: CONTROLLERS[keyboard.development_board ?? ''] ?? 'generic',
      mcu,
      halves,
      layout,
      keymap: keymapOf(fitLayers(layers, layout.length, reader), reader, combos),
      lighting,
    },
    source: 'QMK',
    notes: [...notes, ...reader.summary()],
  }
}
