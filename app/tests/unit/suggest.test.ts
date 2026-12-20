import { describe, expect, it } from 'vitest'
import { hasKey } from '../../src/lib/layout'
import type { Action } from '../../src/lib/protocol'
import { fitKeyboard, suggestions, type SuggestOptions } from '../../src/lib/suggest'

const options: SuggestOptions = { alphas: 'qwerty', mac: false, homeRowMods: true }
const tapOf = (action: Action) => (typeof action === 'object' && 'HoldTap' in action ? action.HoldTap.tap : typeof action === 'object' && 'Basic' in action ? action.Basic : undefined)
const usage = (action: Action) => {
  const tap = tapOf(action)
  return typeof tap === 'object' && 'Key' in tap ? tap.Key : undefined
}

describe('what a keyboard is, from its number of keys', () => {
  it.each([
    [61, '60-ansi'],
    [62, '60-iso'],
    [68, '65-ansi'],
    [84, '75-ansi'],
    [87, 'tkl-ansi'],
    [88, 'tkl-iso'],
    [104, 'full-ansi'],
    [105, 'full-iso'],
  ])('%i keys in one piece is a %s', (count, id) => {
    const [first] = suggestions([count])
    expect(first.id).toBe(id)
    const half = first.halves[0]
    expect(half.layout).toHaveLength(count)
    expect(half.layout.every(hasKey)).toBe(true)
    for (const layer of half.layers(options)) expect(layer).toHaveLength(count)
  })

  it('no two keys of a usual board lie on each other', () => {
    for (const count of [61, 62, 68, 84, 87, 88, 104, 105]) {
      const layout = suggestions([count])[0].halves[0].layout
      const cells = new Set<string>()
      for (const key of layout) {
        // The quarter units of the key's first rectangle.
        for (let x = key.x; x < key.x + key.w; x += 25) {
          for (let y = key.y; y < key.y + key.h; y += 25) {
            const cell = `${x},${y}`
            expect(cells.has(cell), `${count} keys: two keys at ${cell}`).toBe(false)
            cells.add(cell)
          }
        }
      }
    }
  })

  it('a 60% types letters, digits and modifiers, and has arrows and F keys behind Fn', () => {
    const [base, fn] = suggestions([61])[0].halves[0].layers(options)
    expect(base.slice(0, 14).map(usage)).toEqual([0x29, 0x1e, 0x1f, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x2d, 0x2e, 0x2a])
    expect(usage(base[15])).toBe(0x14) // Q
    expect(usage(base[40])).toBe(0x28) // Enter
    expect(base.slice(53).map(usage)).toEqual([0xe0, 0xe3, 0xe2, 0x2c, 0xe6, 0xe7, undefined, 0xe4])
    expect(base[59]).toEqual({ Basic: { MomentaryLayer: 1 } })
    expect(usage(fn[1])).toBe(0x3a) // Fn + 1 is F1
    expect(usage(fn[0])).toBe(0x35) // Fn + Esc is `
    expect(usage(fn[22])).toBe(0x52) // Fn + I is up
  })

  it('made for a Mac, Command is next to the space bar', () => {
    const [base] = suggestions([61])[0].halves[0].layers({ ...options, mac: true })
    expect(base.slice(53, 58).map(usage)).toEqual([0xe0, 0xe2, 0xe3, 0x2c, 0xe7])
  })

  it('another arrangement moves the letters and nothing else', () => {
    const [qwerty] = suggestions([61])[0].halves[0].layers(options)
    const [colemak] = suggestions([61])[0].halves[0].layers({ ...options, alphas: 'colemak-dh' })
    expect(usage(colemak[17])).toBe(0x09) // F where E was
    expect(colemak[0]).toEqual(qwerty[0])
    expect(colemak[40]).toEqual(qwerty[40])
  })

  it('two halves of seventeen keys are three rows of five and two thumb keys', () => {
    const [first] = suggestions([17, 17])
    expect(first.id).toBe('ergo-3x5-2')
    expect(first.homeRowMods).toBe(true)
    const [left, right] = first.halves
    expect(left.layout).toHaveLength(17)
    const [base, numbers, arrows] = left.layers(options)
    expect(base.slice(0, 5).map(usage)).toEqual([0x14, 0x1a, 0x08, 0x15, 0x17]) // Q W E R T
    // The home row: a letter when tapped, a modifier when held.
    expect(base[5]).toEqual({ HoldTap: { hold: { Mods: 0x08 }, tap: { Key: 0x04 }, profile: 0 } })
    expect(base[8]).toEqual({ HoldTap: { hold: { Mods: 0x02 }, tap: { Key: 0x09 }, profile: 0 } })
    expect(base[9]).toEqual({ Basic: { Key: 0x0a } })
    // Thumbs, outer first on the left: Tab that brings up the numbers, then Space.
    expect(base[15]).toEqual({ HoldTap: { hold: { MomentaryLayer: 1 }, tap: { Key: 0x2b }, profile: 0 } })
    expect(usage(base[16])).toBe(0x2c)
    expect(numbers.slice(0, 5).map(usage)).toEqual([0x1e, 0x1f, 0x20, 0x21, 0x22])
    expect(numbers[15]).toBe('Transparent')
    const [rightBase, , rightArrows] = right.layers(options)
    expect(rightBase.slice(0, 5).map(usage)).toEqual([0x1c, 0x18, 0x0c, 0x12, 0x13]) // Y U I O P
    // On the right the inner thumb key comes first: Enter that brings up the arrows.
    expect(rightBase[15]).toEqual({ HoldTap: { hold: { MomentaryLayer: 2 }, tap: { Key: 0x28 }, profile: 0 } })
    expect(rightArrows.slice(5, 9).map(usage)).toEqual([0x50, 0x51, 0x52, 0x4f])
    expect(usage(arrows[5])).toBe(0xe3)
    expect(first.halves.map((half) => half.letterRows.map((row) => row.length))).toEqual([[5, 5, 5], [5, 5, 5]])
  })

  it('without modifiers on the home row, the bottom corners are Shift when held', () => {
    const [left] = suggestions([17, 17])[0].halves
    const [base] = left.layers({ ...options, homeRowMods: false })
    expect(base[5]).toEqual({ Basic: { Key: 0x04 } })
    expect(base[10]).toEqual({ HoldTap: { hold: { Mods: 0x02 }, tap: { Key: 0x1d }, profile: 0 } })
  })

  it('a sixth column carries Tab, Esc and Shift, and the home row stays plain', () => {
    const [first] = suggestions([21, 21])
    expect(first.id).toBe('ergo-3x6-3')
    expect(first.homeRowMods).toBe(false)
    const [base] = first.halves[0].layers({ ...options, homeRowMods: false })
    expect(usage(base[0])).toBe(0x2b)
    expect(usage(base[12])).toBe(0xe1)
    expect(usage(base[1])).toBe(0x14)
  })

  it('thirty-four keys on one board are two hands, pressed across both', () => {
    const first = suggestions([34])[0]
    expect(first.id).toBe('unibody-3x5-2')
    const [base] = first.halves[0].layers(options)
    expect(base.slice(0, 10).map(usage)).toEqual([0x14, 0x1a, 0x08, 0x15, 0x17, 0x1c, 0x18, 0x0c, 0x12, 0x13])
    expect(first.halves[0].letterRows[0]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  it('forty keys are a grid of four rows of ten, with thumb keys in the bottom row', () => {
    const first = suggestions([40])[0]
    expect(first.id).toBe('grid-4x10')
    const [base, numbers] = first.halves[0].layers({ ...options, homeRowMods: false })
    expect(base.slice(0, 10).map(usage)).toEqual([0x14, 0x1a, 0x08, 0x15, 0x17, 0x1c, 0x18, 0x0c, 0x12, 0x13])
    expect(base.slice(30).map(usage)).toEqual([0xe0, 0xe3, 0xe2, 0x2b, 0x2c, 0x28, 0x2a, 0x4c, 0xe6, 0xe4])
    expect(numbers[0]).toEqual({ Basic: { Key: 0x1e } })
    expect(suggestions([48])[0].id).toBe('grid-4x12')
    expect(suggestions([60]).map((each) => each.id)).toContain('grid-5x12')
  })

  it('a small pad is a grid, the squarest first', () => {
    expect(suggestions([6]).map((each) => each.id)).toEqual(['pad-2x3', 'pad-3x2', 'pad-1x6', 'pad-6x1'])
    expect(suggestions([9])[0].id).toBe('pad-3x3')
    const [base] = suggestions([6])[0].halves[0].layers(options)
    expect(base.map(usage)).toEqual([0x1e, 0x1f, 0x20, 0x21, 0x22, 0x23])
  })

  it('offers nothing for a size it does not know', () => {
    expect(suggestions([53])).toEqual([])
    expect(suggestions([17, 12])).toEqual([])
  })

  it('a keyboard drawn as four rows of ten is offered the keymap of such a grid, read from the top left', () => {
    // Positions run from the bottom row up, as a wiring may have them.
    const layout = [...Array(40).keys()].map((pos) => ({ x: (pos % 10) * 100, y: (3 - Math.floor(pos / 10)) * 100, w: 100, h: 100, r: 0 }))
    const [first] = fitKeyboard(layout, [...layout.keys()])
    expect(first.suggestion.id).toBe('grid-4x10')
    const [base] = first.layers(options)
    expect(usage(base[30]!)).toBe(0x14) // Q is the top left key, position 30
    expect(usage(base[0]!)).toBe(0xe0)
    expect(first.letterRows[0][0]).toBe(30)
  })

  it('a keyboard set up from a suggestion is found again by its picture, whatever its positions', () => {
    const split = suggestions([17, 17])[0]
    const left = split.halves[0].layout
    const right = split.halves[1].layout.map((key) => ({ ...key, x: key.x + 800 }))
    // The right half's positions come first here.
    const layout = [...right, ...left]
    const fits = fitKeyboard(layout, [...layout.keys()])
    expect(fits.map((each) => each.suggestion.id)).toContain('ergo-3x5-2')
    const fit = fits.find((each) => each.suggestion.id === 'ergo-3x5-2')!
    const [base] = fit.layers(options)
    expect(usage(base[17]!)).toBe(0x14) // Q on the left half's first key
    expect(usage(base[0]!)).toBe(0x1c) // Y on the right half's
  })

  it('positions that are not keys get nothing, and a shape nothing usual has fits nothing', () => {
    const layout = [...Array(7).keys()].map((pos) => ({ x: (pos % 3) * 100, y: Math.floor(pos / 3) * 100, w: 100, h: 100, r: 0 }))
    const [fit] = fitKeyboard(layout, [0, 1, 2, 3, 4, 5])
    expect(fit.suggestion.id).toBe('pad-2x3')
    expect(fit.layers(options)[0][6]).toBeUndefined()
    const odd = [...Array(6).keys()].map((pos) => ({ x: pos * 100, y: pos * 100, w: 100, h: 100, r: 0 }))
    expect(fitKeyboard(odd, [...odd.keys()]).map((each) => each.suggestion.id)).toEqual(['pad-6x1'])
  })
})
