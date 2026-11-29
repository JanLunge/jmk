// Keys made of two rectangles, like an ISO Enter: reading them from
// keyboard-layout-editor, drawing and hitting them, and keeping them in
// keyboard files and on the keyboard.
import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { keyParts } from '../../src/lib/client'
import { parseDefinition } from '../../src/lib/definition'
import { DEMOS } from '../../src/lib/demos'
import { bounds, contains, isStepped, labelBox, normalised, outline, parseKle, SHAPES, tidySecond } from '../../src/lib/layout'
import type { KeyGeometry } from '../../src/lib/protocol'
import { exportDefinition, openSession, save, setHardware, setLayout, starterLayout } from '../../src/lib/session'
import { advanceVirtualTime, VirtualTransport } from '../../src/lib/transport'
import { loadBridge } from '../../src/lib/wasm'

beforeAll(async () => {
  await loadBridge(readFileSync(new URL('../../src/wasm/jmk.wasm', import.meta.url)))
})

async function during<T>(work: Promise<T>): Promise<T> {
  const pump = setInterval(() => advanceVirtualTime(5), 1)
  try {
    return await work
  } finally {
    clearInterval(pump)
  }
}

/** The ISO Enter as keyboard-layout-editor's own ISO preset writes it, after `]` on the top letter row. */
const ISO_ROWS = `["Tab","Q","W","E","R","T","Y","U","I","O","P","[","]",{x:0.25,c:"#aaaaaa",w:1.25,h:2,w2:1.5,h2:1,x2:-0.25},"Enter"],
[{w:1.75},"Caps Lock","A","S","D","F","G","H","J","K","L",";","'","#"]`

const iso: KeyGeometry = { x: 0, y: 0, ...SHAPES['ISO Enter'], r: 0 }

/** The number of corners an outline turns round. */
const cornersOf = (path: string) => (path.match(/[ML]/g) ?? []).length

