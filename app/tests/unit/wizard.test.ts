// The first-time setup itself, run without its pages, against a virtual keyboard.
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { createRenderer, h, type App } from 'vue'
import { app } from '../../src/lib/app'
import { DEFINITION_SCHEMA, parseDefinition } from '../../src/lib/definition'
import type { FoundSensor, HostEvent } from '../../src/lib/protocol'
import { knobKey } from '../../src/lib/layout'
import { HEIGHT_TEST_PICTURE } from '../../src/lib/display'
import { applyDefinition, exportDefinition, knobPositions, openSession, type Session } from '../../src/lib/session'
import { advanceVirtualTime, VirtualTransport } from '../../src/lib/transport'
import { loadBridge } from '../../src/lib/wasm'
import { CHEAPINO } from './cheapino'

const VOLUME_UP = 0xe9
const VOLUME_DOWN = 0xea

// The setup keeps time with performance.now(): here that is the keyboard's time.
let now = 0
const pass = (ms: number) => {
  now += ms
  advanceVirtualTime(ms)
}

beforeAll(async () => {
  await loadBridge(readFileSync(new URL('../../src/wasm/jmk.wasm', import.meta.url)))
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const stored = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  })
})

/** Wait for something the app and the keyboard work out between them. */
const until = (check: () => unknown) =>
  vi.waitFor(
    () => {
      pass(5)
      expect(check()).toBeTruthy()
    },
    { interval: 1, timeout: 5000 },
  )

/** Run an async action while the keyboard's time keeps moving. */
async function during<T>(work: Promise<T>): Promise<T> {
  const pump = setInterval(() => pass(5), 1)
  try {
    return await work
  } finally {
    clearInterval(pump)
  }
}

/** Vue without a page: the setup runs, and nothing is drawn. */
const { createApp } = createRenderer<object, object>({
  createElement: () => ({}),
  createText: () => ({}),
  createComment: () => ({}),
  insert: () => {},
  remove: () => {},
  patchProp: () => {},
  setText: () => {},
  setElementText: () => {},
  parentNode: () => null,
  nextSibling: () => null,
})

let page: App<object> | undefined
afterEach(() => page?.unmount())

async function startSetup(session: Session) {
  // Loaded here, as it looks into localStorage at once.
  const { createWizard } = await import('../../src/views/wizard/useWizard')
  let wizard!: ReturnType<typeof createWizard>
  page = createApp({
    setup() {
      wizard = createWizard({ session })
      return () => h('div')
    },
  })
  page.mount({})
  return wizard
}

const PAD: FoundSensor = { address: 0x74, sda: 8, scl: 9 }
const DISPLAY: FoundSensor = { address: 0x3c, sda: 10, scl: 11 }
/** The virtual keyboard has no I2C to search; it answers as if it had found these. */
function finds(session: Session, found: FoundSensor[]) {
  session.client.findSensors = async () => found
}

/** Turn the Cheapino's knob at a hand's pace. The contact that closes first says which way. */
function turn(transport: VirtualTransport, first: number, second: number, clicks: number) {
  for (let click = 0; click < clicks; click++) {
    for (const [contact, closed] of [[first, true], [second, true], [first, false], [second, false]] as const) {
      transport.setKey(contact, closed)
      pass(100)
    }
  }
}

const volume = (typed: HostEvent[]) => typed.flatMap((event) => ('Consumer' in event && event.Consumer ? [event.Consumer] : []))

