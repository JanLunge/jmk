// Light chains from other firmware: where each light sits, and the effect
// and colour the keyboard starts with.
//
// The lights here are placed in 0..255 across the keyboard's longer side,
// under a key (`key` its position) or as underglow. Every half drives its
// own chain.

import { bounds, hasKey } from '../layout'
import { placeAtKey } from '../lighting'
import type { Effect, KeyGeometry, Led, LightingConfig, LightZone, Pin } from '../protocol'
import { LIMITS, UNDERGLOW } from '../protocol'
import { noLighting } from '../session'

/** Points in the layout's own units (hundredths of a key) as the firmware's light coordinates. */
function toLight(layout: KeyGeometry[], x: number, y: number): { x: number; y: number } {
  const box = bounds(layout)
  const size = Math.max(box.w, box.h, 1)
  const scale = (value: number) => Math.max(0, Math.min(255, Math.round((value / size) * 255)))
  return { x: scale(x - box.x), y: scale(y - box.y) }
}

/** `count` lights in a ring under the edge of the keys at `positions`, clockwise from their top left. */
export function ringAround(layout: KeyGeometry[], positions: number[], count: number): Led[] {
  const own = positions.map((pos) => layout[pos]).filter(hasKey)
  const box = bounds(own.length ? own : layout)
  const around = 2 * (box.w + box.h)
  return Array.from({ length: count }, (_, index) => {
    let along = ((index + 0.5) / count) * around
    let at: [number, number]
    if (along < box.w) at = [along, 0]
    else if ((along -= box.w) < box.h) at = [box.w, along]
    else if ((along -= box.h) < box.w) at = [box.w - along, box.h]
    else at = [0, box.h - (along - box.w)]
    return { key: UNDERGLOW, ...toLight(layout, box.x + at[0], box.y + at[1]) }
  })
}

/** A light under the key at `position`. */
export const underKey = (layout: KeyGeometry[], position: number): Led => ({ key: position, ...placeAtKey(layout, position) })

/** A light at QMK's rgb_matrix coordinates: 0..224 across the keyboard, 0..64 down. */
export function atQmkPoint(layout: KeyGeometry[], x: number, y: number): Led {
  const box = bounds(layout)
  return { key: UNDERGLOW, ...toLight(layout, box.x + (x / 224) * box.w, box.y + (y / 64) * box.h) }
}

/** A chain on `pin` with these lights; both zones start with `zone`. */
export function chain(pin: Pin, leds: Led[], zone: LightZone, limit?: number): LightingConfig {
  const base = noLighting()
  return {
    ...base,
    pin,
    leds: leds.slice(0, LIMITS.leds),
    limit: limit === undefined ? base.limit : Math.max(1, Math.min(255, Math.round(limit))),
    keys: { ...zone },
    underglow: { ...zone },
  }
}

/** QMK's effect names (rgb_matrix and rgblight), by what comes closest here. */
export function qmkEffect(name: string | undefined, note: (text: string) => void): Effect {
  const effect = (name ?? '').toLowerCase()
  if (!effect || effect === 'none') return 'Off'
  if (effect === 'solid_color' || effect === 'static_light' || effect === 'alphas_mods') return 'Solid'
  if (effect === 'breathing') return 'Breathing'
  if (effect.includes('reactive')) return 'Reactive'
  if (/splash|nexus|wide|cross|ripple/.test(effect)) return 'Ripple'
  if (/rainbow|cycle|band|swirl|mood|pinwheel|spiral|beacon|flower|hue|gradient|christmas|twinkle|raindrops|pixel|digital_rain|snake|knight/.test(effect)) {
    if (!/rainbow|cycle/.test(effect)) note(`The light effect ${effect} became the rainbow, the closest here.`)
    return 'Rainbow'
  }
  note(`The light effect ${effect} became a solid colour.`)
  return 'Solid'
}

/** KMK's RGB animation modes, as POG v1 stores them: off, static, static standby, breathing, rainbow, breathing rainbow, knight, swirl. */
export function kmkEffect(mode: number | undefined, note: (text: string) => void): Effect {
  switch (mode ?? 0) {
    case 0:
      return 'Off'
    case 1:
    case 2:
      return 'Solid'
    case 3:
      return 'Breathing'
    case 4:
    case 5:
    case 7:
      return 'Rainbow'
    default:
      note('The knight light animation became a solid colour.')
      return 'Solid'
  }
}
