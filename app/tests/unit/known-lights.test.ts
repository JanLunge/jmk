import { describe, expect, it } from 'vitest'
import { knownLights, lightTemplates } from '../../src/lib/lighting'
import type { HardwareConfig } from '../../src/lib/protocol'

const half = (rows: number[], cols: number[], offset: number): HardwareConfig => ({
  matrix: { Matrix: { rows, cols, diodes: 'Col2Row' } },
  reserved_pins: [],
  debounce_ms: 15,
  encoders: [],
  split: { Half: { link: { Ble: { main: offset === 0 } }, offset } },
})

describe('known lights', () => {
  it('places a Glove80 half’s 40 lights under their keys, in its own order of pins', () => {
    // As the setup wizard wired a Glove80: the right half's columns in another order than MoErgo's.
    const left = knownLights('Nrf52840', half([26, 5, 6, 8, 7, 41], [40, 36, 38, 39, 37, 35, 33], 0))!
    expect(left).toMatchObject({ name: 'Glove80 left half', data: 27, power: 31 })
    // The chain starts at the thumb keys (matrix column 6).
    expect(left.keys).toEqual([6, 13, 20, 27, 34, 41, 12, 19, 26, 33, 4, 11, 18, 25, 32, 39, 3, 10, 17, 24, 31, 38, 2, 9, 16, 23, 30, 37, 1, 8, 15, 22, 29, 36, 0, 7, 14, 21, 28, 35])
    const right = knownLights('Nrf52840', half([26, 5, 7, 40, 11, 12], [2, 39, 37, 35, 33, 38, 36], 42))!
    expect(right).toMatchObject({ name: 'Glove80 right half', data: 13, power: 19 })
    expect(right.keys).toEqual([47, 54, 61, 68, 75, 82, 55, 62, 69, 76, 42, 49, 56, 63, 70, 77, 43, 50, 57, 64, 71, 78, 44, 51, 58, 65, 72, 79, 45, 52, 59, 66, 73, 80, 46, 53, 60, 67, 74, 81])
  })

  it('knows nothing of other boards', () => {
    expect(knownLights('Rp2040', half([26, 5, 6, 8, 7, 41], [40, 36, 38, 39, 37, 35, 33], 0))).toBeUndefined()
    expect(knownLights('Nrf52840', half([2, 3], [4, 5], 0))).toBeUndefined()
  })

  it('lists the catalogue for every board and suggests the template its wiring fits', () => {
    const left = lightTemplates('Nrf52840', half([26, 5, 6, 8, 7, 41], [40, 36, 38, 39, 37, 35, 33], 0))
    expect(left.map((each) => [each.id, !!each.lights])).toEqual([['glove80-left', true], ['glove80-right', false]])
    expect(left[0].lights).toMatchObject({ data: 27, power: 31 })
    // Another board sees the same catalogue, with nothing suggested.
    expect(lightTemplates('Rp2040', half([2, 3], [4, 5], 0)).map((each) => [each.id, !!each.lights])).toEqual([['glove80-left', false], ['glove80-right', false]])
  })
})
