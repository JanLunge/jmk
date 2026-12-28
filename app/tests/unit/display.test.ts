import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { DEMOS } from '../../src/lib/demos'
import { clockPins, DEFAULT_LOOK, NO_PICTURE, ORIENTATIONS, orientationOf, pictureFromPixels, pictureGet, pictureSize, dataPins, drawDisplay, drivesDisplay, foundDisplay, isBus, layerNames, newDisplay, type Screen } from '../../src/lib/display'
import type { FoundSensor } from '../../src/lib/protocol'
import { addFoundDisplay, canDisplay, canStyleDisplay, openSession, pinsInUse, setDisplay, setDisplayLook, setDisplayPicture, setOrientation, type Session } from '../../src/lib/session'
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
  const screen: Screen = { on: true, brightness: 0x8f, text_size: 2, portrait: false, picture: false, layer: 2, mods: 0, caps_lock: true, half: null }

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
    expect(session.settings.display).toEqual(newDisplay(14, 15))
    expect(session.displayFound).toBe(true)
    expect(pinsInUse(session).has(14)).toBe(true)
    expect(pinsInUse(session).has(15)).toBe(true)
    await during(setDisplay(session, null))
    expect(session.settings.display).toBeNull()
    expect(session.displayFound).toBe(false)
    expect(pinsInUse(session).has(14)).toBe(false)
  })

  it('is found by the keyboard and set up with the usual settings', async () => {
    const session = await macropad()
    finds(session, [{ address: 0x2a, sda: 2, scl: 3 }])
    expect(await during(addFoundDisplay(session))).toBe(false)
    finds(session, [{ address: 0x3c, sda: 14, scl: 15 }])
    expect(await during(addFoundDisplay(session))).toBe(true)
    expect(session.settings.display).toEqual(newDisplay(14, 15))
  })

  it('takes a look of its own and keeps it', async () => {
    const session = await macropad()
    expect(canStyleDisplay(session)).toBe(true)
    expect(session.settings.displayLook).toEqual(DEFAULT_LOOK)
    const look = { ...DEFAULT_LOOK, brightness: 40, text_size: 3, dim_after_s: 30, off_after_s: 300 }
    await during(setDisplayLook(session, look))
    expect(session.settings.displayLook).toEqual(look)
    expect(await during(session.client.displayLook())).toEqual(look)
    await expect(during(setDisplayLook(session, { ...look, text_size: 4 }))).rejects.toThrow()
    expect(session.settings.displayLook).toEqual(look)
  })

  it('takes a picture in parts and keeps it', async () => {
    const session = await macropad()
    await during(setDisplay(session, newDisplay(14, 15)))
    expect(session.settings.displayPicture).toEqual(NO_PICTURE)
    // A whole 128 by 64 picture is four parts.
    const picture = { width: 128, height: 64, bits: Array.from({ length: 1024 }, (_, at) => at % 251) }
    await during(setDisplayPicture(session, picture))
    expect(await during(session.client.displayPicture())).toEqual(picture)
    await during(setDisplayPicture(session, NO_PICTURE))
    expect(await during(session.client.displayPicture())).toEqual(NO_PICTURE)
  })

  it('turns all four ways with the chip’s half turn and the upright drawing', async () => {
    const session = await macropad()
    await during(setDisplay(session, newDisplay(14, 15)))
    for (const { degrees, portrait, flip } of ORIENTATIONS) {
      await during(setOrientation(session, degrees))
      expect([session.settings.display?.flip, session.settings.displayLook.portrait]).toEqual([flip, portrait])
      expect(orientationOf(flip, portrait)).toBe(degrees)
    }
    expect(await during(session.client.displayLook())).toEqual(session.settings.displayLook)
  })
})

describe('a picture', () => {
  const solid = (width: number, height: number, level: number) =>
    Array.from({ length: width * height * 4 }, (_, at) => (at % 4 === 3 ? 255 : level))

  it('lights the light pixels, or the dark ones inverted', () => {
    expect(pictureFromPixels(solid(16, 2, 255), 16, 2).bits).toEqual([0xff, 0xff, 0xff, 0xff])
    expect(pictureFromPixels(solid(16, 2, 0), 16, 2).bits).toEqual([0, 0, 0, 0])
    expect(pictureFromPixels(solid(16, 2, 0), 16, 2, true).bits).toEqual([0xff, 0xff, 0xff, 0xff])
    // A row of 10 pixels takes two bytes, the last six bits unused.
    expect(pictureFromPixels(solid(10, 1, 255), 10, 1).bits).toEqual([0xff, 0xc0])
  })

  it('keeps mid grey as dots, about half of them lit', () => {
    const grey = pictureFromPixels(solid(32, 32, 128), 32, 32)
    let lit = 0
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) lit += Number(pictureGet(grey, x, y))
    expect(lit).toBeGreaterThan(400)
    expect(lit).toBeLessThan(624)
  })

  it('is fitted to the display upright or wide', () => {
    expect(pictureSize(32, false)).toEqual({ width: 128, height: 32 })
    expect(pictureSize(64, true)).toEqual({ width: 64, height: 128 })
  })

  it('shows in place of the status, drawn by the firmware', () => {
    const config = { ...newDisplay(2, 3), widgets: 4 }
    const screen: Screen = { on: true, brightness: 0x8f, text_size: 2, portrait: false, picture: true, layer: 0, mods: 0, caps_lock: true, half: null }
    // One pixel lit in the middle of a two by two picture.
    const rows = drawDisplay(config, screen, { width: 2, height: 2, bits: [0x80, 0] })
    expect(rows.flatMap((row, y) => row.flatMap((on, x) => (on ? [[x, y]] : [])))).toEqual([[63, 15]])
  })
})
