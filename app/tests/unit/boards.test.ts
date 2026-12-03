import { describe, expect, it } from 'vitest'
import { shapeFromPins } from '../../src/lib/boards'

describe('the shape of an RP2040 board, from the pins in use', () => {
  it('is not known while no pin is in use', () => {
    expect(shapeFromPins([])).toBeUndefined()
  })

  it('is not known while more than one shape has every pin', () => {
    // GP2 and GP10 are on the long and the tiny board.
    expect(shapeFromPins([2, 10])).toBeUndefined()
  })

  it('is the long board once a pin only it has is in use', () => {
    expect(shapeFromPins([2, 18])).toBe('pico')
  })

  it('is the short board once a pin only it has is in use', () => {
    // GP23 is on the short board; the long one uses it inside.
    expect(shapeFromPins([2, 23])).toBe('promicro-rp2040')
  })

  it('is the tiny board once its pins leave no other', () => {
    // GP10 is not on the short board, GP29 is not on the long one.
    expect(shapeFromPins([10, 29])).toBe('rp2040-zero')
  })
})
