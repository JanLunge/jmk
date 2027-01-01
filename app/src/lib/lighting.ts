// Helpers for the RGB lights: where a light sits in the picture and how the
// firmware's colour numbers map to what a screen shows.

import { bounds, hasKey } from './layout'
import type { Action, ColorOrder, HardwareConfig, KeyGeometry, LayerLight, Led, LightingConfig, LightZone, Mcu, Pin } from './protocol'
import { UNDERGLOW } from './protocol'

const span = (layout: KeyGeometry[]) => {
  const box = bounds(layout)
  return { box, size: Math.max(box.w, box.h, 1) }
}

/** The firmware's coordinates (0..255 across the longer side) for the middle of a key. */
export function placeAtKey(layout: KeyGeometry[], pos: number): { x: number; y: number } {
  const key = layout[pos]
  const { box, size } = span(layout)
  if (!hasKey(key)) return { x: 0, y: 0 }
  const scale = (value: number) => Math.max(0, Math.min(255, Math.round((value / size) * 255)))
  return { x: scale(key.x + key.w / 2 - box.x), y: scale(key.y + key.h / 2 - box.y) }
}

/** Where a light is drawn, in the layout's own units. */
export function drawnAt(layout: KeyGeometry[], led: Led): { x: number; y: number } {
  const { box, size } = span(layout)
  return { x: box.x + (led.x / 255) * size, y: box.y + (led.y / 255) * size }
}

/**
 * Underglow as it is usually built: the lights in a ring under the edge of
 * the keyboard, in chain order clockwise from the top left corner.
 */
export function ring(layout: KeyGeometry[], count: number): Led[] {
  const { box, size } = span(layout)
  const w = (box.w / size) * 255
  const h = (box.h / size) * 255
  const around = 2 * (w + h)
  return Array.from({ length: count }, (_, index) => {
    // Half a step in, so no light sits exactly on a corner.
    let along = ((index + 0.5) / count) * around
    let at: [number, number]
    if (along < w) at = [along, 0]
    else if ((along -= w) < h) at = [w, along]
    else if ((along -= h) < w) at = [w - along, h]
    else at = [0, h - (along - w)]
    return { key: UNDERGLOW, x: Math.round(at[0]), y: Math.round(at[1]) }
  })
}

/** One light under each key, in keymap order, as a start for placing them by hand. `skip` lists positions without a light (knobs). */
export function underKeys(layout: KeyGeometry[], count: number, skip: number[] = []): Led[] {
  const keys = layout.map((key, pos) => ({ key, pos })).filter(({ key, pos }) => hasKey(key) && !skip.includes(pos))
  if (!keys.length) return ring(layout, count)
  return Array.from({ length: count }, (_, index) => {
    const pos = keys[index % keys.length].pos
    return { key: pos, ...placeAtKey(layout, pos) }
  })
}

export type LightMode = 'underglow' | 'keys' | 'both'

export function lightMode(leds: Led[]): LightMode {
  const under = leds.filter((led) => led.key === UNDERGLOW).length
  return under === leds.length ? 'underglow' : under === 0 ? 'keys' : 'both'
}

/** The firmware's hue/saturation/brightness (0..255 each) as red, green, blue. Mirrors crates/jmk-device/src/lights.rs. */
/**
 * What a person calls each light: by the key it sits under (`keyName` gives
 * a key's label, if it has one), or as one of the underglow lights.
 */
export function lightNames(leds: Led[], keyName: (pos: number) => string | undefined): string[] {
  const under = leds.filter((led) => led.key === UNDERGLOW).length
  let glow = 0
  return leds.map((led, index) => {
    if (led.key === UNDERGLOW) return `Underglow, light ${++glow} of ${under}`
    const name = keyName(led.key)?.trim()
    return name ? `Under the ${name} key` : `Light ${index + 1}, under a key without a label`
  })
}

/** The light under a key, if one sits there. */
export const lightUnder = (leds: Led[], pos: number): number | undefined => {
  const index = leds.findIndex((led) => led.key === pos)
  return index < 0 ? undefined : index
}

export function hsvToRgb(hue: number, sat: number, val: number): [number, number, number] {
  if (sat === 0) return [val, val, val]
  const region = Math.floor(hue / 43)
  const rest = (hue - region * 43) * 6
  const p = Math.floor((val * (255 - sat)) / 255)
  const q = Math.floor((val * (255 - Math.floor((sat * rest) / 255))) / 255)
  const t = Math.floor((val * (255 - Math.floor((sat * (255 - rest)) / 255))) / 255)
  return ([[val, t, p], [q, val, p], [p, val, t], [p, q, val], [t, p, val], [val, p, q]] as [number, number, number][])[Math.min(region, 5)]
}

export function rgbToHsv(r: number, g: number, b: number): { hue: number; sat: number; val: number } {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const delta = max - min
  let hue = 0
  if (delta > 0) {
    if (max === r) hue = ((g - b) / delta + 6) % 6
    else if (max === g) hue = (b - r) / delta + 2
    else hue = (r - g) / delta + 4
  }
  return { hue: Math.round((hue / 6) * 255) % 256, sat: max === 0 ? 0 : Math.round((delta / max) * 255), val: max }
}

