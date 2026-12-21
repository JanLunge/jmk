// Keyboards that exist, and what the setup makes of their number of keys:
// the shape it offers first, and whether what it offers can be typed on.
import { describe, expect, it } from 'vitest'
import type { Action, Basic } from '../../src/lib/protocol'
import { suggestions, type Suggestion, type SuggestOptions } from '../../src/lib/suggest'

const options: SuggestOptions = { alphas: 'qwerty', mac: false, homeRowMods: true }

/** Name, keys (one number, or one per half), the suggestion that is built like it, and whether that one is offered first. */
const CATALOGUE: [name: string, counts: number[], id: string, first?: boolean][] = [
  // Pads
  ['a 2 × 3 macro pad', [6], 'pad-2x3', true],
  ['a 2 × 4 macro pad', [8], 'pad-2x4', true],
  ['a 3 × 3 macro pad', [9], 'pad-3x3', true],
  ['a 3 × 4 macro pad', [12], 'pad-3x4', true],
  ['a 4 × 4 macro pad', [16], 'pad-4x4', true],
  ['a number pad', [17], 'numpad', true],
  ['a 4 × 5 pad', [20], 'pad-4x5', true],
  ['a 4 × 6 pad', [24], 'pad-4x6', true],
  // In one piece, keys in a grid
  ['a 4 × 10 grid', [40], 'grid-4x10', true],
  ['Planck with a wide space bar, BM40', [47], 'grid-4x12-wide', true],
  ['Planck', [48], 'grid-4x12', true],
  ['a 5 × 10 grid', [50], 'grid-5x10', true],
  ['Preonic', [60], 'grid-5x12'],
  // In one piece, two hands
  ['two hands of 3 × 5 and 2 thumb keys on one board', [34], 'unibody-3x5-2', true],
  ['Bad Wings', [36], 'unibody-3x5-3', true],
  ['two hands of 3 × 6 and 3 thumb keys on one board', [42], 'unibody-3x6-3', true],
  // In one piece, the usual sizes
  ['Happy Hacking Keyboard', [60], '60-hhkb', true],
  ['GH60, Poker, Anne Pro', [61], '60-ansi', true],
  ['a 60% with the tall Enter', [62], '60-iso', true],
  ['GK64', [64], '60-arrows', true],
  ['a 65% with a gap before the arrows', [67], '65-short', true],
  ['Keychron K6, Tada68', [68], '65-ansi', true],
  ['Keychron K2', [84], '75-ansi', true],
  ['a tenkeyless', [87], 'tkl-ansi', true],
  ['a tenkeyless with the tall Enter', [88], 'tkl-iso', true],
  ['a full-size keyboard', [104], 'full-ansi', true],
  ['a full-size keyboard with the tall Enter', [105], 'full-iso', true],
  // Two halves
  ['a split of 3 × 5 and 1 thumb key', [16, 16], 'ergo-3x5-1', true],
  ['Ferris Sweep, Cradio', [17, 17], 'ergo-3x5-2', true],
  ['Corne with five columns, Chocofi', [18, 18], 'ergo-3x5-3', true],
  ['a split of 3 × 6 and 2 thumb keys', [20, 20], 'ergo-3x6-2', true],
  ['Corne, Piantor', [21, 21], 'ergo-3x6-3', true],
  ['a split of 3 × 6 and 4 thumb keys', [22, 22], 'ergo-3x6-4', true],
  ["Let's Split, Levinson", [24, 24], 'ortho-4x6', true],
  ['Kyria', [25, 25], 'kyria', true],
  ['Iris', [28, 28], 'ergo-4x6-4', true],
  ['Lily58, Sofle', [29, 29], 'ergo-4x6-5', true],
  ['Nyquist', [30, 30], 'ortho-5x6', true],
  ['Glove80', [40, 40], 'moergo/glove80', true],
]

const basics = (action: Action): Basic[] => (typeof action !== 'object' ? [] : 'HoldTap' in action ? [action.HoldTap.tap, action.HoldTap.hold] : 'Basic' in action ? [action.Basic] : [])
/** Every key code a suggestion can send, on any layer of any half, and the modifiers it has to hold. */
function reach(suggestion: Suggestion) {
  const keys = new Set<number>()
  let mods = 0
  for (const half of suggestion.halves) {
    for (const layer of half.layers(options)) {
      for (const basic of layer.flatMap(basics)) {
        if (typeof basic !== 'object') continue
        if ('Key' in basic) keys.add(basic.Key)
        if ('ModKey' in basic) keys.add(basic.ModKey.key)
        if ('Mods' in basic) mods |= basic.Mods
      }
    }
  }
  // A modifier as a key of its own counts like one to hold.
  for (const [usage, bit] of [[0xe0, 1], [0xe1, 2], [0xe2, 4], [0xe3, 8], [0xe4, 1], [0xe5, 2], [0xe6, 4], [0xe7, 8]]) if (keys.has(usage)) mods |= bit
  return { keys, mods }
}

describe('keyboards that exist', () => {
  it.each(CATALOGUE)('%s (%j keys) is offered as %s', (_name, counts, id, first) => {
    const offered = suggestions(counts)
    const ids = offered.map((each) => each.id)
    expect(ids).toContain(id)
    if (first) expect(ids[0]).toBe(id)
    const found = offered.find((each) => each.id === id)!
    found.halves.forEach((half, index) => {
      const count = counts[counts.length === 1 ? 0 : index]
      expect(half.layout).toHaveLength(count)
      expect(half.rows.reduce((sum, row) => sum + row, 0)).toBe(count)
      for (const layer of half.layers(options)) expect(layer).toHaveLength(count)
      // No two keys in the same place.
      const places = new Set(half.layout.map((key) => `${key.x},${key.y}`))
      expect(places.size).toBe(count)
    })
  })

  it('names the keyboards it knows beside their suggestion', () => {
    expect(suggestions([17, 17])[0].known).toContain('Ferris Sweep')
    expect(suggestions([21, 21])[0].known).toContain('Corne')
    expect(suggestions([48])[0].known).toEqual(['Planck'])
    expect(suggestions([22, 22])[0].known).toEqual([])
  })
})

