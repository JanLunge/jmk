// Changes to the settings of a virtual keyboard, several at a time.
import { readFileSync } from 'node:fs'
import { beforeAll, expect, it, vi } from 'vitest'
import { newDisplay } from '../../src/lib/display'
import { i2cTrackpadWiring, newPointer } from '../../src/lib/pointers'
import { applyDefinition, exportDefinition, openSession, setAction, setDisplay, setHardware, setLayout, setLighting, setMeta, starterLayout, type Session } from '../../src/lib/session'
import { advanceVirtualTime, VirtualTransport } from '../../src/lib/transport'
import { loadBridge } from '../../src/lib/wasm'
import { starterAction } from './keys'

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

/** Long enough for a change to count as finished. */
const rest = () => new Promise((done) => setTimeout(done, 450))

let uid = 100
async function pad(): Promise<Session> {
  const session = await during(openSession(new VirtualTransport('Pad', { switches: [], encoders: [] }, uid++)))
  const hardware = {
    matrix: { Matrix: { rows: [16, 17], cols: [18, 19, 20], diodes: 'Col2Row' as const } },
    reserved_pins: [], debounce_ms: 5, encoders: [], split: 'None' as const,
  }
  await during(setHardware(session, hardware))
  await during(setLayout(session, starterLayout(hardware)))
  session.setup = false
  session.settingsManager.startHistory()
  return session
}

const limits = (session: Session, values: number[]) => values.map((limit) => setLighting(session, { ...session.settings.lighting, limit }))

it('shows a change at once, and sends only the newest of those that wait', async () => {
  const session = await pad()
  const sent = vi.spyOn(session.client, 'setLighting')
  const changes = limits(session, [10, 20, 30, 40, 50])
  expect(session.settings.lighting.limit).toBe(50)
  await during(Promise.all(changes))
  expect(sent.mock.calls.map(([lighting]) => lighting.limit)).toEqual([50])
  expect((await during(session.client.lighting())).limit).toBe(50)
})

it('makes a change that is still on its way a step of its own before it undoes', async () => {
  const session = await pad()
  const before = session.settings.lighting.limit
  const changes = limits(session, [10, 20, 30])
  expect(await during(session.settingsManager.undo())).toBe(true)
  await during(Promise.all(changes))
  expect((await during(session.client.lighting())).limit).toBe(before)
  expect(session.settingsManager.steps).toMatchObject({ undo: 0, redo: 1 })
})

it('gives a change made during an undo a step of its own', async () => {
  const session = await pad()
  await during(setDisplay(session, newDisplay(2, 3)))
  await rest()
  const undoing = session.settingsManager.undo()
  await during(vi.waitFor(() => expect(session.settings.display).toBeNull()))
  await during(Promise.all([undoing, setAction(session, 0, 1, starterAction(1))]))
  await rest()
  expect((await during(session.client.actions(0, 2)))[1]).toEqual(starterAction(1))
  expect((await during(session.client.display())).config).toBeNull()
  expect(session.settingsManager.steps).toMatchObject({ undo: 1, redo: 0 })
})

it('shows what the keyboard has after it refused, and keeps the other changes and the undo list', async () => {
  const session = await pad()
  await during(setAction(session, 0, 1, starterAction(1)))
  await rest()
  const refused = setLighting(session, { ...session.settings.lighting, pin: 18 })
  const later = setMeta(session, { ...session.settings.meta, name: 'Later' })
  expect(session.settings.lighting.pin).toBe(18)
  await during(Promise.all([expect(refused).rejects.toThrow('used twice'), later]))
  expect(session.settings.lighting.pin).toBeNull()
  expect(session.settings.meta.name).toBe('Later')
  expect((await during(session.client.meta())).name).toBe('Later')
  await rest()
  expect(session.settingsManager.steps.undo).toBe(2)
})

it('knows what the keyboard has after a keyboard file was refused halfway', async () => {
  const session = await pad()
  await during(setAction(session, 0, 1, starterAction(1)))
  await rest()
  const before = session.settings.lighting
  const file = exportDefinition(session)
  file.lighting = { ...before, limit: 33 }
  // On pins of the keys. The trackpads come last, so the lights are changed by then.
  file.halves[0].pointers = [newPointer(i2cTrackpadWiring(16, 17))]
  await during(expect(applyDefinition(session, file)).rejects.toThrow('used twice'))
  expect(session.settings.lighting.limit).toBe(33)
  expect(session.settingsManager.steps.undo).toBe(0)

  await during(setLighting(session, before))
  expect((await during(session.client.lighting())).limit).toBe(before.limit)
})
