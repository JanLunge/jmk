import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { DEMOS } from '../../src/lib/demos'
import { parseDefinition, pointersOf as filePointers, type Half } from '../../src/lib/definition'
import { CHIP_NAMES, i2cTrackpadWiring, MAX_POINTERS, newPointer, pointerPins, seesSeveralFingers, trackballWiring, trackpadHeading, withFoundTrackpads } from '../../src/lib/pointers'
import type { FoundSensor, Pointer } from '../../src/lib/protocol'
import { addFoundTrackpads, applyDefinition, changePointer, exportDefinition, openSession, pinsInUse, removePointer, setPointers, type Session } from '../../src/lib/session'
import { advanceVirtualTime, VirtualTransport } from '../../src/lib/transport'
import { bridge, loadBridge } from '../../src/lib/wasm'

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

// Ids of the virtual keyboards: a byte, so this file keeps to 160 to 199.
let uid = 160
async function macropad(): Promise<Session> {
  const demo = DEMOS.find((d) => d.id === 'macropad')!
  return during(openSession(new VirtualTransport(demo.name, demo.halves[0].wiring, uid++), demo.halves[0]))
}

/** The virtual keyboard has no I2C to search; it answers as if it had found these. */
function finds(session: Session, found: FoundSensor[] | Error) {
  session.client.findSensors = async () => {
    if (found instanceof Error) throw found
    return found
  }
}

const PAD = { address: 0x2a, sda: 14, scl: 15 }
const BALL: Pointer = newPointer(trackballWiring({ sck: 2, mosi: 3, miso: 4, cs: 5 }))
const pointersOf = (session: Session) => session.settings.pointers.map((status) => status.pointer)

describe('trackpads found by the keyboard', () => {
  it('are added once each, trackpads only, as far as the list has room', () => {
    const oled = { address: 0x3c, sda: 2, scl: 3 }
    const added = withFoundTrackpads([BALL], [PAD, oled])
    expect(added).toEqual([BALL, newPointer(i2cTrackpadWiring(14, 15))])
    // Found again: already there.
    expect(withFoundTrackpads(added, [PAD])).toEqual(added)
    // An Azoteq on the same bus is a trackpad of its own.
    const azoteq = { address: 0x74, sda: 14, scl: 15 }
    expect(withFoundTrackpads(added, [PAD, azoteq])).toEqual([...added, newPointer(i2cTrackpadWiring(14, 15, 'Iqs5xx'))])
    const many = Array.from({ length: 6 }, (_, at) => ({ address: 0x2a, sda: 2 * at, scl: 2 * at + 1 }))
    expect(withFoundTrackpads([], many)).toHaveLength(MAX_POINTERS)
  })

  it('are set up on the keyboard, and a keyboard that cannot search adds none', async () => {
    const session = await macropad()
    finds(session, [PAD])
    expect(await during(addFoundTrackpads(session))).toBe(1)
    expect(pointersOf(session)).toEqual([newPointer(i2cTrackpadWiring(14, 15))])
    expect(await during(addFoundTrackpads(session))).toBe(0)

    finds(session, new Error('Unsupported'))
    expect(await during(addFoundTrackpads(session))).toBeNull()
  })
})

describe('a pointer\'s settings', () => {
  const tuned = (): Pointer => ({ ...newPointer(i2cTrackpadWiring(14, 15)), settings: [{ GlideFriction: 0 }, { TapMs: 150 }] })

  it('are kept by the keyboard', async () => {
    const session = await macropad()
    await during(setPointers(session, [tuned()]))
    expect(pointersOf(session)).toEqual([tuned()])
  })

  it('go into a keyboard file and come back from it', async () => {
    const session = await macropad()
    await during(setPointers(session, [tuned()]))
    const file = parseDefinition(JSON.stringify(exportDefinition(session)))
    const other = await macropad()
    await during(applyDefinition(other, file))
    expect(pointersOf(other)).toEqual([tuned()])
  })

  it('are refused when one comes twice', async () => {
    const session = await macropad()
    const twice = { ...tuned(), settings: [{ TapMs: 150 }, { TapMs: 100 }] }
    await expect(during(setPointers(session, [twice]))).rejects.toThrow()
  })

  it('start empty, and each new pointer has a list of its own', () => {
    const one = newPointer(i2cTrackpadWiring(14, 15))
    const two = newPointer(i2cTrackpadWiring(16, 17))
    expect(one.settings).toEqual([])
    one.settings.push({ TapMs: 100 })
    expect(two.settings).toEqual([])
  })
})

