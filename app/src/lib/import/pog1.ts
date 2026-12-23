// The pog.json of POG v1 (github.com/JanLunge/pog), the configurator for
// KMK: wiring, the picture and a keymap of KMK key names such as `KC.LT(1, KC.SPC)`.
//
// KMK numbers a matrix's keys row by row (`row * columns + column`) as this
// firmware does, and on a split the right half's after the left's.
// `coordMap` says which of those numbers each place in the keymap is.

import { DEFINITION_SCHEMA, encoderOnPins, localPositions, type Definition, type Half } from '../definition'
import type { Combo, Encoder, HardwareConfig, LightZone, LinkConfig, MatrixConfig, Pin } from '../protocol'
import { NO_SCAN } from '../protocol'
import { buildLayout, fitLayers, gridKey, keymapOf, offsets, type Imported, type PlacedKey } from './build'
import { chain, kmkEffect, ringAround } from './lights'
import { KeyReader, type Node } from './keys'

interface Pog1Key extends PlacedKey {
  idx?: number
  directPinIndex?: number
  coordMapIndex?: number
  matrix?: [number, number]
  variant?: [number, number]
  encoderIndex?: number
}

export interface Pog1Config {
  name?: string
  controller?: string
  keyboardType?: 'normal' | 'splitBLE' | 'splitSerial' | 'splitOnewire'
  wiringMethod?: 'matrix' | 'direct'
  diodeDirection?: 'ROW2COL' | 'COL2ROW' | ''
  rowPins?: string[]
  colPins?: string[]
  directPins?: string[]
  pinPrefix?: 'board' | 'gp' | 'none' | 'quickpin'
  encoders?: { pad_a: string; pad_b: string }[]
  layouts?: { name: string; variants: string[]; selected: number }[]
  keys?: Pog1Key[]
  keymap?: (string | null | undefined)[][]
  encoderKeymap?: [string, string][][]
  layers?: { name: string }[]
  coordMap?: string[][]
  splitPinA?: string
  splitPinB?: string
  splitFlip?: boolean
  splitUartFlip?: boolean
  rgbPin?: string
  rgbNumLeds?: number | string
  rgbOptions?: { animationMode?: number; hueDefault?: number; satDefault?: number; valDefault?: number; animationSpeed?: number }
  combos?: { type: 'chord' | 'sequence'; keys: string[]; result: string; timeout?: number }[]
}

/** A pog.json, told apart from other JSON by its fields. */
export const isPog1 = (data: unknown): data is Pog1Config =>
  !!data && typeof data === 'object' && Array.isArray((data as Pog1Config).keymap) && ('wiringMethod' in data || 'pinPrefix' in data || 'coordMap' in data)

/** POG v1's controllers by their id in that app; the rest are drawn as a plain chip. */
const CONTROLLERS: Record<string, string> = { 'pi-pico': 'pico' }

/** A pin as written in the file, as a GPIO number. */
function pinOf(text: string | undefined, prefix: Pog1Config['pinPrefix']): Pin | undefined {
  const value = (text ?? '').trim()
  if (!value) return undefined
  if ((prefix ?? 'gp') === 'gp' && /^\d+$/.test(value)) return Number(value)
  const gp = /^(?:board\.)?GP(\d+)$/i.exec(value)
  if (gp) return Number(gp[1])
  if (prefix === 'quickpin') throw new Error('This pog.json names its pins by place on a Pro Micro (quickpin). Set its pins to GP numbers in POG v1 first.')
  throw new Error(`The pin “${value}” is not a GP pin. Only RP2040 boards with GP pins can be brought over.`)
}

const pins = (list: string[] | undefined, prefix: Pog1Config['pinPrefix']) =>
  (list ?? []).map((pin) => pinOf(pin, prefix)).filter((pin): pin is Pin => pin !== undefined)