it('sets up a Cheapino, and its knob changes the volume', async () => {
  const transport = new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, 1)
  const session = await during(openSession(transport))
  const startProbe = vi.spyOn(session.client, 'startProbe')
  const wizard = await startSetup(session)
  // It looks for trackpads and a display first.
  await until(() => startProbe.mock.calls.length)
  await during(session.client.info())
  pass(1000)

  for (const key of CHEAPINO.keys) {
    transport.setKey(key, true)
    pass(100)
    transport.setKey(key, false)
    pass(100)
  }
  expect(wizard.keyTotal.value).toBe(13)
  wizard.findKnob()
  turn(transport, CHEAPINO.a, CHEAPINO.b, 3)
  expect(wizard.findingKnob.value).toBe(false)
  // Turned on after it was found, it adds no keys.
  turn(transport, CHEAPINO.a, CHEAPINO.b, 3)
  expect(wizard.keyTotal.value).toBe(13)

  // Pressing it, as asked, says which of the keys found it is.
  expect(wizard.pressingKnob.value).toBe(true)
  transport.setKey(CHEAPINO.press, true)
  pass(100)
  transport.setKey(CHEAPINO.press, false)
  pass(100)
  expect(wizard.pressingKnob.value).toBe(false)
  expect(wizard.keyTotal.value).toBe(13)
  // Moved among the keys, it is still the knob's.
  wizard.moveKey(session, 12, 0)

  wizard.next()
  expect(wizard.view.value).toBe('rows')
  wizard.next()
  // Not one of the suggested keyboards. Thirteen keys are too few for letters, so it saves.
  expect(wizard.view.value).toBe('suggest')
  wizard.arrangeByHand()
  await until(() => !session.setup)
  const [a, b] = CHEAPINO.turns
  const knob = [{ a, b, steps_per_detent: 4 }]
  expect(session.settings.hardware.encoders).toEqual(knob)
  // The knob and its press are one in the picture: the press is the crossing of the row with only the knob.
  const [dial] = knobPositions(session)
  const press = knobKey(session.settings.layout, [dial], dial)
  transport.setKey(CHEAPINO.press, true)
  pass(100)
  expect([...session.pressed]).toEqual([press])
  transport.setKey(CHEAPINO.press, false)
  pass(100)
  expect((await during(session.client.hardware())).encoders).toEqual(knob)

  session.typed.splice(0)
  turn(transport, CHEAPINO.a, CHEAPINO.b, 2)
  turn(transport, CHEAPINO.b, CHEAPINO.a, 1)
  expect(volume(session.typed)).toEqual([VOLUME_UP, VOLUME_UP, VOLUME_DOWN])

  // Saved as a file and opened on another Cheapino, the knob comes along.
  const file = parseDefinition(JSON.stringify(exportDefinition(session)))
  const copyTransport = new VirtualTransport('Copy', { switches: CHEAPINO.switches, encoders: [] }, 2)
  const copy = await during(openSession(copyTransport))
  await during(applyDefinition(copy, file))
  expect(copy.settings.hardware.encoders).toEqual(knob)

  // Wiring the keyboard refuses leaves everything as it was.
  const before = await during(session.client.hardware())
  const refused = { ...before, encoders: [...knob, { a, b, steps_per_detent: 4 }] }
  await expect(during(session.client.setHardware(refused))).rejects.toThrow()
  expect(await during(session.client.hardware())).toEqual(before)
})

it('sets up the trackpad and display before it looks for keys', async () => {
  const transport = new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, 1)
  const session = await during(openSession(transport))
  finds(session, [PAD, DISPLAY])
  const wizard = await startSetup(session)
  await until(() => wizard.displayAsked.value)
  expect(wizard.view.value).toBe('display')
  expect(session.settings.display?.height).toBe(64)
  expect(session.settings.displayPicture).toEqual(HEIGHT_TEST_PICTURE)
  wizard.answerDisplay(32)
  await until(() => wizard.view.value === 'keys' && !session.settings.displayPicture.width)
  expect(session.settings.display?.height).toBe(32)
  expect(session.settings.displayLook.picture_after_s).toBeNull()
  await during(session.client.info())
  pass(1000)

  for (const key of CHEAPINO.keys) {
    transport.setKey(key, true)
    pass(100)
    transport.setKey(key, false)
    pass(100)
  }
  expect(wizard.keyTotal.value).toBe(13)
})

