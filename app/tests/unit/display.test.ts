import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { DEMOS } from '../../src/lib/demos'
import { clockPins, DEFAULT_LOOK, dataPins, drawDisplay, drivesDisplay, foundDisplay, isBus, layerNames, newDisplay, type Screen } from '../../src/lib/display'
import type { FoundSensor } from '../../src/lib/protocol'
import { addFoundDisplay, canDisplay, canStyleDisplay, openSession, pinsInUse, setDisplay, setDisplayLook, type Session } from '../../src/lib/session'
import { advanceVirtualTime, VirtualTransport } from '../../src/lib/transport'
import { loadBridge } from '../../src/lib/wasm'

beforeAll(async () => {
  await loadBridge(readFileSync(new URL('../../src/wasm/jmk.wasm', import.meta.url)))
})

/** Run an async action while virtual time keeps moving. */
async function during<T>(work: Promise<T>): Promise<T> {
  const pump = setInterval(() => advanceVirtualTime(5), 1)
  try {
    return await work
  } finally {
    clearInterval(pump)
  }
}

let uid = 120
async function macropad(): Promise<Session> {
  const demo = DEMOS.find((d) => d.id === 'macropad')!
  return during(openSession(new VirtualTransport(demo.name, demo.halves[0].wiring, uid++), demo.halves[0]))
}

/** The virtual keyboard has no I2C to search; it answers as if it had found these. */
function finds(session: Session, found: FoundSensor[]) {
  session.client.findSensors = async () => found
}

describe('which keyboards drive a display', () => {
  it('needs firmware from protocol 32 on an RP2040 or RP2350', () => {
    expect(drivesDisplay({ protocol: 32, mcu: 'Rp2040' })).toBe(true)
    expect(drivesDisplay({ protocol: 32, mcu: 'Rp2350' })).toBe(true)
    expect(drivesDisplay({ protocol: 31, mcu: 'Rp2040' })).toBe(false)
    expect(drivesDisplay({ protocol: 32, mcu: 'Nrf52840' })).toBe(false)
  })
})

describe('the pins of a display', () => {
  it('make a bus only where one of the chip’s I2C blocks reaches both', () => {
    expect(isBus(0, 1)).toBe(true)
    expect(isBus(2, 3)).toBe(true)
    expect(isBus(4, 9)).toBe(true)
    expect(isBus(0, 3)).toBe(false)
    expect(isBus(1, 2)).toBe(false)
    const free = [0, 1, 2, 3, 4, 5, 9]
    expect(dataPins(free)).toEqual([0, 2, 4])
    expect(clockPins(free, 0)).toEqual([1, 5, 9])
    expect(clockPins(free, 2)).toEqual([3])
  })

  it('are found among other I2C devices', () => {
    const pad = { address: 0x2a, sda: 14, scl: 15 }
    expect(foundDisplay([pad])).toBeUndefined()
    expect(foundDisplay([pad, { address: 0x3d, sda: 2, scl: 3 }])).toEqual({ address: 0x3d, sda: 2, scl: 3 })
  })
})

describe('layer names', () => {
  it('fit the display: ten printable characters, and none after the last given', () => {
    expect(layerNames(['Base', '', 'Numbers and symbols', ''])).toEqual(['Base', '', 'Numbers an'])
    expect(layerNames(['Größe'])).toEqual(['Gr??e'])
    expect(layerNames(['', ' '])).toEqual([])
  })
})

describe('the preview', () => {
  const screen: Screen = { on: true, brightness: 0x8f, text_size: 2, layer: 2, mods: 0, caps_lock: true, half: null }

  it('is drawn by the firmware’s code, as tall as the display', () => {
    const short = drawDisplay(newDisplay(2, 3), screen)
    expect(short).toHaveLength(32)
    expect(short[0]).toHaveLength(128)
    const tall = drawDisplay({ ...newDisplay(2, 3), height: 64 }, screen)
    expect(tall).toHaveLength(64)
    // Something is lit, and a display that is off is dark.
    expect(short.flat().some(Boolean)).toBe(true)
    expect(drawDisplay(newDisplay(2, 3), { ...screen, on: false }).flat().some(Boolean)).toBe(false)
  })

  it('shows the layer by its name once it has one', () => {
    const unnamed = drawDisplay(newDisplay(2, 3), screen)
    const named = drawDisplay({ ...newDisplay(2, 3), layer_names: ['', '', 'Nav'] }, screen)
    // "Layer 2" is wider than "Nav": the first rows differ.
    expect(named.slice(0, 14)).not.toEqual(unnamed.slice(0, 14))
    // Without the layer widget, Caps Lock moves to the top.
    const caps = drawDisplay({ ...newDisplay(2, 3), widgets: 4 }, screen)
    expect(caps[0].slice(0, 25).every(Boolean)).toBe(true)
  })

  it('draws the layer’s name at the size asked for, smaller when it does not fit', () => {
    const config = { ...newDisplay(2, 3), widgets: 1, layer_names: ['Base', '', '', 'Navigation'] }
    const tallest = (rows: boolean[][]) => rows.reduce((last, row, y) => (row.some(Boolean) ? y + 1 : last), 0)
    const at = (text_size: number, layer = 0) => drawDisplay(config, { ...screen, layer, text_size })
    // Seven rows of the font, times the size.
    expect([1, 2, 3].map((size) => tallest(at(size)))).toEqual([7, 14, 21])
    // Ten letters do not fit three times as large: twice.
    expect(tallest(at(3, 3))).toBe(14)
  })
})

describe('a display on a keyboard', () => {
  it('is set up, takes its pins, and comes off again', async () => {
    const session = await macropad()
    expect(canDisplay(session)).toBe(true)
    await during(setDisplay(session, newDisplay(14, 15)))
    expect(session.display).toEqual({ config: newDisplay(14, 15), found: true })
    expect(pinsInUse(session).has(14)).toBe(true)
    expect(pinsInUse(session).has(15)).toBe(true)
    await during(setDisplay(session, null))
    expect(session.display).toEqual({ config: null, found: false })
    expect(pinsInUse(session).has(14)).toBe(false)
  })

  it('is found by the keyboard and set up with the usual settings', async () => {
    const session = await macropad()
    finds(session, [{ address: 0x2a, sda: 2, scl: 3 }])
    expect(await during(addFoundDisplay(session))).toBe(false)
    finds(session, [{ address: 0x3c, sda: 14, scl: 15 }])
    expect(await during(addFoundDisplay(session))).toBe(true)
    expect(session.display.config).toEqual(newDisplay(14, 15))
  })

  it('takes a look of its own and keeps it', async () => {
    const session = await macropad()
    expect(canStyleDisplay(session)).toBe(true)
    expect(session.displayLook).toEqual(DEFAULT_LOOK)
    const look = { brightness: 40, text_size: 3, dim_after_s: 30, off_after_s: 300 }
    await during(setDisplayLook(session, look))
    expect(session.displayLook).toEqual(look)
    expect(await during(session.client.displayLook())).toEqual(look)
    await expect(during(setDisplayLook(session, { ...look, text_size: 4 }))).rejects.toThrow()
    expect(session.displayLook).toEqual(look)
  })
})
