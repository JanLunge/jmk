import { describe, expect, it } from 'vitest'
import { lightNames, lightUnder } from '../../src/lib/lighting'
import { UNDERGLOW } from '../../src/lib/protocol'

describe('the names of the lights', () => {
  const leds = [
    { key: 3, x: 0, y: 0 },
    { key: 7, x: 0, y: 0 },
    { key: UNDERGLOW, x: 0, y: 0 },
    { key: UNDERGLOW, x: 0, y: 0 },
  ]
  const labels: Record<number, string> = { 3: 'Caps Lock' }

  it('say which key a light sits under, or which underglow light it is', () => {
    expect(lightNames(leds, (pos) => labels[pos])).toEqual([
      'Under the Caps Lock key',
      'Light 2, under a key without a label',
      'Underglow, light 1 of 2',
      'Underglow, light 2 of 2',
    ])
  })

  it('find the light under a key', () => {
    expect(lightUnder(leds, 7)).toBe(1)
    expect(lightUnder(leds, 5)).toBeUndefined()
  })
})
