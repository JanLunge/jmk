// Undo and redo against a virtual keyboard.
import { readFileSync } from 'node:fs'
import { beforeAll, expect, it, vi } from 'vitest'
import { planAddedKey } from '../../src/lib/addkey'
import { DEMOS } from '../../src/lib/demos'
import { newDisplay } from '../../src/lib/display'
import { i2cTrackpadWiring, newPointer } from '../../src/lib/pointers'
import {
  changePointer,
  openSession,
  readSettings,
  removePointer,
  save,
  rewire,
  setAction,
  setCombos,
  setDisplay,
  setDisplayLook,
  setDisplayPicture,
  setHardware,
  setIndicators,
  setLayerColor,
  setLayerCount,
  setLayerLight,
  setLayerWith,
  setLayout,
  setLetterRows,
  setLighting,
  setLightsOff,
  setLightPower,
  setMacro,
  setMacroName,
  setMeta,
  setPointers,
  setPower,
  setProfile,
  setTapDance,
  starterLayout,
  type Session,
  type Settings,
} from '../../src/lib/session'
import type { SettingName } from '../../src/lib/settingsManager'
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

let uid = 200
async function pad(radio = false): Promise<Session> {
  const demo = DEMOS.find((d) => d.id === 'macropad')!
  const keyboard = () => new VirtualTransport(demo.name, demo.halves[0].wiring, uid++)
  const transport = keyboard()
  if (radio) VirtualTransport.connectRadio(transport, keyboard())
  const session = await during(openSession(transport, demo.halves[0]))
  const hardware = {
    matrix: { Matrix: { rows: [16, 17], cols: [18, 19, 20], diodes: 'Col2Row' as const } },
    reserved_pins: [], debounce_ms: 5, encoders: [], split: 'None' as const,
  }
  await during(setHardware(session, hardware))
  await during(setLayout(session, starterLayout(hardware)))
  await during(setAction(session, 0, 0, starterAction(0)))
  session.setup = false
  session.settingsManager.startHistory()
  return session
}

it('takes changes back one step at a time, on the keyboard too, and makes them again', async () => {
  const session = await pad()
  const state = session.settingsManager.steps
  expect(state.undo).toBe(0)

  // Two keys at once are one step; a later change is another.
  await during(setAction(session, 0, 1, starterAction(1)))
  await during(setAction(session, 0, 2, starterAction(2)))
  await rest()
  await during(setLayerCount(session, 2))
  await during(setAction(session, 1, 0, starterAction(9)))
  await rest()
  const moved = session.settings.layout.map((key, pos) => (pos === 0 ? { ...key, x: key.x + 40 } : key))
  await during(setLayout(session, moved))
  await rest()
  expect(state.undo).toBe(3)

  // Saved in between: undo still works, the list is the app's own.
  await during(save(session))

  expect(await during(session.settingsManager.undo())).toBe(true)
  expect(session.settings.layout[0].x).toBe(0)
  expect((await during(session.client.layout()))[0].x).toBe(0)

  expect(await during(session.settingsManager.undo())).toBe(true)
  expect(session.settings.layers.length).toBe(1)
  expect(await during(session.client.layerCount())).toBe(1)

  expect(await during(session.settingsManager.undo())).toBe(true)
  expect(session.settings.layers[0].slice(0, 3)).toEqual([starterAction(0), 'Transparent', 'Transparent'])
  expect((await during(session.client.actions(0, 3)))).toEqual(session.settings.layers[0].slice(0, 3))
  expect(await during(session.settingsManager.undo())).toBe(false)
  expect(state).toMatchObject({ undo: 0, redo: 3 })

  expect(await during(session.settingsManager.redo())).toBe(true)
  expect((await during(session.client.actions(0, 3)))).toEqual([starterAction(0), starterAction(1), starterAction(2)])
  expect(await during(session.settingsManager.redo())).toBe(true)
  expect((await during(session.client.actions(1, 1)))).toEqual([starterAction(9)])

  // A new change after going back drops what could be made again.
  await during(setAction(session, 0, 1, starterAction(5)))
  await rest()
  expect(state).toMatchObject({ undo: 3, redo: 0 })
})

it('forgets the oldest step when there are more than it keeps', async () => {
  const session = await pad()
  session.settingsManager.startHistory(5)
  const state = session.settingsManager.steps
  const name = async () => (await during(session.client.meta())).name
  for (const number of [1, 2, 3, 4, 5, 6, 7]) {
    await during(setMeta(session, { ...session.settings.meta, name: `Name ${number}` }))
    await rest()
    expect(state.undo).toBe(Math.min(number, 5))
  }

  // Five steps back from the seventh name is the second; the first is forgotten.
  for (const number of [6, 5, 4, 3, 2]) {
    expect(await during(session.settingsManager.undo())).toBe(true)
    expect(await name()).toBe(`Name ${number}`)
  }
  expect(await during(session.settingsManager.undo())).toBe(false)
  expect(await name()).toBe('Name 2')
  expect(state).toMatchObject({ undo: 0, redo: 5 })

  for (const number of [3, 4, 5, 6, 7]) {
    expect(await during(session.settingsManager.redo())).toBe(true)
    expect(await name()).toBe(`Name ${number}`)
  }
  expect(await during(session.settingsManager.redo())).toBe(false)
})

