// The first-time setup itself, run without its pages, against a virtual keyboard.
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { createRenderer, h, type App } from 'vue'
import { DEFINITION_SCHEMA, parseDefinition } from '../../src/lib/definition'
import type { HostEvent } from '../../src/lib/protocol'
import { knobKey } from '../../src/lib/layout'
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
  const wizard = await startSetup(session)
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

it('takes back what pressing a knob told, with undo', async () => {
  const transport = new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, 1)
  const session = await during(openSession(transport))
  const wizard = await startSetup(session)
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