export function fromPog1(config: Pog1Config): { definition: Definition } & Imported {
  const prefix = config.pinPrefix
  const split = (config.keyboardType ?? 'normal') !== 'normal'
  if (config.keyboardType === 'splitBLE') throw new Error('This keyboard’s halves talk by Bluetooth, which its RP2040 boards cannot do here. Import it as two halves with a cable instead.')

  // --- Wiring, the same on both halves (KMK runs one file on both) ---
  let matrix: MatrixConfig
  let perHalf: number
  let rows: Pin[] = []
  let cols: Pin[] = []
  if ((config.wiringMethod ?? 'matrix') === 'matrix') {
    rows = pins(config.rowPins, prefix)
    cols = pins(config.colPins, prefix)
    if (!rows.length || !cols.length) throw new Error('This pog.json has no row or column pins.')
    matrix = { Matrix: { rows, cols, diodes: config.diodeDirection === 'ROW2COL' ? 'Row2Col' : 'Col2Row' } }
    perHalf = rows.length * cols.length
  } else {
    const direct = pins(config.directPins, prefix)
    if (!direct.length) throw new Error('This pog.json has no key pins.')
    matrix = { Direct: { pins: direct, active_high: false } }
    perHalf = direct.length
  }
  const encoders: Encoder[] = (config.encoders ?? [])
    .map((encoder) => ({ a: pinOf(encoder.pad_a, prefix), b: pinOf(encoder.pad_b, prefix) }))
    .filter((encoder): encoder is { a: Pin; b: Pin } => encoder.a !== undefined && encoder.b !== undefined)
    .map((encoder) => encoderOnPins({ ...encoder, steps_per_detent: 4 }))

  const hardware = (link: LinkConfig | null, offset: number, ownMatrix = matrix, knobs = encoders): HardwareConfig => ({
    matrix: ownMatrix,
    reserved_pins: [],
    debounce_ms: 5,
    encoders: knobs,
    split: link ? { Half: { link, offset } } : 'None',
    scan: NO_SCAN,
  })
  const notes: string[] = []
  let halves: Half[]
  if (!split) halves = [{ hardware: hardware(null, 0) }]
  else {
    const a = pinOf(config.splitPinA, prefix)
    const b = pinOf(config.splitPinB, prefix)
    if (a === undefined) throw new Error('This split keyboard has no pin for the cable between its halves.')
    let left: LinkConfig
    let right: LinkConfig
    if (config.keyboardType === 'splitSerial' && b !== undefined) {
      // A straight cable: each pin reaches the same pin on the other half, so one half sends on A, the other on B.
      const [tx, rx] = config.splitUartFlip ? [b, a] : [a, b]
      left = { Uart: { tx, rx } }
      right = { Uart: { tx: rx, rx: tx } }
      notes.push('The cable’s two wires were set up as a straight cable. If the halves do not find each other, swap them in Hardware.')
    } else {
      left = { Wire: { pin: a } }
      right = { Wire: { pin: a } }
    }
    // KMK's split_flip: the right half is the same board turned over, its columns the other way round.
    const rightMatrix: MatrixConfig = config.splitFlip && 'Matrix' in matrix ? { Matrix: { ...matrix.Matrix, cols: [...cols].reverse() } } : matrix
    if (encoders.length) notes.push('The knobs were put on the left half.')
    halves = [{ hardware: hardware(left, 0, matrix, encoders) }, { hardware: hardware(right, 0, rightMatrix, []) }]
    halves[1].hardware.split = { Half: { link: right, offset: offsets(halves)[1] } }
  }
  const starts = offsets(halves)

  /** KMK's number for a key (left half first) as this firmware's position. */
  const positionOf = (number: number): number | undefined => {
    if (number < 0) return undefined
    if (number < perHalf) return number
    if (split && number < 2 * perHalf) return starts[1] + number - perHalf
    return undefined
  }
  // Which KMK key number each place in the keymap is.
  const coordMap = (config.coordMap ?? []).flat().filter((entry) => entry !== 'spc' && entry.trim() !== '').map((entry) => Number.parseInt(entry, 10))
  const keymapToPosition = (index: number) => positionOf(coordMap.length ? (coordMap[index] ?? -1) : index)

  // --- The picture ---
  const chosen = (key: Pog1Key) => !key.variant || (config.layouts?.[key.variant[0]]?.selected ?? 0) === key.variant[1]
  const placed = new Map<number, PlacedKey>()
  for (const key of (config.keys ?? []).filter(chosen)) {
    const index = key.idx ?? key.coordMapIndex ?? key.directPinIndex
    if (typeof index !== 'number' || typeof key.encoderIndex === 'number') continue
    const position = keymapToPosition(index)
    if (position !== undefined && !placed.has(position)) placed.set(position, key)
  }
  if (!placed.size) for (let i = 0; i < perHalf * halves.length; i++) placed.set(positionOf(i)!, gridKey(i, 'Matrix' in matrix ? cols.length : 10))
  const layout = buildLayout(halves, placed)

  // --- The keymap ---
  const layerOf = (node: Node) => (node.kind === 'num' ? node.value : undefined)
  const reader = new KeyReader('kmk', layerOf, { flavor: 'HoldPreferred', tapping_term_ms: 300, require_prior_idle_ms: 0 })
  const knobStart = starts[0] + perHalf
  const layers = (config.keymap ?? []).map((keys, layerIndex) => {
    const layer = new Array(layout.length)
    keys.forEach((text, index) => {
      const position = keymapToPosition(index)
      if (position !== undefined) layer[position] = reader.action(text)
    })
    // KMK keeps a knob's two turns apart from the keys: counter-clockwise first, as here.
    config.encoderKeymap?.[layerIndex]?.forEach((turns, knob) => {
      if (knob >= encoders.length) return
      layer[knobStart + 2 * knob] = reader.action(turns[0])
      layer[knobStart + 2 * knob + 1] = reader.action(turns[1])
    })
    return layer
  })

  // --- Combos name keys by what they type; here they go by place, on the first layer ---
  const combos: Combo[] = []
  for (const combo of config.combos ?? []) {
    const keys = combo.keys.map((text) => {
      const wanted = JSON.stringify(reader.action(text))
      return layers[0]?.findIndex((action: unknown) => JSON.stringify(action) === wanted)
    })
    if (keys.some((position) => position === undefined || position < 0)) {
      reader.note('A combo whose keys are not on the first layer was left out.')
      continue
    }
    combos.push({ keys: keys as number[], action: reader.action(combo.result), timeout_ms: combo.timeout ?? 50, ...(combo.type === 'sequence' ? { sequence: true } : {}) })
  }

  // KMK's RGB strip: every half drives one of its own, the same length, as KMK runs one file on both.
  const rgbPin = pinOf(config.rgbPin, prefix)
  const count = Number(config.rgbNumLeds) || 0
  const options = config.rgbOptions
  const zone: LightZone = {
    effect: kmkEffect(options?.animationMode, (text) => reader.note(text)),
    hue: options?.hueDefault ?? 0,
    sat: options?.satDefault ?? 255,
    val: options?.valDefault ?? 255,
    speed: Math.min(255, Math.max(0, Math.round((options?.animationSpeed ?? 1) * 25))),
  }
  const chains = rgbPin === undefined || !count ? [] : halves.map((half, h) => chain(rgbPin, ringAround(layout, Array.from({ length: localPositions(half.hardware) }, (_, i) => starts[h] + i), count), zone))
  if (chains[1]) halves[1].lighting = chains[1]
  const lighting = chains[0]
  return {
    definition: {
      schema: DEFINITION_SCHEMA,
      name: config.name || 'Keyboard from POG v1',
      controller: CONTROLLERS[config.controller ?? ''] ?? 'generic',
      mcu: 'Rp2040',
      halves,
      layout,
      keymap: keymapOf(fitLayers(layers, layout.length, reader), reader, combos),
      lighting,
    },
    source: 'POG v1 (KMK)',
    notes: [...notes, ...reader.summary()],
  }
}
