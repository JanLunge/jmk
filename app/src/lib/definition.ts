// A keyboard written down as a file: what "Save as file" produces. Applying one to a keyboard configures it completely.

import { fromPointing } from './pointers'
import type { Action, Combo, Encoder, EncoderConfig, HardwareConfig, HoldTapProfile, KeyGeometry, LayerLight, LightingConfig, MacroStep, MatrixConfig, Mcu, Pin, Pointer, PointingConfig, TapDance } from './protocol'

/**
 * 2: a knob names its two contacts (`{ Ground: pin }` or a crossing of the
 * matrix) instead of two pins. Files of 1 still open; a configurator that
 * knows only 1 refuses files of 2 instead of misreading their knobs.
 */
export const DEFINITION_SCHEMA = 2

export interface Keymap {
  layers: Action[][]
  profiles: HoldTapProfile[]
  combos: Combo[]
  macros: MacroStep[][]
  /** What the user calls each macro; empty for one without a name. */
  macroNames?: string[]
  /** A colour number per layer (see layers.ts). */
  layerColors?: number[]
  /** Per layer: the layers, one bit each, that turn it on while all of them are on. */
  layersWith?: number[]
  /** What the lights show on each layer, where any differs from the base. */
  layerLights?: LayerLight[]
  /** What keys with a tap dance do, by its number. */
  tapDances?: TapDance[]
}

export interface Definition {
  schema: number
  name: string
  controller: string
  mcu: Mcu
  /**
   * One entry for a keyboard in one piece; central half first for a split.
   * `pointers` are that half's trackballs and trackpads. Files from before
   * them have `pointing` instead: one trackball (see `pointersOf`).
   */
  halves: Half[]
  /** One shape per key position, across both halves. */
  layout: KeyGeometry[]
  keymap: Keymap
  /** The key positions of the top, home and bottom row of letters, left to right. */
  letterRows?: number[][]
  /** RGB lights, if the keyboard has them. */
  lighting?: LightingConfig
}

export interface Half {
  hardware: HardwareConfig
  pointers?: Pointer[]
  pointing?: PointingConfig
  /** This half's own light chain. Left out on the first half, whose lights are `Definition.lighting`. */
  lighting?: LightingConfig
}

/**
 * A half's trackballs and trackpads, from a file of either age. A file from
 * protocol 27 to 30 has its pointers in a shape before; those are left out.
 */
export const pointersOf = (half?: Half): Pointer[] =>
  half?.pointers?.filter((pointer) => 'chip' in pointer.wiring) ?? (half?.pointing ? fromPointing(half.pointing) : [])

export function parseDefinition(text: string): Definition {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('This file is not valid JSON.')
  }
  const d = data as Partial<Definition>
  if (!d || typeof d !== 'object' || typeof d.schema !== 'number') throw new Error('This is not a JMK keyboard file.')
  if (d.schema > DEFINITION_SCHEMA) throw new Error('This file was made by a newer version of the configurator.')
  if (!Array.isArray(d.halves) || !d.halves.length || !Array.isArray(d.layout) || !d.keymap || !Array.isArray(d.keymap.layers)) {
    throw new Error('This keyboard file is incomplete.')
  }
  const definition = d as Definition
  for (const { hardware } of definition.halves) {
    // Files from before knobs in a matrix name the two pins of each knob.
    const encoders: (Encoder | EncoderConfig)[] = hardware.encoders
    hardware.encoders = encoders.map((encoder) => (isOnPins(encoder) ? encoderOnPins(encoder) : encoder))
  }
  return definition
}

const isOnPins = (encoder: Encoder | EncoderConfig): encoder is EncoderConfig => typeof encoder.a === 'number'

/** The knob whose two contacts each connect a pin of their own to ground. */
export const encoderOnPins = ({ a, b, steps_per_detent }: EncoderConfig): Encoder => ({ a: { Ground: a }, b: { Ground: b }, steps_per_detent })

/** The other way round, for firmware that knows no other knobs: nothing for a knob wired differently. */
export const pinsOfEncoder = ({ a, b, steps_per_detent }: Encoder): EncoderConfig[] =>
  'Ground' in a && 'Ground' in b ? [{ a: a.Ground, b: b.Ground, steps_per_detent }] : []

/** Number of keymap positions a definition's hardware produces. */
export function positionCount(halves: { hardware: HardwareConfig }[]): number {
  return halves.reduce((sum, half) => sum + localPositions(half.hardware), 0)
}

/** Switches in one group of a board's wiring. */
export function keyCount(part: MatrixConfig): number {
  if (part === 'None') return 0
  if ('Direct' in part) return part.Direct.pins.length
  const { rows, cols, diodes } = part.Matrix
  return rows.length * cols.length * (diodes === 'Both' ? 2 : 1)
}

/** Every group of switches on a board, in the order of their positions. */
export const wiringParts = (hardware: HardwareConfig): MatrixConfig[] => [hardware.matrix, ...(hardware.more ?? [])]

/** The pins one group of switches is on. */
export function partPins(part: MatrixConfig): Pin[] {
  if (part === 'None') return []
  return 'Direct' in part ? part.Direct.pins : [...part.Matrix.rows, ...part.Matrix.cols]
}

export const switchCount = (hardware: HardwareConfig) => wiringParts(hardware).reduce((sum, part) => sum + keyCount(part), 0)

export function localPositions(hardware: HardwareConfig): number {
  return switchCount(hardware) + 2 * hardware.encoders.length
}
