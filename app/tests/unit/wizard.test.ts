// The first-time setup itself, run without its pages, against a virtual keyboard.
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { createRenderer, h, type App } from 'vue'
import { app } from '../../src/lib/app'
import { DEFINITION_SCHEMA, parseDefinition } from '../../src/lib/definition'
import type { FoundSensor, HostEvent, Wire } from '../../src/lib/protocol'
import { KNOWN } from '../../src/lib/known'
import { knobKey } from '../../src/lib/layout'
import { applyDefinition, exportDefinition, knobPositions, openSession, setHardware, type Session } from '../../src/lib/session'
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
/** The virtual keyboard has no I2C to search; it answers as if it had found these. */
function finds(session: Session, found: FoundSensor[]) {
  session.client.findSensors = async () => found
}

/** Press every key of the Cheapino once. */
function pressKeys(transport: VirtualTransport) {
  for (const key of CHEAPINO.keys) {
    transport.setKey(key, true)
    pass(100)
    transport.setKey(key, false)
    pass(100)
  }
}

/** Drag a finger over the trackpad, in the chip's own axes, and lift it. */
async function swipe(session: Session, transport: VirtualTransport, x: number, y: number) {
  // The keyboard's time runs faster here than the clock by which the app renews this.
  await during(session.client.hostScroll(true))
  for (let step = 0; step < 10; step++) {
    transport.moveBall(x / 10, y / 10)
    await during(new Promise((resolve) => setTimeout(resolve, 5)))
  }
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
  // It looks for trackpads first.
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
  expect(wizard.view.value).toBe('arrangeRows')
  wizard.next()
  // Not one of the suggested keyboards. Thirteen keys are too few for letters, so it saves.
  expect(wizard.view.value).toBe('suggestKeyboard')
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

it('sets up the trackpad before it looks for keys, and keeps off its pins', async () => {
  const transport = new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, 1)
  const session = await during(openSession(transport))
  finds(session, [PAD])
  const startProbe = vi.spyOn(session.client, 'startProbe')
  const wizard = await startSetup(session)
  await until(() => startProbe.mock.calls.length)
  expect(session.settings.pointers).toHaveLength(1)
  expect(startProbe.mock.calls[0][0]).not.toContain(PAD.sda)
  expect(startProbe.mock.calls[0][0]).not.toContain(PAD.scl)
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

it('finds the trackpad of a keyboard that still listens for keys, as the app was closed during the setup', async () => {
  const session = await during(openSession(new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, 1)))
  await during(session.client.startProbe([2]))
  const stopProbe = vi.spyOn(session.client, 'stopProbe')
  // The firmware refuses to search while it listens.
  session.client.findSensors = async () => {
    if (!stopProbe.mock.calls.length) throw new Error('Unsupported')
    return [PAD]
  }
  const startProbe = vi.spyOn(session.client, 'startProbe')
  await startSetup(session)
  await until(() => startProbe.mock.calls.length)
  expect(session.settings.pointers).toHaveLength(1)
})

it('learns which way the trackpad sits from two swipes, once the keyboard is finished', async () => {
  const transport = new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, 1)
  const session = await during(openSession(transport))
  finds(session, [PAD])
  const startProbe = vi.spyOn(session.client, 'startProbe')
  const wizard = await startSetup(session)
  await until(() => startProbe.mock.calls.length)
  await during(session.client.info())
  pass(1000)
  pressKeys(transport)
  const found = session.settings.pointers[0]
  const asked = () => until(() => wizard.trackpadShown.value)
  wizard.next()
  wizard.next()
  expect(wizard.view.value).toBe('suggestKeyboard')
  wizard.next()
  await asked()
  expect(wizard.view.value).toBe('setUpTrackpad')
  const typedBefore = session.typed.length

  // Too short: it asks for the same again.
  await swipe(session, transport, 0, -30)
  await until(() => wizard.swipeUnclear.value)
  expect(wizard.trackpadPart.value).toBe('down')
  // Both down: one was not what was asked for, so it starts over.
  await swipe(session, transport, 0, -300)
  await until(() => wizard.trackpadPart.value === 'right')
  await swipe(session, transport, 0, -300)
  await until(() => wizard.trackpadPart.value === 'down' && wizard.swipeUnclear.value)
  // It sits turned by a quarter: down is the chip's X, and right its Y, the other way round.
  await swipe(session, transport, 300, 20)
  await until(() => wizard.trackpadPart.value === 'right')
  await swipe(session, transport, 20, -300)
  await until(() => wizard.trackpadPart.value === 'settings')
  const turned = { ...found, swap_xy: true, invert_x: true, invert_y: false }
  expect((await during(session.client.pointers()))[0].pointer).toEqual(turned)
  // The computer's pointer stayed still. From now on it follows the finger.
  const moves = () => session.typed.slice(typedBefore).filter((event) => 'Mouse' in event)
  expect(moves()).toEqual([])
  transport.moveBall(20, 0)
  await until(() => moves().length)

  // Swiped again, but skipped: it stays as it is.
  wizard.swipeAgain()
  await until(() => wizard.trackpadPart.value === 'down')
  await until(() => session.settings.pointers[0].scroll)
  wizard.next()
  await until(() => wizard.trackpadPart.value === 'settings')
  wizard.next()
  // The keyboard is saved as it was finished before the swipes, and the dots do not step back for it.
  await until(() => wizard.view.value === 'suggestKeyboard')
  expect(wizard.guideSteps.value[wizard.guideAt.value]).toBe('Trackpad')
  await until(() => !session.setup)
  expect((await during(session.client.layout())).length).toBeGreaterThan(0)
  expect((await during(session.client.pointers()))[0].pointer).toEqual(turned)
}, 20_000)

