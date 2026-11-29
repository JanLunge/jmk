import { describe, expect, it } from 'vitest'
import { likelyHalf } from '../../src/lib/cable'

// Issue #13: two new halves next to a keyboard that is set up already.
describe('the other half of a split being set up', () => {
  const inUse = { name: 'macro pad', fresh: false }
  const right = { name: 'right half', fresh: true }
  const fresh = (board: { fresh: boolean }) => board.fresh

  it('is the new board, not a keyboard in use that was plugged in first', () => {
    expect(likelyHalf([inUse, right], undefined, undefined, [], fresh)).toBe(right)
  })

  it('is the one picked by hand or paired before, whatever else is there', () => {
    expect(likelyHalf([inUse, right], inUse, undefined, [], fresh)).toBe(inUse)
    expect(likelyHalf([right, inUse], undefined, inUse, [], fresh)).toBe(inUse)
  })

  it('falls back to a keyboard in use when nothing new is there', () => {
    expect(likelyHalf([inUse], undefined, undefined, [], fresh)).toBe(inUse)
    expect(likelyHalf([], undefined, undefined, [], fresh)).toBeUndefined()
  })
})