const hex = (rgb: number[]) => '#' + rgb.map((part) => Math.round(part).toString(16).padStart(2, '0')).join('')

/** A zone's colour at full brightness, for a colour picker. */
export const zoneHex = (zone: { hue: number; sat: number }) => hex(hsvToRgb(zone.hue, zone.sat, 255))

export function hexToHueSat(value: string): { hue: number; sat: number } {
  const parts = [1, 3, 5].map((at) => parseInt(value.slice(at, at + 2), 16))
  const { hue, sat } = rgbToHsv(parts[0], parts[1], parts[2])
  return { hue, sat }
}

/**
 * How a light looks on screen. A screen cannot be as dim as a light can, so
 * low levels are lifted: an LED at a tenth of its power is still plainly lit.
 */
export function shown(rgb: number[]): string {
  const peak = Math.max(...rgb)
  if (peak === 0) return '#000000'
  const lift = Math.sqrt(peak / 255) / (peak / 255)
  return hex(rgb.map((part) => Math.min(255, part * lift)))
}

/** Bytes as sent down the chain, back to red, green, blue. */
export const fromWire = (order: ColorOrder, bytes: number[]): number[] => (order === 'Grb' ? [bytes[1], bytes[0], bytes[2]] : bytes)

/** What lights start with: 30% brightness and a slow rainbow, each of 255. */
export const FIRST_BRIGHTNESS = 77
export const FIRST_SPEED = 20

/** Whether a key does something else on `layer` than on the base layer. One that does nothing there does not count. */
export function keyChanged(layers: Action[][], layer: number, pos: number): boolean {
  const there = layers[layer]?.[pos]
  if (!there || there === 'Transparent' || ('Basic' in there && there.Basic === 'None')) return false
  return JSON.stringify(there) !== JSON.stringify(layers[0][pos])
}

/** What the lights show on a layer, as the firmware works it out. `color` is the layer's, for a tint. */
export function zonesOn(light: LayerLight, base: Pick<LightingConfig, 'keys' | 'underglow'>, color: string | undefined): { keys: LightZone; underglow: LightZone } {
  if (typeof light === 'object') return light.Own
  const { keys, underglow } = base
  // Which keys those are is up to `keyChanged`.
  if (light === 'Keys' && color) return { keys: { ...keys, ...hexToHueSat(color), effect: 'Solid', val: keys.val || FIRST_BRIGHTNESS }, underglow }
  if (light === 'Base' || !color) return { keys, underglow }
  // A rainbow has every colour: in one it is steady.
  const tinted = (zone: LightZone): LightZone => ({ ...zone, ...hexToHueSat(color), effect: zone.effect === 'Rainbow' ? 'Solid' : zone.effect })
  return { keys: tinted(keys), underglow: tinted(underglow) }
}

/** What a zone shows when the app cannot see the lights themselves. */
export function zonePreview(zone: LightZone, limit: number): number[] {
  if (zone.effect === 'Off') return [0, 0, 0]
  return hsvToRgb(zone.hue, zone.effect === 'Rainbow' ? Math.max(zone.sat, 1) : zone.sat, zone.val).map((part) => Math.floor((part * limit) / 255))
}

// --- Keyboards whose lights are known -----------------------------------------------

/**
 * The Glove80's halves, as MoErgo wires them: matrix pins, the light chain's
 * data and power pins, and which key each light of the chain sits under.
 * From MoErgo's board files for ZMK (glove80_lh.dts, glove80_rh.dts and
 * glove80.dtsi in github.com/darknao/zmk, branch rgb-layer-24.12): the
 * chain order there is `pixel-lookup`, given in ZMK key positions, which
 * the matrix transform turns into rows and columns.
 */
const GLOVE80 = {
  // ZMK's key positions, row by row, as row and column of its matrix.
  zmk: [
    '0,0 0,1 0,2 0,3 0,4 0,9 0,10 0,11 0,12 0,13',
    '1,0 1,1 1,2 1,3 1,4 1,5 1,8 1,9 1,10 1,11 1,12 1,13',
    '2,0 2,1 2,2 2,3 2,4 2,5 2,8 2,9 2,10 2,11 2,12 2,13',
    '3,0 3,1 3,2 3,3 3,4 3,5 3,8 3,9 3,10 3,11 3,12 3,13',
    '4,0 4,1 4,2 4,3 4,4 4,5 0,6 1,6 2,6 2,7 1,7 0,7 4,8 4,9 4,10 4,11 4,12 4,13',
    '5,0 5,1 5,2 5,3 5,4 3,6 4,6 5,6 5,7 4,7 3,7 5,9 5,10 5,11 5,12 5,13',
  ]
    .join(' ')
    .split(' ')
    .map((rc) => rc.split(',').map(Number) as [number, number]),
  halves: [
    {
      side: 'left',
      rows: [26, 5, 6, 8, 7, 41],
      // ZMK's columns 0 to 6.
      cols: [40, 36, 38, 39, 37, 35, 33],
      firstCol: 0,
      data: 27,
      power: 31,
      chain: [52, 53, 54, 69, 70, 71, 15, 27, 39, 51, 4, 14, 26, 38, 50, 68, 3, 13, 25, 37, 49, 67, 2, 12, 24, 36, 48, 66, 1, 11, 23, 35, 47, 65, 0, 10, 22, 34, 46, 64],
    },
    {
      side: 'right',
      rows: [26, 5, 7, 40, 11, 12],
      // ZMK's columns 7 to 13.
      cols: [38, 36, 2, 39, 37, 35, 33],
      firstCol: 7,
      data: 13,
      power: 19,
      chain: [57, 56, 55, 74, 73, 72, 16, 28, 40, 58, 5, 17, 29, 41, 59, 75, 6, 18, 30, 42, 60, 76, 7, 19, 31, 43, 61, 77, 8, 20, 32, 44, 62, 78, 9, 21, 33, 45, 63, 79],
    },
  ],
}