it('sets up a trackpad that the first search missed, once the keys are found', async () => {
  const transport = new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, 1)
  const session = await during(openSession(transport))
  finds(session, [])
  const startProbe = vi.spyOn(session.client, 'startProbe')
  const wizard = await startSetup(session)
  await until(() => startProbe.mock.calls.length)
  await during(session.client.info())
  pass(1000)
  for (const key of CHEAPINO.keys) {
    transport.setKey(key, true)
    pass(100)
    transport.setKey(key, false)
    pass(100)
  }
  finds(session, [PAD])
  wizard.next()
  wizard.next()
  wizard.arrangeByHand()
  await until(() => !session.setup)
  expect(await during(session.client.pointers())).toHaveLength(1)
})

it('asks about the display again after Undo, once no keys are left', async () => {
  const transport = new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, 1)
  const session = await during(openSession(transport))
  finds(session, [DISPLAY])
  const wizard = await startSetup(session)
  const height = () => session.settings.display?.height
  const listening = () => until(() => wizard.view.value === 'keys' && !session.settings.displayPicture.width)
  await until(() => wizard.displayAsked.value)
  expect(wizard.canUndo.value).toBe(false)
  wizard.answerDisplay(64)
  await listening()
  expect(height()).toBe(64)

  await during(session.client.info())
  pass(1000)
  transport.setKey(CHEAPINO.keys[0], true)
  pass(100)
  transport.setKey(CHEAPINO.keys[0], false)
  pass(100)
  expect(wizard.keyTotal.value).toBe(1)

  // The key goes first, then the answer.
  wizard.undoLast()
  expect(wizard.keyTotal.value).toBe(0)
  expect(wizard.displayAsked.value).toBeUndefined()
  wizard.undoLast()
  await until(() => wizard.displayAsked.value)
  expect(wizard.canUndo.value).toBe(false)
  expect(session.settings.displayPicture).toEqual(HEIGHT_TEST_PICTURE)

  // Neither: as it was found, not as answered before.
  wizard.answerDisplay()
  await listening()
  expect(height()).toBe(32)
})

it('asks about the display again when the question was interrupted', async () => {
  const session = await during(openSession(new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, 1)))
  finds(session, [DISPLAY])
  const wizard = await startSetup(session)
  await until(() => wizard.displayAsked.value)
  wizard.go('board')
  await until(() => !wizard.displayAsked.value && !session.settings.displayPicture.width)
  expect(session.settings.display?.height).toBe(32)
  wizard.go('keys')
  await until(() => wizard.displayAsked.value)
})

it('asks about the display again when the setup was closed during the question', async () => {
  const session = await during(openSession(new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, 1)))
  finds(session, [DISPLAY])
  const wizard = await startSetup(session)
  await until(() => wizard.displayAsked.value)
  page?.unmount()
  await until(() => !session.settings.displayPicture.width)
  const again = await startSetup(session)
  await until(() => again.displayAsked.value)
})

it('sets up the display of the second half again when that half was unplugged and is back', async () => {
  const openHalf = (uid: number) => during(openSession(new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, uid)))
  const [left, right] = [await openHalf(1), await openHalf(2)]
  finds(right, [DISPLAY])
  // Paired before, with their cable known.
  left.cable = { tx: 0, rx: 1 }
  right.cable = { tx: 0, rx: 1 }
  app.sessions.push(left, right)
  app.pairs.push([left.id, right.id])
  try {
    const wizard = await startSetup(left)
    await until(() => wizard.displayAsked.value?.id === right.id)
    wizard.answerDisplay(64)
    await until(() => wizard.view.value === 'keys' && !right.settings.displayPicture.width)
    expect(wizard.canUndo.value).toBe(true)

    app.sessions[1].closed = true
    await until(() => !wizard.isSplit.value)
    const reconnected = await openHalf(2)
    // As the app does with a keyboard that is back (app.ts).
    reconnected.id = right.id
    expect(reconnected.settings.display).toBeNull()
    finds(reconnected, [DISPLAY])
    const startProbe = vi.spyOn(reconnected.client, 'startProbe')
    app.sessions.splice(1, 1, reconnected)

    await until(() => wizard.displayAsked.value)
    // The answer from before is gone, so that Undo does not ask twice.
    expect(wizard.canUndo.value).toBe(false)
    wizard.answerDisplay(32)
    await until(() => startProbe.mock.calls.length)
    expect(reconnected.settings.display?.height).toBe(32)
    expect(startProbe.mock.calls[0][0]).not.toContain(DISPLAY.sda)
    expect(startProbe.mock.calls[0][0]).not.toContain(DISPLAY.scl)
  } finally {
    app.sessions.length = 0
    app.pairs.length = 0
  }
})