describe('whatever is offered can be typed on', () => {
  /** Every size of keyboard from the smallest that holds the alphabet up, in one piece and as halves. */
  const sizes: number[][] = [...[...Array(85).keys()].map((n) => [n + 26]), ...[...Array(20).keys()].map((n) => [n + 14, n + 14]), [40, 40]]
  const keyboards = sizes.flatMap((counts) => suggestions(counts).filter((each) => !each.id.startsWith('pad-') && each.id !== 'numpad').map((each) => [each.id, counts, each] as const))

  it('offers a keyboard for the common sizes', () => {
    expect(keyboards.length).toBeGreaterThan(40)
  })

  it.each(keyboards)('%s (%j keys): letters, digits, the keys around them and all four modifiers', (_id, _counts, suggestion) => {
    const { keys, mods } = reach(suggestion)
    const missing = (wanted: number[]) => wanted.filter((usage) => !keys.has(usage)).map((usage) => '0x' + usage.toString(16))
    // A to Z, 1 to 0.
    expect(missing([...Array(26).keys()].map((n) => 0x04 + n))).toEqual([])
    expect(missing([...Array(10).keys()].map((n) => 0x1e + n))).toEqual([])
    // Enter, Esc, Backspace, Tab, Space, and - = [ ] \ ; ' ` , . /
    expect(missing([0x28, 0x29, 0x2a, 0x2b, 0x2c, 0x2d, 0x2e, 0x2f, 0x30, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38])).toEqual([])
    // A board with the tall Enter has # in place of the backslash.
    expect(keys.has(0x31) || keys.has(0x32)).toBe(true)
    // The arrows.
    expect(missing([0x4f, 0x50, 0x51, 0x52])).toEqual([])
    // Ctrl, Shift, Alt and the Win or Command key.
    expect(mods & 0x0f).toBe(0x0f)
  })

  it('a pad types something on every key', () => {
    for (const count of [4, 6, 8, 9, 12, 16, 17, 20, 24]) {
      for (const suggestion of suggestions([count])) {
        const [base] = suggestion.halves[0].layers(options)
        expect(base.every((action) => typeof action === 'object' && 'Basic' in action && action.Basic !== 'None')).toBe(true)
      }
    }
  })
})

// Known keyboards the setup has no shape for yet: their rows are marked by hand.
describe('keyboards without a suggestion yet', () => {
  it.todo('ErgoDox (38 keys a half) and Moonlander (36 a half): an inner column and a thumb cluster of their own')
  it.todo('Svalboard: clusters of five keys per finger instead of rows')
  it.todo('Totem (19 keys a half): an extra key outside the bottom row')
  it.todo('Atreus (42 or 44 keys in one piece): a bottom row longer than the others')
  it.todo('Gherkin (3 × 10): no row for Space, so it needs keys that do two things')
  it.todo('staggered 40% boards such as the Minivan, Alice layouts, and 96% and 1800 boards')
})

describe('the Glove80', () => {
  const [left, right] = suggestions([40, 40])[0].halves
  const usage = (action: Action) => (typeof action === 'object' && 'Basic' in action && typeof action.Basic === 'object' && 'Key' in action.Basic ? action.Basic.Key : undefined)

  it('has its rows of five and six keys, and two rows of three under each thumb', () => {
    expect(left.rows).toEqual([5, 6, 6, 6, 6, 5, 3, 3])
    expect(right.rows).toEqual(left.rows)
  })

  it('the halves mirror each other', () => {
    const width = Math.max(...left.layout.map((key) => key.x + key.w))
    // The first key of the left half's top row is its outer one; the right half's outer one is its last.
    expect(right.layout[4].x).toBe(width - 100 - left.layout[0].x)
    expect(right.layout[4].y).toBe(left.layout[0].y)
    expect(right.layout[34].r).toBe(-left.layout[34].r)
  })

  it('types what is printed on it, pressed row by row', () => {
    const [base, fn] = left.layers(options)
    expect(base.slice(0, 5).map(usage)).toEqual([0x3a, 0x3b, 0x3c, 0x3d, 0x3e]) // F1 to F5
    expect(base.slice(11, 17).map(usage)).toEqual([0x2b, 0x14, 0x1a, 0x08, 0x15, 0x17]) // Tab Q W E R T
    expect(base.slice(34, 37).map(usage)).toEqual([0xe1, 0xe0, undefined]) // Shift, Ctrl, Fn
    expect(base[36]).toEqual({ Basic: { MomentaryLayer: 1 } })
    expect(usage(fn[0])).toBe(0x44) // Fn + F1 is F11
    const [rightBase] = right.layers(options)
    expect(rightBase.slice(11, 17).map(usage)).toEqual([0x1c, 0x18, 0x0c, 0x12, 0x13, 0x31]) // Y U I O P \
    expect(rightBase.slice(37, 40).map(usage)).toEqual([0xe6, 0x28, 0x2c]) // Alt, Enter, Space
    expect(left.letterRows.map((row) => row.length)).toEqual([5, 5, 5])
  })

  it('made for a Mac, Command is under the left thumb', () => {
    const [base] = left.layers({ ...options, mac: true })
    expect(usage(base[35])).toBe(0xe3)
  })
})