/**
 * A keyboard in the catalogue of lights: what to call it, and whether this
 * board could be one. The catalogue is what the Lighting tab offers to set
 * the lights up from, so that nobody has to find pins and match lights to
 * keys on a keyboard someone has done that for already.
 */
export interface LightTemplate {
  id: string
  name: string
  /** The keyboard of the catalogue (lib/catalogue.ts) these lights are those of. */
  keyboard: string
  /** The setup was told this board is that keyboard. */
  said: boolean
  /** The lights as they sit on this board, if its wiring is this keyboard's. */
  lights?: KnownLights
}

/** Lights a keyboard is known to have: their pins, and the key position under each light in chain order. */
export interface KnownLights {
  name: string
  data: Pin
  power: Pin
  keys: number[]
}

const sameSet = (a: Pin[], b: Pin[]) => a.length === b.length && a.every((pin) => b.includes(pin))

/**
 * The lights of a board recognised by its wiring: a Glove80 half is an
 * nRF52840 with MoErgo's row and column pins. Positions follow this board's
 * own order of rows and columns and its offset in a split.
 */
export function knownLights(mcu: Mcu, hardware: HardwareConfig): KnownLights | undefined {
  if (mcu !== 'Nrf52840' || hardware.matrix === 'None' || !('Matrix' in hardware.matrix)) return undefined
  const { rows, cols } = hardware.matrix.Matrix
  const offset = hardware.split !== 'None' ? hardware.split.Half.offset : 0
  for (const half of GLOVE80.halves) {
    if (!sameSet(rows, half.rows) || !sameSet(cols, half.cols)) continue
    const keys = half.chain.map((zmk) => {
      const [row, col] = GLOVE80.zmk[zmk]
      return offset + rows.indexOf(half.rows[row]) * cols.length + cols.indexOf(half.cols[col - half.firstCol])
    })
    return { name: `Glove80 ${half.side} half`, data: half.data, power: half.power, keys }
  }
  return undefined
}

/** Lights under keys in a known chain order, each placed under its key. */
export const placedLights = (layout: KeyGeometry[], keys: number[]): Led[] => keys.map((key) => ({ key, ...placeAtKey(layout, key) }))

/** The lights once light `index` is placed at key `pos`: under it, or as underglow near it. */
export const placedAt = (layout: KeyGeometry[], leds: Led[], index: number, pos: number, asUnderglow: boolean): Led[] =>
  leds.map((led, i) => (i === index ? { key: asUnderglow ? UNDERGLOW : pos, ...placeAtKey(layout, pos) } : led))

/**
 * The lights once light `index` is dragged in the picture. Onto a key it sits
 * under that key, and a light that was there takes its old place; anywhere
 * else it is underglow. Undefined when there is no such light.
 */
export function movedLight(layout: KeyGeometry[], lights: Led[], index: number, to: { pos?: number; x: number; y: number }): Led[] | undefined {
  const leds = [...lights]
  const moved = leds[index]
  if (!moved) return undefined
  if (to.pos !== undefined && to.pos < layout.length) {
    const there = leds.findIndex((led, at) => at !== index && led.key === to.pos)
    if (there >= 0) leds[there] = moved
    leds[index] = { key: to.pos, ...placeAtKey(layout, to.pos) }
  } else {
    const box = bounds(layout)
    const size = Math.max(box.w, box.h, 1)
    const scale = (value: number) => Math.max(0, Math.min(255, Math.round((value / size) * 255)))
    leds[index] = { key: UNDERGLOW, x: scale(to.x - box.x), y: scale(to.y - box.y) }
  }
  return leds
}

/**
 * The catalogue of keyboards whose lights are known, each with its lights
 * where this board's wiring is that keyboard's. One that fits is suggested;
 * the others are listed so it is plain what the catalogue holds.
 */
export function lightTemplates(mcu: Mcu, hardware: HardwareConfig, model?: string): LightTemplate[] {
  const fitting = knownLights(mcu, hardware)
  return GLOVE80.halves.map((half) => {
    const name = `Glove80 ${half.side} half`
    return { id: `glove80-${half.side}`, name, keyboard: 'glove80', said: model === 'glove80', lights: fitting?.name === name ? fitting : undefined }
  })
}