it('leaves the trackpad as it was when the swipes are left for the keyboard, and asks again', async () => {
  const transport = new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, 1)
  const session = await during(openSession(transport))
  finds(session, [PAD])
  const startProbe = vi.spyOn(session.client, 'startProbe')
  const wizard = await startSetup(session)
  await until(() => startProbe.mock.calls.length)
  await during(session.client.info())
  pass(1000)
  pressKeys(transport)
  const found = session.settings.pointers[0]
  wizard.next()
  wizard.next()
  wizard.next()
  await until(() => wizard.trackpadShown.value)
  expect(session.settings.pointers[0]).not.toEqual(found)
  wizard.back()
  expect(wizard.view.value).toBe('suggestKeyboard')
  await until(() => !wizard.trackpadShown.value)
  expect((await during(session.client.pointers()))[0].pointer).toEqual(found)
  wizard.next()
  await until(() => wizard.trackpadShown.value)

  // Left right after Skip, before the settings are shown.
  wizard.next()
  wizard.back()
  expect(wizard.view.value).toBe('suggestKeyboard')
  await until(() => !wizard.trackpadShown.value)
  expect((await during(session.client.pointers()))[0].pointer).toEqual(found)
})

it('hears the swipes on a split that was set up before, from the half that types', async () => {
  const transports = [1, 2].map((uid) => new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, uid))
  VirtualTransport.connect(transports[0], transports[1], [[12, 13], [13, 12]])
  const [left, right] = [await during(openSession(transports[0])), await during(openSession(transports[1]))]
  for (const [offset, half] of [left, right].entries()) {
    await during(setHardware(half, {
      matrix: { Matrix: { rows: [2], cols: [7], diodes: 'Col2Row' } },
      reserved_pins: [], debounce_ms: 5, encoders: [],
      split: { Half: { link: { Uart: { tx: 12, rx: 13 } }, offset } },
    }))
    half.setup = true
  }
  finds(left, [])
  finds(right, [PAD])
  app.sessions.push(left, right)
  app.pairs.push([left.id, right.id])
  try {
    const startProbe = vi.spyOn(right.client, 'startProbe')
    const wizard = await startSetup(left)
    await until(() => startProbe.mock.calls.length)
    await during(right.client.info())
    pass(1000)
    transports.forEach(pressKeys)
    wizard.next()
    wizard.next()
    wizard.next()
    await until(() => wizard.trackpadShown.value)
    expect(wizard.trackpadShown.value?.half.id).toBe(right.id)
    pass(1500)
    // The trackpad is on the right half, and the left one types.
    expect(await during(left.client.splitStatus())).toMatchObject({ connected: true, leading: true })

    await swipe(left, transports[1], 300, 0)
    await until(() => wizard.trackpadPart.value === 'right')
    await swipe(left, transports[1], 0, 300)
    await until(() => wizard.trackpadPart.value === 'settings')
    expect((await during(right.client.pointers()))[0].pointer).toMatchObject({ swap_xy: true, invert_x: false, invert_y: false })
  } finally {
    app.sessions.length = 0
    app.pairs.length = 0
  }
}, 20_000)

