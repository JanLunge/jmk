import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { DEMOS } from '../../src/lib/demos'
import { openSession, setController, type Session } from '../../src/lib/session'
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

async function macropad(): Promise<Session> {
  const demo = DEMOS.find((d) => d.id === 'macropad')!
  return during(openSession(new VirtualTransport(demo.name, demo.halves[0].wiring, 230), demo.halves[0]))
}

const sorted = (pins: number[]) => [...pins].sort((a, b) => a - b)

describe('changing the controller board', () => {
  it("lets go of the old board's own pins and protects the new one's", async () => {
    const session = await macropad()
    await during(setController(session, 'promicro-rp2040'))
    expect(session.settings.meta.controller).toBe('promicro-rp2040')
    expect(session.settings.hardware.reserved_pins).toContain(17) // its LED

    // On the long board GP17 is a pad like any other; GP29 reads the supply.
    await during(setController(session, 'pico'))
    expect(session.settings.hardware.reserved_pins).not.toContain(17)
    expect(sorted(session.settings.hardware.reserved_pins)).toEqual([23, 24, 25, 29])

    // The tiny board has only its LED (GP16); GP29 is a pad on it.
    await during(setController(session, 'rp2040-zero'))
    expect(session.settings.hardware.reserved_pins).toEqual([16])
  })

  it('keeps pins the user protected', async () => {
    const session = await macropad()
    await during(setController(session, 'pico'))
    session.settings.hardware.reserved_pins.push(8)
    await during(setController(session, 'generic'))
    expect(session.settings.hardware.reserved_pins).toEqual([8])
  })
})
