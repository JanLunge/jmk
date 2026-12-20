import { describe, expect, it } from 'vitest'
import { DANCE_TERM, danceTerm } from '../../src/lib/protocol'

describe('a typed tap dance wait', () => {
  it('keeps any whole number in range', () => {
    expect(danceTerm('333')).toBe(333)
    expect(danceTerm(185.6)).toBe(186)
  })
  it('stays within the shortest and longest wait', () => {
    expect(danceTerm('5')).toBe(DANCE_TERM.min)
    expect(danceTerm('99999')).toBe(DANCE_TERM.max)
  })
  it('is nothing when no number was typed', () => {
    expect(danceTerm('')).toBeUndefined()
    expect(danceTerm('abc')).toBeUndefined()
  })
})