/** Every setting as the keyboard itself has it, not as the app remembers it. */
async function held(session: Session): Promise<Settings> {
  const copy: Session = { ...session, settings: { ...session.settings }, pressed: new Set(), usedLayer: new Map() }
  await during(readSettings(copy))
  return copy.settings
}

/** One change to each setting. The type check fails while one is missing. */
const CHANGES: Record<SettingName, (session: Session) => Promise<unknown>> = {
  hardware: (session) => setHardware(session, { ...session.settings.hardware, debounce_ms: 9 }),
  meta: (session) => setMeta(session, { ...session.settings.meta, name: 'Another name' }),
  layout: (session) => setLayout(session, session.settings.layout.map((key) => ({ ...key, x: key.x + 40 }))),
  layers: (session) => setAction(session, 0, 1, starterAction(1)),
  layerColors: (session) => setLayerColor(session, 0, 3),
  layersWith: (session) => setLayerWith(session, 2, 0b011),
  layerLights: (session) => setLayerLight(session, 1, 'Tint'),
  lightsOff: (session) => setLightsOff(session, true),
  profiles: (session) => setProfile(session, 0, { ...session.settings.profiles[0], tapping_term_ms: 321 }),
  combos: (session) => setCombos(session, [{ keys: [0, 1], action: starterAction(4), timeout_ms: 40 }]),
  macros: (session) => setMacro(session, 1, [{ DelayMs: 70 }]),
  macroNames: (session) => setMacroName(session, 1, 'Wait'),
  tapDances: (session) => setTapDance(session, 0, { ...session.settings.tapDances[0], tapping_term_ms: 321 }),
  letterRows: (session) => setLetterRows(session, [[0, 1], [2], []]),
  lighting: (session) => setLighting(session, { ...session.settings.lighting, pin: 10 }),
  indicators: (session) => setIndicators(session, { ...session.settings.indicators, pin: 11 }),
  lightPower: (session) => setLightPower(session, 12),
  power: (session) => setPower(session, { battery: { Divider: { pin: 26, ratio_permille: 2000, enable_low: null } }, sleep_after_min: 7 }),
  pointers: (session) => setPointers(session, [newPointer(i2cTrackpadWiring(2, 3, 'Iqs5xx'))]),
  display: (session) => setDisplay(session, newDisplay(6, 7)),
  displayLook: (session) => setDisplayLook(session, { ...session.settings.displayLook, brightness: 10 }),
  displayPicture: (session) => setDisplayPicture(session, { width: 8, height: 1, bits: [170] }),
}

it('takes back a change to each setting there is, and makes it again', async () => {
  // With a radio, as only those have a battery.
  const session = await pad(true)
  await during(setLayerCount(session, 3))
  await rest()
  session.settingsManager.startHistory()
  const first = session.settingsManager.steps.undo
  const before = await held(session)

  const names = Object.keys(CHANGES) as SettingName[]
  for (const name of names) {
    await during(CHANGES[name](session))
    await rest()
  }
  const after = await held(session)
  for (const name of names) expect(after[name], name).not.toEqual(before[name])
  expect(session.settingsManager.steps.undo - first).toBe(names.length)

  for (const name of names) expect(await during(session.settingsManager.undo()), name).toBe(true)
  expect(await held(session)).toEqual(before)

  for (const name of names) expect(await during(session.settingsManager.redo()), name).toBe(true)
  expect(await held(session)).toEqual(after)
}, 60_000)

it('takes back an added key, with its wiring', async () => {
  const session = await pad()
  await during(setCombos(session, [{ keys: [0, 5], action: starterAction(4), timeout_ms: 40 }]))
  await rest()
  const before = await held(session)
  // On a column of its own, so the keys after it get other numbers.
  const plan = planAddedKey(session.settings.hardware, { kind: 'link', driven: 16, sensed: 21, diode: true })
  if (!plan.ok) throw new Error(plan.problem)
  expect(plan.rewired).toBe(true)
  await during(rewire(session, plan))
  await rest()
  const after = await held(session)
  expect(after.hardware).not.toEqual(before.hardware)

  expect(await during(session.settingsManager.undo())).toBe(true)
  expect(await held(session)).toMatchObject({ hardware: before.hardware, layout: before.layout, combos: before.combos })
  expect(session.settings.layers[0].slice(0, 6)).toEqual(before.layers[0].slice(0, 6))
  expect(await during(session.settingsManager.redo())).toBe(true)
  expect(await held(session)).toEqual(after)
})