/** A Cirque set for SPI, on pins the macro pad leaves free. */
const SPI_PAD = (): Pointer => newPointer({ chip: 'Cirque', bus: { Spi: { sck: 6, mosi: 7, miso: 8, cs: 9 } }, ready: null })

describe('a trackpad on SPI', () => {
  it('is set up with its four pins, which count as used', async () => {
    const session = await macropad()
    await during(setPointers(session, [BALL, SPI_PAD()]))
    expect(pointersOf(session)).toEqual([BALL, SPI_PAD()])
    expect([...pinsInUse(session)]).toEqual(expect.arrayContaining([6, 7, 8, 9]))
  })
})

describe('pointers in a keyboard file', () => {
  it('in the shape before protocol 31 are left out', () => {
    const old = { ...BALL, wiring: { Pmw33xx: { sck: 2, mosi: 3, miso: 4, cs: 5 } } }
    const half = { hardware: { matrix: 'None' }, pointers: [old, BALL] } as unknown as Half
    expect(filePointers(half)).toEqual([BALL])
  })

  it('count a ready pin as used', () => {
    const ball = { ...BALL, wiring: { ...BALL.wiring, ready: 10 } }
    expect(pointerPins(ball)).toEqual([2, 3, 4, 5, 10])
  })
})

describe('what the firmware knows of the chips', () => {
  it('covers every chip the app has a name for, and no other', () => {
    expect(Object.keys(bridge<object>({ op: 'chips' })).sort()).toEqual(Object.keys(CHIP_NAMES).sort())
  })

  it('says which see several fingers', () => {
    expect(seesSeveralFingers(newPointer(i2cTrackpadWiring(14, 15, 'Iqs5xx')))).toBe(true)
    expect(seesSeveralFingers(newPointer(i2cTrackpadWiring(14, 15)))).toBe(false)
    expect(seesSeveralFingers(BALL)).toBe(false)
  })
})

describe('a trackpad\'s heading', () => {
  const cirque = newPointer(i2cTrackpadWiring(14, 15))
  const azoteq = newPointer(i2cTrackpadWiring(16, 17, 'Iqs5xx'))

  it('names its chip, without a number when it is the only one with that chip', () => {
    expect(trackpadHeading([cirque], 0)).toBe('Cirque trackpad')
    expect(trackpadHeading([cirque, azoteq], 1)).toBe('Azoteq trackpad')
  })

  it('numbers it among those with the same chip', () => {
    const other = newPointer(i2cTrackpadWiring(18, 19, 'Iqs5xx'))
    const pads = [cirque, azoteq, other]
    expect(trackpadHeading(pads, 0)).toBe('Cirque trackpad')
    expect(trackpadHeading(pads, 1)).toBe('Azoteq trackpad 1')
    expect(trackpadHeading(pads, 2)).toBe('Azoteq trackpad 2')
  })
})

describe('each pointer of a board', () => {
  it('is changed or removed on its own, the others stay as they are', async () => {
    const session = await macropad()
    const pad = newPointer(i2cTrackpadWiring(14, 15))
    await during(setPointers(session, [BALL, pad]))
    await during(changePointer(session, 1, { scroll: true, invert_y: true }))
    expect(pointersOf(session)).toEqual([BALL, { ...pad, scroll: true, invert_y: true }])
    await during(removePointer(session, 0))
    expect(pointersOf(session)).toEqual([{ ...pad, scroll: true, invert_y: true }])
  })
})
