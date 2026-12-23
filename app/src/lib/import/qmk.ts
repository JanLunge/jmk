// A QMK keyboard: its keyboard.json or info.json (pins, the picture, the
// halves) and its keymap, as keymap.json or keymap.c.
//
// QMK numbers a key by its row and column in the matrix; on a split the
// right half's rows follow the left's. This firmware counts row by row too,
// each half on its own, so a key's place follows from its row and column.

import { DEFINITION_SCHEMA, encoderOnPins, localPositions, switchCount, type Definition, type Half } from '../definition'
import type { Action, Combo, Encoder, HardwareConfig, LinkConfig, MatrixConfig, Mcu, Pin } from '../protocol'
import { NO_SCAN } from '../protocol'
import { buildLayout, fitLayers, keymapOf, offsets, type Imported, type PlacedKey } from './build'
import { atQmkPoint, chain, qmkEffect, ringAround, underKey } from './lights'
import { textToSteps } from '../keycodes'
import type { KeyGeometry, LightingConfig, LightZone, MacroStep } from '../protocol'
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
  rgblight?: { led_count?: number; split_count?: number[]; max_brightness?: number; default?: QmkLightStart }
  rgb_matrix?: {
    layout?: { matrix?: [number, number]; x: number; y: number; flags?: number }[]
    split_count?: number[]
    max_brightness?: number
    default?: QmkLightStart
  }
  layouts?: Record<string, { layout: QmkLayoutKey[] }>
  layout_aliases?: Record<string, string>
}

/** How QMK's lights start: an effect by name, colour and speed, 0..255 each. */
interface QmkLightStart {
  animation?: string
  hue?: number
  sat?: number
  val?: number
  speed?: number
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
  /** Vial's layout instead of `layers`: per layer, per matrix row, per column. */
  matrix?: string[][][]
  /** Tap dances by their number in the file: what one to four taps do, and holding after none to three, as keys are written. */
  tapDances?: Map<number, { taps: string[]; holds: string[]; term?: number }>
  /** What the reader of the keymap's file already knows did not come along. */
  notes?: string[]
  /** keymap.c's custom keycodes and what process_record_user does when one is pressed, call by call. */
  userMacros?: { name: string; calls: { fn: string; arg: string }[] }[]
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

  // Tap dances QMK makes without code of the keymap's own: two keys, or a key and then a layer.
  const tapDances: NonNullable<QmkKeymap['tapDances']> = new Map()
  const actions = /tap_dance_actions\s*\[[^\]]*\]\s*=\s*\{/.exec(text)
  if (actions) {
    splitTopLevel(braced(text, actions.index)).forEach((entry, order) => {
      const { index, value } = designated(entry)
      const call = /^(ACTION_TAP_DANCE_\w+)\s*\(([\s\S]*)\)$/.exec(value)
      const args = call ? splitTopLevel(call[2]) : []
      const double = { ACTION_TAP_DANCE_DOUBLE: args[1], ACTION_TAP_DANCE_LAYER_MOVE: `TO(${args[1]})`, ACTION_TAP_DANCE_LAYER_TOGGLE: `TG(${args[1]})` }[call?.[1] ?? '']
      if (double && args.length === 2) tapDances.set(indexOf(index, order), { taps: [args[0], double], holds: [] })
    })
  }

  return { layout, layers: Array.from(layers, (layer) => layer ?? []), encoders, combos, numbers, defines, userMacros: userMacrosOf(text), tapDances }
}

/** The text inside the parenthesis that opens at `open`. */
function parenthesized(text: string, open: number): string {
  let depth = 0
  let quote = false
  for (let i = open; i < text.length; i++) {
    const char = text[i]
    if (quote) {
      if (char === '\\') i++
      else if (char === '"') quote = false
    } else if (char === '"') quote = true
    else if (char === '(') depth++
    else if (char === ')' && --depth === 0) return text.slice(open + 1, i)
  }
  return text.slice(open + 1)
}