it('asks for the other half again when it was unplugged before the keyboard is saved', async () => {
  const transports = [1, 2].map((uid) => new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, uid))
  VirtualTransport.connect(transports[0], transports[1], [[12, 13], [13, 12]])
  const [left, right] = [await during(openSession(transports[0])), await during(openSession(transports[1]))]
  for (const [offset, half] of [left, right].entries()) {
    await during(setHardware(half, {
      matrix: { Matrix: { rows: [2], cols: [7], diodes: 'Col2Row' } },
      reserved_pins: [], debounce_ms: 5, encoders: [],
      split: { Half: { link: { Uart: { tx: 12, rx: 13 } }, offset } },
    }))
    half.setup = true
  }
  finds(left, [PAD])
  finds(right, [])
  app.sessions.push(left, right)
  app.pairs.push([left.id, right.id])
  try {
    const startProbe = vi.spyOn(right.client, 'startProbe')
    const wizard = await startSetup(left)
    await until(() => startProbe.mock.calls.length)
    await during(right.client.info())
    pass(1000)
    transports.forEach(pressKeys)
    wizard.next()
    wizard.next()
    wizard.next()
    await until(() => wizard.trackpadShown.value)
    wizard.next()
    await until(() => wizard.trackpadPart.value === 'settings')
    // As app.ts has it: another session in its place, which is closed.
    app.sessions.splice(1, 1, { ...right, closed: true } as Session)
    expect(wizard.lonelyHalf.value).toBe(true)
    wizard.next()
    await until(() => wizard.view.value !== 'setUpTrackpad')
    expect(wizard.view.value).toBe('findKeys')
    expect(wizard.applying.value).toBe(false)
    expect(left.setup).toBe(true)
  } finally {
    app.sessions.length = 0
    app.pairs.length = 0
  }
}, 20_000)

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

