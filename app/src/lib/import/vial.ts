// Vial's files: the layout its app saves (.vil), with what a person changed
// in Vial (keys, knobs, macros, tap dances, combos), and the keyboard's
// vial.json, which describes the keys for Vial but names no pins. Both go
// with the keyboard's QMK files, which hold the wiring.

import type { QmkKeymap } from './qmk'

const isObject = (data: unknown): data is Record<string, unknown> => !!data && typeof data === 'object' && !Array.isArray(data)

/** A layout saved by Vial's app ("Save current layout", a .vil file). */
export interface VialLayout {
  version?: number
  uid?: number
  /** Per layer, per matrix row, per column: the key, or -1 where the matrix has none. */
  layout: (string | number)[][][]
  /** Per layer, per knob: counter-clockwise, then clockwise. */
  encoder_layout?: (string | number)[][][]
  /** Per macro, its steps: `["text", "hi"]`, `["tap", "KC_A", …]`, `["down", …]`, `["up", …]`, `["delay", 100]`. */
  macro?: unknown[]
  /** Per tap dance: on tap, on hold, on double tap, on tap and hold, tapping term in ms. */
  tap_dance?: unknown[][]
  /** Per combo: up to four keys, then what they do together. */
  combo?: unknown[][]
  key_override?: unknown[]
  vial_protocol?: number
  via_protocol?: number
}

export const isVialLayout = (data: unknown): data is VialLayout =>
  isObject(data) &&
  Array.isArray(data.layout) &&
  Array.isArray(data.layout[0]) &&
  Array.isArray((data.layout[0] as unknown[])[0]) &&
  ('vial_protocol' in data || 'via_protocol' in data || 'uid' in data || 'encoder_layout' in data || 'macro' in data)

/** A keyboard's vial.json: its keys for Vial's picture, without pins. */
export const isVialJson = (data: unknown): data is { name?: string } =>
  isObject(data) && isObject(data.matrix) && isObject(data.layouts) && Array.isArray(data.layouts.keymap)

const NONE = new Set(['KC_NO', 'KC_TRNS', 'KC_TRANSPARENT', '_______', 'XXXXXXX', ''])

/**
 * A key as Vial writes it, in the words QMK's keymaps use: `LT1(KC_A)` is
 * `LT(1, KC_A)`, -1 is no key, and a code without a name stays a number.
 */
function keyOf(code: unknown, dances: Map<number, string>): string {
  if (code === -1 || code === null || code === undefined) return 'KC_NO'
  if (typeof code === 'number') return `0x${code.toString(16)}`
  let text = String(code).trim()
  text = text.replace(/\bLT(\d+)\(/g, 'LT($1, ')
  const dance = /^TD\((\d+)\)$/.exec(text)
  if (dance) return dances.get(Number(dance[1])) ?? text
  return text
}

/** The keymap a .vil holds, by matrix place: the keyboard's QMK files say where each place is. */
export function keymapOfVial(vial: VialLayout): QmkKeymap {
  const notes: string[] = []
  // Tap dances. One that only taps and holds becomes a plain key or a
  // hold-tap, which every firmware has; one with a double tap stays a tap dance.
  const dances = new Map<number, string>()
  const tapDances: NonNullable<QmkKeymap['tapDances']> = new Map()
  for (const [index, dance] of (vial.tap_dance ?? []).entries()) {
    if (!Array.isArray(dance)) continue
    const [tap, hold, double, tapHold, term] = dance.map((part, at) => (at < 4 ? keyOf(part, new Map()) : part)) as [string, string, string, string, unknown]
    const time = typeof term === 'number' && term > 0 ? term : undefined
    if (!NONE.has(double) || !NONE.has(tapHold)) {
      const slot = (key: string) => (NONE.has(key) ? '' : key)
      tapDances.set(index, { taps: [slot(tap), slot(double)], holds: [slot(hold), slot(tapHold)], term: time })
      continue
    }
    if (NONE.has(tap) && NONE.has(hold)) continue
    dances.set(index, NONE.has(hold) ? tap : `HT(${tap}, ${hold}${time ? `, tap_time=${time}` : ''})`)
  }

  let matrix = vial.layout.map((rows) => rows.map((row) => row.map((code) => keyOf(code, dances))))
  let encoders = vial.encoder_layout?.map((knobs) => knobs.map((turns) => [keyOf(turns?.[0], dances), keyOf(turns?.[1], dances)] as [string, string]))
  // Vial saves every layer the keyboard has room for, most of them empty: those at the end are no layers.
  const used = (layer: number) =>
    matrix[layer].some((row) => row.some((key) => !NONE.has(key))) || !!encoders?.[layer]?.some((turns) => turns.some((key) => !NONE.has(key)))
  let count = matrix.length
  while (count > 1 && !used(count - 1)) count--
  matrix = matrix.slice(0, count)
  encoders = encoders?.slice(0, count)

  // Macros in the words of QMK's keymap.json. Vial taps the keys of one step one after another.
  const macros: NonNullable<QmkKeymap['macros']> = (vial.macro ?? []).map((macro) => {
    if (typeof macro === 'string') return macro ? [macro] : []
    if (!Array.isArray(macro)) return []
    return macro.flatMap((step): NonNullable<QmkKeymap['macros']>[number] => {
      if (!Array.isArray(step)) return []
      const [kind, ...args] = step
      if (kind === 'text') return [String(args[0] ?? '')]
      if (kind === 'delay') return [{ action: 'delay', duration: Number(args[0]) || 0 }]
      const keys = args.map((code) => keyOf(code, dances))
      if (kind === 'tap') return keys.map((key) => ({ action: 'tap', keycodes: [key] }))
      if (kind === 'down' || kind === 'up') return [{ action: kind, keycodes: keys }]
      return []
    })
  })

  const combos = (vial.combo ?? []).flatMap((combo) => {
    if (!Array.isArray(combo) || combo.length < 2) return []
    const codes = combo.map((code) => keyOf(code, dances))
    const action = codes[codes.length - 1]
    const keys = codes.slice(0, -1).filter((key) => !NONE.has(key))
    return keys.length >= 2 && !NONE.has(action) ? [{ keys, action }] : []
  })

  const overrides = (vial.key_override ?? []).filter((override) => isObject(override) && !NONE.has(String(override.trigger ?? 'KC_NO')))
  if (overrides.length) notes.push(`Key overrides have no place in this firmware; ${overrides.length === 1 ? 'one was' : `${overrides.length} were`} left out.`)

  return { layers: [], matrix, encoders, macros, combos, notes, tapDances }
}