it('gives keys and lights their pins back when they swapped them', async () => {
  const session = await pad()
  await during(setLighting(session, { ...session.settings.lighting, pin: 10 }))
  await rest()
  const before = await held(session)
  // One step: the lights go to a free pin, and a column of keys takes theirs.
  const matrix = { Matrix: { rows: [16, 17], cols: [18, 19, 10], diodes: 'Col2Row' as const } }
  await during(setLighting(session, { ...session.settings.lighting, pin: null }))
  await during(setHardware(session, { ...session.settings.hardware, matrix }))
  await during(setLighting(session, { ...session.settings.lighting, pin: 20 }))
  await rest()
  const after = await held(session)
  expect(session.settingsManager.steps.undo).toBe(2)

  expect(await during(session.settingsManager.undo())).toBe(true)
  expect(await held(session)).toEqual(before)
  expect(await during(session.settingsManager.redo())).toBe(true)
  expect(await held(session)).toEqual(after)
})

it('starts afresh when the link between two halves changes, or the number of keys on one', async () => {
  const session = await pad()
  const half = (offset: number) => ({ Half: { link: { Uart: { tx: 0, rx: 1 } }, offset } })
  const change = async () => {
    await during(setAction(session, 0, 1, session.settings.layers[0][1] === 'Transparent' ? starterAction(1) : 'Transparent'))
    await rest()
    expect(session.settingsManager.steps.undo).toBeGreaterThan(0)
  }
  await change()
  await during(setHardware(session, { ...session.settings.hardware, split: half(0) }))
  expect(session.settingsManager.steps.undo).toBe(0)
  await change()
  await during(setHardware(session, { ...session.settings.hardware, debounce_ms: 9 }))
  await rest()
  expect(session.settingsManager.steps.undo).toBe(2)
  await during(setHardware(session, { ...session.settings.hardware, matrix: { Matrix: { rows: [16, 17], cols: [18, 19], diodes: 'Col2Row' } } }))
  expect(session.settingsManager.steps.undo).toBe(0)
})

/** The trackpads the keyboard has. */
const trackpads = async (session: Session) => (await during(session.client.pointers())).map((status) => status.pointer)

it('takes back a trackpad setting, and leaves the key changed before it', async () => {
  const session = await pad()
  const trackpad = newPointer(i2cTrackpadWiring(2, 3, 'Iqs5xx'))
  await during(setPointers(session, [trackpad]))
  await rest()
  await during(setAction(session, 0, 1, starterAction(1)))
  await rest()
  await during(changePointer(session, 0, { settings: [{ GlideFriction: 200 }] }))
  await rest()

  expect(await during(session.settingsManager.undo())).toBe(true)
  expect(await trackpads(session)).toEqual([trackpad])
  expect(session.settings.pointers[0]).toEqual(trackpad)
  expect((await during(session.client.actions(0, 2)))[1]).toEqual(starterAction(1))

  expect(await during(session.settingsManager.redo())).toBe(true)
  expect((await trackpads(session))[0].settings).toEqual([{ GlideFriction: 200 }])

  // The key's own step leaves the trackpad alone.
  expect(await during(session.settingsManager.undo())).toBe(true)
  const sent = vi.spyOn(session.client, 'setPointers')
  expect(await during(session.settingsManager.undo())).toBe(true)
  expect((await during(session.client.actions(0, 2)))[1]).toBe('Transparent')
  expect(sent).not.toHaveBeenCalled()
})

it('brings back a removed trackpad whose pins the display has now', async () => {
  const session = await pad()
  const trackpad = { ...newPointer(i2cTrackpadWiring(2, 3, 'Iqs5xx')), invert_x: true }
  await during(setPointers(session, [trackpad]))
  await rest()
  // Together, so that both are one step. The display's bus shares one pin with the trackpad's.
  await during(Promise.all([removePointer(session, 0), setDisplay(session, newDisplay(2, 7))]))
  await rest()
  expect(session.settingsManager.steps.undo).toBe(2)
  expect((await during(session.client.display())).config).toEqual(newDisplay(2, 7))

  expect(await during(session.settingsManager.undo())).toBe(true)
  expect(await trackpads(session)).toEqual([trackpad])
  expect((await during(session.client.display())).config).toBeNull()
})

it('takes back changes to the display', async () => {
  const session = await pad()
  const display = newDisplay(2, 3)
  const look = session.settings.displayLook
  await during(setDisplay(session, display))
  await rest()
  await during(setDisplay(session, { ...display, height: 64 }))
  await rest()
  await during(setDisplayLook(session, { ...look, brightness: 10 }))
  await rest()
  await during(setDisplay(session, null))
  await rest()

  expect(await during(session.settingsManager.undo())).toBe(true)
  expect((await during(session.client.display())).config).toEqual({ ...display, height: 64 })
  expect(await during(session.settingsManager.undo())).toBe(true)
  expect(await during(session.client.displayLook())).toEqual(look)
  expect(await during(session.settingsManager.undo())).toBe(true)
  expect((await during(session.client.display())).config).toEqual(display)
  expect(await during(session.settingsManager.undo())).toBe(true)
  expect((await during(session.client.display())).config).toBeNull()
})
