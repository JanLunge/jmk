// What the importers share: turning keys placed on a picture, each with the
// position it has on this firmware, into a layout, and fitting the layers.

import { localPositions, type Half, type Keymap } from '../definition'
import { NO_KEY, rotated } from '../layout'
import { ring } from '../lighting'
import type { Action, KeyGeometry, LightingConfig, Pin } from '../protocol'
import { LIMITS } from '../protocol'
import { knobSpot, noLighting } from '../session'
import type { KeyReader } from './keys'

/** A key as keyboard-layout-editor, QMK's info.json and POG v1 place it, in key units. */
export interface PlacedKey {
  x: number
  y: number
  w?: number
  h?: number
  r?: number
  rx?: number
  ry?: number
}

/** A file read into a keyboard, with what could not come along. */
export interface Imported {
  /** Where the file came from, for the person importing. */
  source: string
  notes: string[]
}

/** The keymap's layers fit what the firmware holds. */
export const MAX_LAYERS = 8

/** Where each half's positions start: after the other half's switches and knobs. */
export function offsets(halves: Half[]): number[] {
  let at = 0
  return halves.map((half) => {
    const start = at
    at += localPositions(half.hardware)
    return start
  })
}

/**
 * One shape per position. `placed` gives the keys that have a place in the
 * picture; every knob gets a spot of its own above the keys.
 */
export function buildLayout(halves: Half[], placed: Map<number, PlacedKey>): KeyGeometry[] {
  const starts = offsets(halves)
  const total = starts[starts.length - 1] + localPositions(halves[halves.length - 1].hardware)
  const layout: KeyGeometry[] = Array.from({ length: total }, () => ({ ...NO_KEY }))
  for (const [position, key] of placed) {
    if (position < 0 || position >= total) continue
    layout[position] = rotated({ x: key.x, y: key.y, w: key.w ?? 1, h: key.h ?? 1 }, key.r ?? 0, key.rx ?? 0, key.ry ?? 0)
  }
  halves.forEach((half, index) => {
    const first = starts[index] + localPositions(half.hardware) - 2 * half.hardware.encoders.length
    half.hardware.encoders.forEach((_, knob) => (layout[first + 2 * knob] = knobSpot(layout)))
  })
  return layout
}

/** Layers of exactly `total` positions each, at most as many as the firmware holds. */
export function fitLayers(layers: Action[][], total: number, reader: KeyReader): Action[][] {
  if (layers.length > MAX_LAYERS) reader.note(`The file has ${layers.length} layers; the first ${MAX_LAYERS} were kept.`)
  const kept = layers.slice(0, MAX_LAYERS)
  return (kept.length ? kept : [[]]).map((layer, index) =>
    Array.from({ length: total }, (_, position) => layer[position] ?? (index === 0 ? { Basic: 'None' } : 'Transparent')),
  )
}

export function keymapOf(layers: Action[][], reader: KeyReader, combos: Keymap['combos'] = []): Keymap {
  return {
    layers,
    profiles: reader.profiles,
    combos: combos.slice(0, LIMITS.combos),
    macros: reader.macros,
    macroNames: reader.macroNames,
  }
}

/** A light chain on `pin` with `count` lights, spread around the keyboard. */
export function lightsOf(pin: Pin, count: number, layout: KeyGeometry[]): LightingConfig {
  return { ...noLighting(), pin, leds: ring(layout, Math.min(count, LIMITS.leds)) }
}

/** A grid of key units, for files that place no keys. */
export const gridKey = (index: number, perRow: number): PlacedKey => ({ x: index % perRow, y: Math.floor(index / perRow) })