it('sets up the trackpad of the second half again when that half was unplugged and is back', async () => {
  const openHalf = (uid: number) => during(openSession(new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, uid)))
  const [left, right] = [await openHalf(1), await openHalf(2)]
  finds(right, [PAD])
  // Paired before, with their cable known.
  left.cable = { tx: 0, rx: 1 }
  right.cable = { tx: 0, rx: 1 }
  app.sessions.push(left, right)
  app.pairs.push([left.id, right.id])
  try {
    const firstProbe = vi.spyOn(right.client, 'startProbe')
    const wizard = await startSetup(left)
    await until(() => firstProbe.mock.calls.length)
    expect(right.settings.pointers).toHaveLength(1)

    app.sessions[1].closed = true
    await until(() => !wizard.isSplit.value)
    const reconnected = await openHalf(2)
    // As the app does with a keyboard that is back (app.ts).
    reconnected.id = right.id
    expect(reconnected.settings.pointers).toHaveLength(0)
    finds(reconnected, [PAD])
    const startProbe = vi.spyOn(reconnected.client, 'startProbe')
    app.sessions.splice(1, 1, reconnected)

    await until(() => startProbe.mock.calls.length)
    expect(reconnected.settings.pointers).toHaveLength(1)
    expect(startProbe.mock.calls[0][0]).not.toContain(PAD.sda)
    expect(startProbe.mock.calls[0][0]).not.toContain(PAD.scl)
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
  // It looks for trackpads first.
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

/** Forty keys in a matrix: enough for letters. */
const FORTY = [2, 3, 4, 5].flatMap((row) =>
  [10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map((col) => ({ Diode: { anode: col, cathode: row } })),
)

/** Open the wizard for a keyboard with these switches, and press them all. */
async function pressedAll(switches: Wire[], trackpads: FoundSensor[], controller = '') {
  const transport = new VirtualTransport('Walk', { switches, encoders: [] }, 1)
  const session = await during(openSession(transport))
  session.settings.meta.controller = controller
  finds(session, trackpads)
  const startProbe = vi.spyOn(session.client, 'startProbe')
  const wizard = await startSetup(session)
  await until(() => startProbe.mock.calls.length)
  await during(session.client.info())
  pass(1000)
  for (const key of switches.keys()) {
    transport.setKey(key, true)
    pass(100)
    transport.setKey(key, false)
    pass(100)
  }
  expect(wizard.keyTotal.value).toBe(switches.length)
  return wizard
}

type Setup = Awaited<ReturnType<typeof startSetup>>
/** Go back until the keys, and tell which steps were on the way. */
function wayBack(wizard: Setup) {
  const steps: string[] = [wizard.view.value]
  while (wizard.view.value !== 'findKeys' && steps.length < 10) {
    wizard.back()
    steps.push(wizard.view.value)
  }
  return steps
}
const dotName = (wizard: Setup) => wizard.guideSteps.value[wizard.guideAt.value]

it('goes through the steps in order, and back the same way', async () => {
  const wizard = await pressedAll(FORTY, [PAD])
  const steps = [wizard.view.value]
  const dots = [dotName(wizard)]
  for (let step = 0; step < 3; step++) {
    wizard.next()
    steps.push(wizard.view.value)
    dots.push(dotName(wizard))
  }
  expect(steps).toEqual(['findKeys', 'arrangeRows', 'suggestKeyboard', 'setUpTrackpad'])
  expect(dots).toEqual(['Find the keys', 'Rows', 'Your keyboard', 'Trackpad'])
  expect(wayBack(wizard)).toEqual(['setUpTrackpad', 'suggestKeyboard', 'arrangeRows', 'findKeys'])
})

it('goes through the letters when the suggested keyboard is declined, and suggests it again after going back', async () => {
  const wizard = await pressedAll(FORTY, [PAD])
  wizard.next()
  wizard.next()
  wizard.arrangeByHand()
  expect(wizard.view.value).toBe('placeLetters')
  expect(dotName(wizard)).toBe('Letters')
  wizard.next()
  expect(wizard.view.value).toBe('setUpTrackpad')
  expect(wayBack(wizard)).toEqual(['setUpTrackpad', 'placeLetters', 'arrangeRows', 'findKeys'])
  wizard.next()
  wizard.next()
  expect(wizard.view.value).toBe('suggestKeyboard')
})

it('goes back to the suggested keyboard that was declined when there are too few keys for letters', async () => {
  const wizard = await pressedAll(FORTY.slice(0, 20), [PAD])
  wizard.next()
  wizard.next()
  expect(wizard.view.value).toBe('suggestKeyboard')
  wizard.arrangeByHand()
  expect(wizard.view.value).toBe('setUpTrackpad')
  expect(wayBack(wizard)).toEqual(['setUpTrackpad', 'suggestKeyboard', 'arrangeRows', 'findKeys'])
})

it('cannot go on from the trackpad until it is ready', async () => {
  const wizard = await pressedAll(FORTY, [PAD])
  wizard.next()
  wizard.next()
  wizard.next()
  expect(wizard.view.value).toBe('setUpTrackpad')
  expect(wizard.trackpadShown.value).toBeUndefined()
  expect(wizard.canContinue.value).toBe(false)
  await until(() => wizard.trackpadShown.value)
  expect(wizard.canContinue.value).toBe(true)
})

it('leads from the side pages back to the keys', async () => {
  const wizard = await pressedAll(FORTY.slice(0, 20), [])
  for (const side of ['chooseBoard', 'connectOtherHalf', 'explainProblem'] as const) {
    wizard.go(side)
    wizard.back()
    expect(wizard.view.value).toBe('findKeys')
    wizard.go(side)
    wizard.next()
    expect(wizard.view.value).toBe('findKeys')
  }
})

it('skips the rows of a keyboard known by its wiring, unless it is arranged by hand', async () => {
  const tofu = KNOWN.find((keyboard) => keyboard.id === 'dztech/tofu60:60_ansi')!
  const pin = (name: string) => Number(name.replace('GP', ''))
  const switches = tofu.halves[0].rows.flat().map(([a, b]) => ({ Diode: { anode: pin(b), cathode: pin(a) } }))
  // Its chip sits on the keyboard, which leaves it more pins than a Pico has.
  const wizard = await pressedAll(switches, [], 'generic')
  const guess = wizard.knownGuesses.value.find((each) => each.match.keyboard.id === tofu.id)!
  wizard.confirmKnown(guess.match)
  expect(wizard.view.value).toBe('suggestKeyboard')
  expect(wayBack(wizard)).toEqual(['suggestKeyboard', 'findKeys'])
  wizard.next()
  expect(wizard.view.value).toBe('suggestKeyboard')
  wizard.arrangeByHand()
  expect(wayBack(wizard)).toEqual(['placeLetters', 'arrangeRows', 'findKeys'])
})

it('saves the letters, not the suggested keyboard that was declined before the trackpad', async () => {
  const wizard = await pressedAll(FORTY, [PAD])
  wizard.next()
  wizard.next()
  const suggested = wizard.drafted.value!.suggested!.layers[0]
  wizard.arrangeByHand()
  wizard.next()
  await until(() => wizard.trackpadShown.value)
  wizard.next()
  await until(() => wizard.trackpadPart.value === 'settings')
  wizard.next()
  await until(() => wizard.view.value === 'placeLetters')
  expect(dotName(wizard)).toBe('Trackpad')
  await until(() => !wizard.session.value.setup)
  expect(wizard.session.value.settings.layers[0]).not.toEqual(suggested)
})
