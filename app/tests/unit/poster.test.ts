// How the all-layers picture lays its layers out.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseDefinition } from '../../src/lib/definition'
import { bestColumns, keymapPoster, type PosterSource } from '../../src/lib/poster'

const pad = parseDefinition(readFileSync(new URL('../../../keyboards/two-phase-pad.jmk.json', import.meta.url), 'utf8'))
const source: PosterSource = { name: pad.name, layout: pad.layout, layers: pad.keymap.layers, layerColors: [], layersWith: [], knobs: [], combos: [] }
const look = { mode: 'grid' as const, dark: false }

describe('layers side by side', () => {
  it('puts as many next to each other as are asked for', () => {
    const three = keymapPoster(source, { ...look, columns: 3 })
    const seven = keymapPoster(source, { ...look, columns: 7 })
    expect(seven.width).toBeGreaterThan(2 * three.width)
    expect(seven.height).toBeLessThan(three.height)
  })

  it('fills a wide view with a narrow pad in one row, and a tall one in fewer columns', () => {
    // Seven layers of a pad two keys wide: a wide, low view takes them all in one row.
    expect(bestColumns(source, look, 1800, 600).columns).toBe(7)
    expect(bestColumns(source, look, 600, 1800).columns).toBeLessThan(4)
    // The best count draws the picture larger than the fixed three did.
    const fixed = keymapPoster(source, look)
    expect(bestColumns(source, look, 1800, 600).scale).toBeGreaterThan(Math.min(1800 / fixed.width, 600 / fixed.height))
  })
})

describe('the picture on screen', () => {
  it('lights a held key on the layer that typed it and marks a layer that is on', () => {
    const plain = keymapPoster(source, look).svg
    const live = keymapPoster(source, { ...look, live: { active: 0b11, keys: [{ pos: 3, layer: 1, fresh: true }] } }).svg
    expect(plain).not.toContain('data-on')
    expect(plain).not.toContain('#ef8f4c')
    // Layer 1 is on: its panel says so. The base layer never gets the tag.
    expect(live).toContain('<g transform="translate(')
    expect(live.match(/data-on="true"/g)).toHaveLength(1)
    expect(live).toMatch(/data-layer="1" data-on="true"/)
    expect(live).toContain('fill="#ef8f4c"')
  })
})