describe('keys made of two rectangles', () => {
  it('reads an ISO Enter from keyboard-layout-editor', () => {
    const keys = parseKle(ISO_ROWS)
    expect(keys).toHaveLength(14 + 13)
    // Its tall part starts a quarter of a key right of `]`; the wide part reaches back over it.
    expect(keys[13]).toEqual({ x: 1325, y: 0, w: 125, h: 200, r: 0, second: { x: -25, y: 0, w: 150, h: 100 } })
    // Sizes are the key's own unless given; nothing carries over to the next key.
    expect(keys[14]).toEqual({ x: 0, y: 100, w: 175, h: 100, r: 0 })
    expect(parseKle('[{w:1.25,w2:1.75,l:true},"Caps"]')[0].second).toEqual({ x: 0, y: 0, w: 175, h: 100 })
    // A second rectangle that adds nothing is no second rectangle.
    expect(parseKle('[{w:2,x2:0.5,w2:1},"Space"]')[0].second).toBeUndefined()
  })

  it('turns both rectangles together', () => {
    const [key] = parseKle('[{r:90,rx:0,ry:0,w:1.25,h:2,x2:-0.25,w2:1.5,h2:1},"Enter"]')
    expect(key.second).toEqual({ x: -25, y: 0, w: 150, h: 100 })
    // Turned a quarter round the origin, the whole key lies left of it.
    const box = bounds([key])
    expect(box).toMatchObject({ w: 200, h: 150 })
    // Within the half a hundredth a key's place is rounded by.
    expect(Math.abs(box.x + box.w)).toBeLessThanOrEqual(1)
    expect(Math.abs(box.y + 25)).toBeLessThanOrEqual(1)
  })

  it('is drawn as one outline around both rectangles', () => {
    expect(cornersOf(outline(iso, 3, 12))).toBe(6)
    expect(cornersOf(outline({ x: 0, y: 0, ...SHAPES['Big-ass Enter'] }, 3, 12))).toBe(6)
    // Inside the wide part, a stepped Caps Lock is one rectangle.
    expect(cornersOf(outline({ x: 0, y: 0, ...SHAPES['Stepped Caps Lock'] }, 3, 12))).toBe(4)
    expect(cornersOf(outline({ x: 0, y: 0, w: 100, h: 100 }, 3, 12))).toBe(4)
    // Drawn 3 inside, every edge moves in by 3, the ones at the notch too.
    expect(outline(iso, 3)).toBe('M -22 3 L 122 3 L 122 197 L 3 197 L 3 97 L -22 97 Z')
    // Two rectangles that only touch still make one shape.
    expect(cornersOf(outline({ x: 0, y: 0, w: 100, h: 100, second: { x: 100, y: 50, w: 100, h: 100 } }))).toBe(8)
  })

  it('is hit anywhere on either rectangle, turned with the key', () => {
    expect(contains(iso, -10, 50)).toBe(true) // the part of the wide rectangle left of the tall one
    expect(contains(iso, 60, 180)).toBe(true) // the bottom of the tall part
    expect(contains(iso, -10, 150)).toBe(false) // the notch
    // A quarter turn round the tall part's centre (62.5, 100): the notch goes to the top left.
    const turned = { ...iso, r: 900 }
    expect(contains(turned, 62.5 - 50, 100 - 72.5)).toBe(false)
    expect(contains(turned, 62.5 + 50, 100 - 72.5)).toBe(true)
  })

  it('is labelled in its larger rectangle', () => {
    expect(labelBox(iso)).toEqual({ x: 0, y: 0, w: 125, h: 200 })
    // A stepped key in its raised part, not across the step.
    expect(labelBox({ x: 0, y: 0, r: 0, ...SHAPES['Stepped Caps Lock'] })).toEqual({ x: 0, y: 0, w: 125, h: 100 })
  })

  it('knows a stepped key by its raised part lying inside the rest', () => {
    expect(isStepped({ x: 0, y: 0, r: 0, ...SHAPES['Stepped Caps Lock'] })).toBe(true)
    expect(isStepped(iso)).toBe(false)
    expect(isStepped({ x: 0, y: 0, r: 0, ...SHAPES['Big-ass Enter'] })).toBe(false)
    expect(isStepped({ x: 0, y: 0, r: 0, w: 100, h: 100 })).toBe(false)
  })

  it('keeps its place when the layout is moved to the origin', () => {
    // The wide part reaches left of everything else, so it decides where the layout starts.
    const moved = normalised([iso, { x: 125, y: 0, w: 100, h: 100, r: 0 }])
    expect(moved[0]).toEqual({ ...iso, x: 25 })
    expect(tidySecond({ ...iso, second: { x: 0, y: 0, w: 50, h: 50 } })).toEqual({ x: 0, y: 0, w: 125, h: 200, r: 0 })
  })
})

describe('a keyboard with an ISO Enter', () => {
  it('keeps it on the keyboard and in its keyboard file', async () => {
    const demo = DEMOS.find((d) => d.id === 'macropad')!
    const session = await during(openSession(new VirtualTransport(demo.name, demo.halves[0].wiring, 150), demo.halves[0]))
    const hardware = {
      matrix: { Matrix: { rows: [16, 17], cols: [18, 19, 20], diodes: 'Col2Row' as const } },
      reserved_pins: [], debounce_ms: 5, encoders: [], split: 'None' as const,
    }
    await during(setHardware(session, hardware))
    const layout = starterLayout(hardware)
    layout[2] = { ...layout[2], ...SHAPES['ISO Enter'] }
    await during(setLayout(session, layout))
    expect(keyParts(layout)).toEqual([{ key: 2, x: -25, y: 0, w: 150, h: 100 }])

    // The keyboard keeps it apart from the rest of the shape and gives it back.
    expect(await during(session.client.request('GetKeyParts'))).toEqual({ KeyParts: [{ key: 2, x: -25, y: 0, w: 150, h: 100 }] })
    await during(save(session))
    expect((await during(session.client.layout()))[2]).toEqual(layout[2])

    // A keyboard file has it on the key, and an older one without it still reads.
    const file = parseDefinition(JSON.stringify(exportDefinition(session)))
    expect(file.layout[2].second).toEqual({ x: -25, y: 0, w: 150, h: 100 })
    const older = JSON.parse(JSON.stringify(file))
    delete older.layout[2].second
    expect(parseDefinition(JSON.stringify(older)).layout[2].second).toBeUndefined()

    // Plain again: the keyboard forgets it.
    await during(setLayout(session, starterLayout(hardware)))
    expect(await during(session.client.request('GetKeyParts'))).toEqual({ KeyParts: [] })
  })
})
