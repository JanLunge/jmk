import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { DEMOS } from '../../src/lib/demos'
import { i2cTrackpadWiring, newPointer } from '../../src/lib/pointers'
import { openSession, pinsInUse, type Session } from '../../src/lib/session'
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

/** The macro pad as set up: keys on GP2–GP5, a knob on GP10 and GP11. */
async function macropad(): Promise<Session> {
  const demo = DEMOS.find((d) => d.id === 'macropad')!
  const session = await during(openSession(new VirtualTransport(demo.name, demo.halves[0].wiring, 231), demo.halves[0]))
  session.settings.hardware = {
    ...session.settings.hardware,
    matrix: { Direct: { pins: [2, 3, 4, 5], active_high: false } },
    encoders: [{ a: { Ground: 10 }, b: { Ground: 11 }, steps_per_detent: 4 }],
  }
  return session
}

describe('the pins a board uses', () => {
  it('count every part: keys, knobs, lights, their power, the plain light, the battery and the pointers', async () => {
    const session = await macropad()
    session.settings.lighting = { ...session.settings.lighting, pin: 16 }
    session.settings.lightPower = 17
    session.settings.indicators = { ...session.settings.indicators, pin: 25 }
    session.settings.power = { ...session.settings.power, battery: { Divider: { pin: 29, ratio_permille: 2000, enable_low: 24 } } }
    session.settings.pointers = [{ pointer: newPointer(i2cTrackpadWiring(14, 15)), found: true }]
    const used = pinsInUse(session)
    for (const pin of [2, 3, 4, 5, 10, 11, 16, 17, 25, 29, 24, 14, 15]) expect(used.has(pin), `GP${pin}`).toBe(true)
    expect(used.has(20)).toBe(false)
  })

  it('leave out the pins of the part being chosen for, and only those', async () => {
    const session = await macropad()
    session.settings.pointers = [{ pointer: newPointer(i2cTrackpadWiring(14, 15)), found: true }]
    // Looking for a missing key: the keys' own pins may be probed, a trackpad's never.
    const used = pinsInUse(session, [2, 3, 4, 5])
    expect([2, 3, 4, 5].some((pin) => used.has(pin))).toBe(false)
    expect(used.has(14) && used.has(15) && used.has(10)).toBe(true)
    // A part without a pin yet leaves nothing out.
    expect(pinsInUse(session, [null]).size).toBe(pinsInUse(session).size)
  })
})
