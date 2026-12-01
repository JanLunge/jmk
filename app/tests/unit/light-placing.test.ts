// Where the Lighting tab puts a light that is placed or dragged in the picture.
import { describe, expect, it } from 'vitest'
import { movedLight, placeAtKey, placedAt } from '../../src/lib/lighting'
import { UNDERGLOW } from '../../src/lib/protocol'

// Three keys in a row: the keyboard is 300 wide and 100 high.
const key = (x: number) => ({ x, y: 0, w: 100, h: 100, r: 0 })
const layout = [key(0), key(100), key(200)]
const leds = [
  { key: 0, ...placeAtKey(layout, 0) },
  { key: 1, ...placeAtKey(layout, 1) },
  { key: UNDERGLOW, x: 0, y: 0 },
]

describe('placing and dragging lights', () => {
  it('places a light under the key pressed, or as underglow by it', () => {
    expect(placedAt(layout, leds, 2, 2, false)[2]).toEqual({ key: 2, x: 213, y: 43 })
    expect(placedAt(layout, leds, 2, 2, true)[2]).toEqual({ key: UNDERGLOW, x: 213, y: 43 })
    expect(placedAt(layout, leds, 2, 2, false).slice(0, 2)).toEqual(leds.slice(0, 2))
  })

  it('moves a light onto a free key', () => {
    const moved = movedLight(layout, leds, 2, { pos: 2, x: 0, y: 0 })!
    expect(moved[2]).toEqual({ key: 2, ...placeAtKey(layout, 2) })
    expect(moved.slice(0, 2)).toEqual(leds.slice(0, 2))
    // The lights given are left as they were.
    expect(leds[2].key).toBe(UNDERGLOW)
  })

  it('swaps two lights when one is dropped on the other’s key', () => {
    const moved = movedLight(layout, leds, 0, { pos: 1, x: 150, y: 50 })!
    expect(moved[0]).toEqual({ key: 1, ...placeAtKey(layout, 1) })
    expect(moved[1]).toEqual(leds[0])
    expect(moved[2]).toEqual(leds[2])
  })

  it('makes a light dropped off the keys underglow, its place scaled to 0..255 across the longer side', () => {
    expect(movedLight(layout, leds, 1, { x: 150, y: 50 })![1]).toEqual({ key: UNDERGLOW, x: 128, y: 43 })
    // Beyond the keyboard it stays on its edge.
    expect(movedLight(layout, leds, 1, { x: -40, y: 400 })![1]).toEqual({ key: UNDERGLOW, x: 0, y: 255 })
    // A position past the keymap counts as off the keys.
    expect(movedLight(layout, leds, 1, { pos: 9, x: 300, y: 0 })![1]).toEqual({ key: UNDERGLOW, x: 255, y: 0 })
  })

  it('leaves the lights alone when there is no such light', () => {
    expect(movedLight(layout, leds, 5, { pos: 0, x: 0, y: 0 })).toBeUndefined()
  })
})
