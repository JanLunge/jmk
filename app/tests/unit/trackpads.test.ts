import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { DEMOS } from '../../src/lib/demos'
import { pointersOf as filePointers, type Half } from '../../src/lib/definition'
import { CIRQUE_ADDRESS, i2cTrackpadWiring, MAX_POINTERS, newPointer, pointerPins, trackballWiring, withFoundTrackpads } from '../../src/lib/pointers'
import type { FoundSensor, Pointer } from '../../src/lib/protocol'
import { addFoundTrackpads, changePointer, openSession, removePointer, setPointers, type Session } from '../../src/lib/session'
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

let uid = 250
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

const PAD = { address: CIRQUE_ADDRESS, sda: 14, scl: 15 }
const BALL: Pointer = newPointer(trackballWiring({ sck: 2, mosi: 3, miso: 4, cs: 5 }))
const pointersOf = (session: Session) => session.pointers.map((status) => status.pointer)

describe('trackpads found by the keyboard', () => {
  it('are added once each, Cirques only, as far as the list has room', () => {
    const oled = { address: 0x3c, sda: 2, scl: 3 }
    const added = withFoundTrackpads([BALL], [PAD, oled])
    expect(added).toEqual([BALL, newPointer(i2cTrackpadWiring(14, 15))])
    // Found again: already there.
    expect(withFoundTrackpads(added, [PAD])).toEqual(added)
    const many = Array.from({ length: 6 }, (_, at) => ({ address: CIRQUE_ADDRESS, sda: 2 * at, scl: 2 * at + 1 }))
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