it('takes back what pressing a knob told, with undo', async () => {
  const transport = new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, 1)
  const session = await during(openSession(transport))
  const startProbe = vi.spyOn(session.client, 'startProbe')
  const wizard = await startSetup(session)
  // It looks for trackpads and a display first.
  await until(() => startProbe.mock.calls.length)
  await during(session.client.info())
  pass(1000)
  const tap = (key: number) => {
    transport.setKey(key, true)
    pass(100)
    transport.setKey(key, false)
    pass(100)
  }
  const pressOf = () => wizard.pressIndex(wizard.setupOf(session), wizard.setupOf(session).encoders[0])
  const others = CHEAPINO.keys.filter((key) => key !== CHEAPINO.press)
  others.forEach(tap)
  expect(wizard.keyTotal.value).toBe(12)
  wizard.findKnob()
  turn(transport, CHEAPINO.a, CHEAPINO.b, 3)
  expect(wizard.pressingKnob.value).toBe(true)

  // Pressed as asked, a key not found before: undo takes back the key and the knob's press, and asks again.
  tap(CHEAPINO.press)
  expect([wizard.keyTotal.value, pressOf(), wizard.pressingKnob.value]).toEqual([13, 12, false])
  wizard.undoLast()
  expect([wizard.keyTotal.value, pressOf(), wizard.pressingKnob.value]).toEqual([12, -1, true])

  // Answered with a key found before: undo takes back only that it is the knob's.
  tap(others[0])
  expect([wizard.keyTotal.value, pressOf(), wizard.pressingKnob.value]).toEqual([12, 0, false])
  wizard.undoLast()
  expect([wizard.keyTotal.value, pressOf(), wizard.pressingKnob.value]).toEqual([12, -1, true])

  // Asked again, the knob's own press is found, and the keys before it stay.
  tap(CHEAPINO.press)
  expect([wizard.keyTotal.value, pressOf(), wizard.pressingKnob.value]).toEqual([13, 12, false])
})

it('opens a file that names the two pins of a knob', () => {
  const hardware = {
    matrix: { Direct: { pins: [2], active_high: false } },
    reserved_pins: [], debounce_ms: 5, encoders: [{ a: 10, b: 11, steps_per_detent: 4 }], split: 'None',
  }
  const file = parseDefinition(JSON.stringify({ schema: 1, halves: [{ hardware }], layout: [], keymap: { layers: [] } }))
  expect(file.halves[0].hardware.encoders).toEqual([{ a: { Ground: 10 }, b: { Ground: 11 }, steps_per_detent: 4 }])
})

it('saves files of a newer schema, now that knobs name their contacts, and refuses newer ones still', () => {
  const encoders = [{ a: { Link: { driven: 5, sensed: 0 } }, b: { Ground: 11 }, steps_per_detent: 4 }]
  const hardware = { matrix: { Direct: { pins: [2], active_high: false } }, reserved_pins: [], debounce_ms: 5, encoders, split: 'None' }
  const file = (schema: number) => JSON.stringify({ schema, halves: [{ hardware }], layout: [], keymap: { layers: [] } })
  expect(DEFINITION_SCHEMA).toBe(2)
  expect(parseDefinition(file(2)).halves[0].hardware.encoders).toEqual(encoders)
  expect(() => parseDefinition(file(3))).toThrow('newer version')
})
