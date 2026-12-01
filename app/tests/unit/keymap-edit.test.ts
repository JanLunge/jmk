// The Keymap tab's arithmetic: the knobs' places, the key typing moves on to,
// and what typing or placing letters makes of a key.
import { describe, expect, it } from 'vitest'
import { knobsAt, letterOn, nextKey, typedKey, typedOn, wantsLetters } from '../../src/lib/keymap'
import { NO_KEY } from '../../src/lib/layout'
import type { Action } from '../../src/lib/protocol'

const key = (x: number, y: number) => ({ x, y, w: 100, h: 100, r: 0 })
const holdTap: Action = { HoldTap: { hold: { Key: 0xe0 }, tap: { Key: 0x04 }, profile: 0 } }

describe('the keymap editor', () => {
  it('puts the knobs after the switches, two positions each', () => {
    expect(knobsAt(10, 2)).toEqual([
      { index: 0, ccw: 6, cw: 7 },
      { index: 1, ccw: 8, cw: 9 },
    ])
    expect(knobsAt(4, 0)).toEqual([])
  })

  it('moves on along the row, to a knob’s other direction, and in keymap order for keys without a place', () => {
    // Keys 0 and 1 in a row, 2 has no place, 3 and 4 are a knob without a place.
    const layout = [key(0, 0), key(100, 0), NO_KEY, NO_KEY, NO_KEY]
    const knobs = knobsAt(5, 1)
    expect(nextKey(layout, knobs, 0)).toBe(1)
    // The last key in the picture stays where it is.
    expect(nextKey(layout, knobs, 1)).toBe(1)
    expect(nextKey(layout, knobs, 2)).toBe(3)
    expect(nextKey(layout, knobs, 3)).toBe(4)
    expect(nextKey(layout, knobs, 4)).toBe(4)
  })

  it('types onto the tap half of a hold-tap, and adds the modifiers held', () => {
    expect(typedOn({ Basic: { Key: 0x05 } }, { Key: 0x06 })).toEqual({ Basic: { Key: 0x06 } })
    expect(typedOn('Transparent', { Key: 0x06 })).toEqual({ Basic: { Key: 0x06 } })
    expect(typedOn(holdTap, { Key: 0x06 })).toEqual({ HoldTap: { hold: { Key: 0xe0 }, tap: { Key: 0x06 }, profile: 0 } })
    const none = { ctrlKey: false, shiftKey: false, altKey: false }
    expect(typedKey(none, 0x06)).toEqual({ Key: 0x06 })
    expect(typedKey({ ...none, shiftKey: true, altKey: true }, 0x06)).toEqual({ ModKey: { mods: 0x06, key: 0x06 } })
  })

  it('keeps what a key does when held while placing a letter on it', () => {
    expect(letterOn(holdTap, { Basic: { Key: 0x07 } })).toEqual({ HoldTap: { hold: { Key: 0xe0 }, tap: { Key: 0x07 }, profile: 0 } })
    expect(letterOn({ Basic: { Key: 0x05 } }, { Basic: { Key: 0x07 } })).toEqual({ Basic: { Key: 0x07 } })
  })

  it('points at the letters on a keyboard big enough for them that types none yet', () => {
    const layout = [...Array(30).keys()].map((pos) => key(pos * 100, 0))
    const digits: Action[][] = [layout.map(() => ({ Basic: { Key: 0x1e } }))]
    expect(wantsLetters(layout, [], digits)).toBe(true)
    expect(wantsLetters(layout, [], [[{ Basic: { Key: 0x04 } }]])).toBe(false)
    // A macro pad: with its knobs taken away too few switches are left.
    expect(wantsLetters(layout.slice(0, 27), [0, 1], digits)).toBe(false)
  })
})