/** What typing calls a macro makes, the way process_record_user writes them. */
const MACRO_CALLS = /\b(SEND_STRING|send_string|tap_code16|tap_code|register_code16|register_code|unregister_code16|unregister_code|wait_ms)\s*\(/g

/**
 * The custom keycodes (`enum custom_keycodes { NAME = SAFE_RANGE, … }`) and,
 * for each, the typing calls process_record_user makes when it is pressed.
 */
function userMacrosOf(text: string): QmkKeymap['userMacros'] {
  const custom = new Set<string>()
  for (const match of text.matchAll(/enum\s*\w*\s*\{([^}]*)\}/g)) {
    const entries = splitTopLevel(match[1]).map((entry) => entry.split('=').map((part) => part.trim()))
    if (!entries.some(([, value]) => value && /SAFE_RANGE|QK_USER|QK_KB/.test(value))) continue
    for (const [name] of entries) custom.add(name)
  }
  const found = /process_record_user\s*\([^)]*\)\s*\{/.exec(text)
  if (!found || !custom.size) return []
  const body = braced(text, found.index)
  const cases = [...body.matchAll(/case\s+(\w+)\s*:/g)]
  return cases
    .map((match, index) => {
      // A case runs to the next one; several names may share one body.
      const end = cases.slice(index + 1).find((next) => body.slice(match.index! + match[0].length, next.index).trim())?.index ?? body.length
      let part = body.slice(match.index! + match[0].length, end)
      // Only what happens on the press: the branch of `if (record->event.pressed)`.
      const pressed = /if\s*\(\s*record->event\.pressed\s*\)\s*\{/.exec(part)
      if (pressed) part = braced(part, pressed.index)
      const calls = [...part.matchAll(MACRO_CALLS)].map((call) => ({ fn: call[1], arg: parenthesized(part, call.index! + call[0].length - 1).trim() }))
      return { name: match[1], calls }
    })
    .filter((macro) => custom.has(macro.name) && macro.calls.length)
}

/** Read a C string literal's text. */
const unescapeC = (literal: string) =>
  literal.slice(1, -1).replace(/\\(x[0-9a-f]{2}|.)/gi, (_, code: string) => (code[0] === 'x' ? String.fromCharCode(parseInt(code.slice(1), 16)) : ({ n: '\n', t: '\t', r: '' } as Record<string, string>)[code] ?? code))

/** The modifier each `SS_LCTL(…)` and friends holds while its text is typed. */
const SS_MODS: Record<string, string> = {
  SS_LCTL: 'KC_LCTL', SS_LSFT: 'KC_LSFT', SS_LALT: 'KC_LALT', SS_LOPT: 'KC_LALT', SS_LGUI: 'KC_LGUI', SS_LCMD: 'KC_LGUI', SS_LWIN: 'KC_LGUI',
  SS_RCTL: 'KC_RCTL', SS_RSFT: 'KC_RSFT', SS_RALT: 'KC_RALT', SS_ROPT: 'KC_RALT', SS_ALGR: 'KC_RALT', SS_RGUI: 'KC_RGUI', SS_RCMD: 'KC_RGUI', SS_RWIN: 'KC_RGUI',
}

/** Steps for one process_record_user macro, or undefined if a call is something this firmware cannot do. */
function macroOf(calls: { fn: string; arg: string }[], reader: KeyReader): MacroStep[] | undefined {
  const usages = (name: string) => reader.macroKeys(parseKey(name.replace(/^X_/, 'KC_')))
  /** SEND_STRING's argument: string literals and SS_ macros, one after the other. */
  function sendString(text: string): MacroStep[] | undefined {
    const steps: MacroStep[] = []
    let at = 0
    while (at < text.length) {
      const rest = text.slice(at)
      const space = /^\s+/.exec(rest)
      if (space) {
        at += space[0].length
        continue
      }
      const literal = /^"(?:[^"\\]|\\.)*"/.exec(rest)
      if (literal) {
        steps.push(...textToSteps(unescapeC(literal[0])))
        at += literal[0].length
        continue
      }
      const call = /^(SS_\w+)\s*\(/.exec(rest)
      if (!call) return undefined
      const inner = parenthesized(text, at + call[0].length - 1)
      at += call[0].length + inner.length + 1
      const name = call[1]
      if (name === 'SS_DELAY') steps.push({ DelayMs: Number(inner) || 0 })
      else if (name === 'SS_TAP' || name === 'SS_DOWN' || name === 'SS_UP') {
        const keys = usages(inner.trim())
        if (!keys) return undefined
        if (name === 'SS_DOWN') steps.push(...keys.map((usage) => ({ Press: usage })))
        else if (name === 'SS_UP') steps.push(...keys.map((usage) => ({ Release: usage })))
        else steps.push(...keys.map((usage) => ({ Press: usage })), ...[...keys].reverse().map((usage) => ({ Release: usage })))
      } else if (SS_MODS[name]) {
        const mod = usages(SS_MODS[name])![0]
        const held = sendString(inner)
        if (!held) return undefined
        steps.push({ Press: mod }, ...held, { Release: mod })
      } else return undefined
    }
    return steps
  }
  const steps: MacroStep[] = []
  for (const { fn, arg } of calls) {
    if (fn === 'SEND_STRING' || fn === 'send_string') {
      const more = sendString(arg)
      if (!more) return undefined
      steps.push(...more)
      continue
    }
    if (fn === 'wait_ms') {
      steps.push({ DelayMs: Number(arg) || 0 })
      continue
    }
    const keys = reader.macroKeys(parseKey(arg))
    if (!keys) return undefined
    if (fn.startsWith('tap_code')) steps.push(...keys.map((usage) => ({ Press: usage })), ...[...keys].reverse().map((usage) => ({ Release: usage })))
    else if (fn.startsWith('register_code')) steps.push(...keys.map((usage) => ({ Press: usage })))
    else steps.push(...[...keys].reverse().map((usage) => ({ Release: usage })))
  }
  return steps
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
  // How the lights start, for keyboards older than keyboard.json's rgb_matrix.default.
  const number = (name: string) => (defines.has(name) && /^\d+$/.test(defines.get(name)!) ? Number(defines.get(name)) : undefined)
  const start = (prefix: 'RGB_MATRIX' | 'RGBLIGHT', modePrefix: string): QmkLightStart => {
    const mode = defines.get(`${prefix}_DEFAULT_MODE`)
    const found: QmkLightStart = {
      animation: mode?.replace(modePrefix, '').toLowerCase(),
      hue: number(`${prefix}_DEFAULT_HUE`),
      sat: number(`${prefix}_DEFAULT_SAT`),
      val: number(`${prefix}_DEFAULT_VAL`),
      speed: number(`${prefix}_DEFAULT_SPD`),
    }
    return Object.fromEntries(Object.entries(found).filter(([, value]) => value !== undefined))
  }
  const matrixStart = start('RGB_MATRIX', 'RGB_MATRIX_')
  const matrixLimit = number('RGB_MATRIX_MAXIMUM_BRIGHTNESS')
  if (Object.keys(matrixStart).length || matrixLimit !== undefined) board.rgb_matrix = { ...(Object.keys(matrixStart).length ? { default: matrixStart } : {}), ...(matrixLimit !== undefined ? { max_brightness: matrixLimit } : {}) }
  const glowStart = start('RGBLIGHT', 'RGBLIGHT_MODE_')
  const glowLimit = number('RGBLIGHT_LIMIT_VAL')
  const glowCount = number('RGBLIGHT_LED_COUNT') ?? number('RGBLED_NUM')
  if (Object.keys(glowStart).length || glowLimit !== undefined || glowCount !== undefined) {
    board.rgblight = {
      ...(Object.keys(glowStart).length ? { default: glowStart } : {}),
      ...(glowLimit !== undefined ? { max_brightness: glowLimit } : {}),
      ...(glowCount !== undefined ? { led_count: glowCount } : {}),
    }
  }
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

const encodersOf = (list: QmkEncoder[] | undefined): Encoder[] =>
  (list ?? []).map((encoder) => encoderOnPins({ a: pinOf(encoder.pin_a)!, b: pinOf(encoder.pin_b)!, steps_per_detent: encoder.resolution ?? 4 }))

export function fromQmk(keyboard: QmkKeyboard, keymap: QmkKeymap | undefined): { definition: Definition } & Imported {
  const mcu = mcuOf(keyboard)
  const notes: string[] = []
  const left = wiringOf(keyboard.matrix_pins, keyboard.diode_direction)
  const split = !!keyboard.split?.enabled
  const right = split ? wiringOf(keyboard.split?.matrix_pins?.right ?? keyboard.matrix_pins, keyboard.diode_direction) : undefined
  const hardware = (matrix: MatrixConfig, encoders: Encoder[], link: LinkConfig | null): HardwareConfig => ({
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
    // An empty one (Vial keeps sixteen whether used or not) is no macro.
    if (steps.length) reader.numberMacro(index, steps)
  }
  for (const [number, dance] of keymap?.tapDances ?? []) reader.numberDance(number, dance)
  for (const macro of keymap?.userMacros ?? []) {
    const steps = macroOf(macro.calls, reader)
    if (steps?.length) reader.nameMacro(macro.name, steps)
  }
  // Vial's keys are by matrix place; the layout says which place each of its keys is.
  const writtenLayers = keymap?.matrix ? keymap.matrix.map((rows) => keys.map((key) => rows[key.matrix[0]]?.[key.matrix[1]] ?? 'KC_NO')) : (keymap?.layers ?? [])
  const layers: Action[][] = writtenLayers.map((written, layerIndex) => {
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
  const chains = lightPin === undefined ? [] : chainsOf(keyboard, lightPin, layout, halves, positionOf, (text) => reader.note(text))
  chains.slice(1).forEach((lights, h) => lights && (halves[h + 1].lighting = lights))

  return {
    definition: {
      schema: DEFINITION_SCHEMA,
      name: keyboard.keyboard_name || keymap?.keyboard || 'Keyboard from QMK',
      controller: CONTROLLERS[keyboard.development_board ?? ''] ?? 'generic',
      mcu,
      halves,
      layout,
      keymap: keymapOf(fitLayers(layers, layout.length, reader), reader, combos),
      lighting: chains[0],
    },
    source: 'QMK',
    notes: [...notes, ...(keymap?.notes ?? []), ...reader.summary()],
  }
}

/**
 * Each half's light chain. With an rgb_matrix layout every light keeps its
 * place, under its key or as underglow; rgblight's strip goes in a ring
 * around each half. The halves split the chain as split_count says.
 */
function chainsOf(
  keyboard: QmkKeyboard,
  pin: Pin,
  layout: KeyGeometry[],
  halves: Half[],
  positionOf: (matrix: [number, number]) => number | undefined,
  note: (text: string) => void,
): (LightingConfig | undefined)[] {
  const starts = offsets(halves)
  const zoneOf = (start: QmkLightStart | undefined, otherwise: string): LightZone => ({
    effect: qmkEffect(start?.animation ?? otherwise, note),
    hue: start?.hue ?? 0,
    sat: start?.sat ?? 255,
    val: start?.val ?? 255,
    speed: start?.speed ?? 128,
  })
  /** How many of `total` lights each half drives. */
  const shares = (total: number, split?: number[]) => split ?? (halves.length > 1 ? [Math.ceil(total / 2), Math.floor(total / 2)] : [total])
  const matrix = keyboard.rgb_matrix
  if (matrix?.layout?.length) {
    // QMK's own first: its default effect is a rainbow from left to right.
    const zone = zoneOf(matrix.default, 'cycle_left_right')
    const counts = shares(matrix.layout.length, matrix.split_count)
    let from = 0
    return halves.map((_, h) => {
      const own = matrix.layout!.slice(from, (from += counts[h] ?? 0))
      if (!own.length) return undefined
      const leds = own.map((light) => {
        const position = light.matrix && positionOf(light.matrix)
        return position !== undefined && layout[position]?.w ? underKey(layout, position) : atQmkPoint(layout, light.x, light.y)
      })
      return chain(pin, leds, zone, matrix.max_brightness)
    })
  }
  const glow = keyboard.rgblight
  if (glow?.led_count) {
    const zone = zoneOf(glow.default, 'static_light')
    const counts = shares(glow.led_count, glow.split_count)
    return halves.map((half, h) => {
      const count = counts[h] ?? 0
      if (!count) return undefined
      const positions = Array.from({ length: localPositions(half.hardware) }, (_, i) => starts[h] + i)
      return chain(pin, ringAround(layout, positions, count), zone, glow.max_brightness)
    })
  }
  return []
}
