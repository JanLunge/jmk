// The app's session layer against virtual keyboards, without any UI.
import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { KeyCollector, KnobFinder } from '../../src/lib/collector'
import { planAddedKey, planAddedKnob, withoutKnob } from '../../src/lib/addkey'
import { addSession, app, openFarHalf, pairUp, partnerOf, reconcile, saveAll } from '../../src/lib/app'
import { chooseLink, findWires } from '../../src/lib/cable'
import { inferWiring, signatureOf } from '../../src/lib/infer'
import { DEMOS } from '../../src/lib/demos'
import type { Contact, HostEvent, Wire } from '../../src/lib/protocol'
import { lightMode, placeAtKey, hsvToRgb, rgbToHsv, ring, underKeys } from '../../src/lib/lighting'
import { keymapPoster } from '../../src/lib/poster'
import { layerHex, onWith } from '../../src/lib/layers'
import { gridLayout } from '../../src/lib/layout'
import { parseDefinition } from '../../src/lib/definition'
import { alignHalves, applyDefinition, applyKeymap, canTuneCombos, exportKeymap, knobPositions, needsRestart, openSession, rewire, save, setAction, setCombos, setHardware, setIndicators, setLayerCount, setLayerLight, setLayerWith, setLayout, setLetterRows, setLighting, starterLayout, type Session } from '../../src/lib/session'
import { CHEAPINO } from './cheapino'
import { starterAction } from './keys'
import { advanceVirtualTime, VirtualTransport } from '../../src/lib/transport'
import { loadBridge } from '../../src/lib/wasm'

beforeAll(async () => {
  await loadBridge(readFileSync(new URL('../../src/wasm/jmk.wasm', import.meta.url)))
})

let uid = 100
async function open(demoId: string): Promise<{ session: Session; transport: VirtualTransport; typed: HostEvent[] }> {
  const demo = DEMOS.find((d) => d.id === demoId)!
  const transport = new VirtualTransport(demo.name, demo.halves[0].wiring, uid++)
  const pending = openSession(transport, demo.halves[0])
  // Requests are answered when virtual time moves.
  const pump = setInterval(() => advanceVirtualTime(5), 1)
  const session = await pending
  clearInterval(pump)
  return { session, transport, typed: session.typed }
}

/** Run an async action while virtual time keeps moving. */
async function during<T>(work: Promise<T>): Promise<T> {
  const pump = setInterval(() => advanceVirtualTime(5), 1)
  try {
    return await work
  } finally {
    clearInterval(pump)
  }
}

const keys = (typed: HostEvent[]) => typed.flatMap((e) => ('Keyboard' in e ? [e.Keyboard.keys] : []))

describe('a see-through key', () => {
  it('falls to the layers that are on with its own, not to every layer below', () => {
    // Layer 2 is reached on its own: only the base is under it.
    expect(onWith([], 2)).toEqual([2, 0])
    // Layer 3 is on while 1 and 2 are; layer 4 while 3 is, and so with all of them.
    expect(onWith([0, 0, 0, 0b110, 0b1000], 3)).toEqual([3, 2, 1, 0])
    expect(onWith([0, 0, 0, 0b110, 0b1000], 4)).toEqual([4, 3, 2, 1, 0])
  })
})

describe('virtual macro pad', () => {
  it('types through layers set from the app', async () => {
    const { session, transport, typed } = await open('macropad')
    const hardware = {
      matrix: { Matrix: { rows: [16, 17], cols: [18, 19, 20], diodes: 'Col2Row' as const } },
      reserved_pins: [], debounce_ms: 5, encoders: [], split: 'None' as const,
    }
    await during(setHardware(session, hardware))
    await during(setLayout(session, starterLayout(hardware)))
    await during(setAction(session, 0, 1, { Basic: { Key: 0x05 } }))
    await during(setLayerCount(session, 2))
    await during(setAction(session, 1, 1, { Basic: { Key: 0x1e } }))
    await during(setAction(session, 0, 0, { Basic: { MomentaryLayer: 1 } }))

    transport.setKey(0, true)
    advanceVirtualTime(20)
    transport.setKey(1, true)
    advanceVirtualTime(20)
    expect(keys(typed).at(-1)).toEqual([0x1e])
    // The keyboard says which layers are on and which one each press used.
    expect(session.layerAware).toBe(true)
    expect(session.activeLayers).toBe(0b11)
    expect([...session.usedLayer]).toEqual([[0, 0], [1, 1]])

    transport.setKey(1, false)
    transport.setKey(0, false)
    advanceVirtualTime(20)
    expect(session.activeLayers).toBe(0b01)
    expect(session.usedLayer.size).toBe(0)
  })
})

describe('a key that was missed during setup', () => {
  it('extends the matrix and keeps every other key where it was', async () => {
    const { session, transport, typed } = await open('macropad')
    // Set up without the third column, as if its two keys had been skipped.
    const hardware = {
      matrix: { Matrix: { rows: [16, 17], cols: [18, 19], diodes: 'Col2Row' as const } },
      reserved_pins: [], debounce_ms: 5, encoders: [], split: 'None' as const,
    }
    await during(setHardware(session, hardware))
    await during(setLayout(session, starterLayout(hardware)))
    for (const pos of [0, 1, 2, 3]) await during(setAction(session, 0, pos, starterAction(pos)))

    let seen: Contact[] = []
    session.client.onProbe = (contacts) => (seen = contacts)
    await during(session.client.startProbe([16, 17, 18, 19, 20]))
    advanceVirtualTime(100)
    transport.setKey(2, true) // first row, third column
    advanceVirtualTime(100)
    const key = signatureOf(seen)!
    transport.setKey(2, false)
    await during(session.client.stopProbe())

    const plan = planAddedKey(session.settings.hardware, key)
    if (!plan.ok) throw new Error(plan.problem)
    expect(plan.rewired).toBe(true)
    await during(rewire(session, plan))
    expect(session.settings.hardware.matrix).toEqual({ Matrix: { rows: [16, 17], cols: [18, 19, 20], diodes: 'Col2Row' } })
    // The second row moved from positions 2, 3 to 3, 4 and kept its letters.
    expect(session.settings.layers[0].slice(0, 5)).toEqual([starterAction(0), starterAction(1), 'Transparent', starterAction(2), starterAction(3)])
    expect(session.settings.layout.filter((k) => k.w > 0).length).toBe(5)

    const tapKey = (index: number) => {
      transport.setKey(index, true)
      advanceVirtualTime(20)
      transport.setKey(index, false)
      advanceVirtualTime(20)
    }
    // The added key starts empty, like every key of a new keyboard.
    await during(setAction(session, 0, 2, starterAction(4)))
    tapKey(3) // second row, first column: still C
    tapKey(2) // the added key: E
    expect(keys(typed).filter((k) => k.length)).toEqual([[0x06], [0x08]])

    // The same key again is recognised as present.
    const again = planAddedKey(session.settings.hardware, key)
    expect(again.ok && !again.rewired && again.pos === 2).toBe(true)
  })
})

describe('a board whose keys are not all wired alike', () => {
  it('is found key by key and types one key per switch', async () => {
    // Rows 2 and 3, columns 4 and 5, two switches per crossing with diodes
    // either way; the last crossing has one switch without a diode instead.
    // A knob's push switch sits between two pins of its own, also without.
    const crossings: [number, number][] = [[2, 4], [2, 5], [3, 4]]
    const switches: Wire[] = [
      ...crossings.flatMap(([row, col]) => [{ Diode: { anode: col, cathode: row } }, { Diode: { anode: row, cathode: col } }]),
      { Plain: [3, 5] },
      { Plain: [8, 9] },
    ]
    const transport = new VirtualTransport('Mixed', { switches, encoders: [] }, uid++)
    const session = await during(openSession(transport))

    let now = 0
    const collector = new KeyCollector(() => now)
    session.client.onProbe = (contacts) => collector.update(contacts)
    await during(session.client.startProbe([2, 3, 4, 5, 8, 9]))
    const wait = (ms: number) => {
      advanceVirtualTime(ms)
      now += ms
    }
    wait(600)
    for (const index of switches.keys()) {
      transport.setKey(index, true)
      wait(100)
      transport.setKey(index, false)
      wait(100)
    }
    await during(session.client.stopProbe())
    expect(collector.keys).toHaveLength(8)

    const result = inferWiring(collector.keys)
    if (!result.ok) throw new Error(result.problem)
    const { matrix, more, doubles, positions } = result.wiring
    expect(matrix).toEqual({ Matrix: { rows: [2, 3], cols: [4, 5], diodes: 'Both' } })
    expect(more).toEqual([{ Matrix: { rows: [8], cols: [9], diodes: 'Col2Row' } }])
    expect(positions).toEqual([0, 4, 1, 5, 2, 6, 3, 8])
    expect(doubles).toEqual([7])

    const hardware = { matrix, more, doubles, reserved_pins: [], debounce_ms: 5, encoders: [], split: 'None' as const }
    await during(setHardware(session, hardware))
    await during(setLayout(session, starterLayout(hardware)))
    for (let pos = 0; pos < 9; pos++) await during(setAction(session, 0, pos, { Basic: { Key: 4 + pos } }))
    // The keyboard gives back what it was told.
    expect(await during(session.client.hardware())).toMatchObject({ more, doubles })

    const typed = session.typed
    for (const index of [6, 7, 5]) {
      typed.length = 0
      transport.setKey(index, true)
      advanceVirtualTime(20)
      transport.setKey(index, false)
      advanceVirtualTime(20)
      // One key down and up again; the switch without a diode does not also type its crossing's other key.
      expect(keys(typed)).toEqual([[4 + positions[index]], []])
    }
  })
})

describe('the cable between two halves', () => {
  /** Two fresh halves joined by a cable with these data wires. */
  async function halves(wires: [number, number][]) {
    const demo = DEMOS.find((d) => d.id === 'split')!
    const transports = demo.halves.map((half) => new VirtualTransport(half.label, half.wiring, uid++))
    VirtualTransport.connect(transports[0], transports[1], wires)
    const left = await during(openSession(transports[0], demo.halves[0]))
    const right = await during(openSession(transports[1], demo.halves[1]))
    return { left, right }
  }
  const pins = [...Array(16).keys()]
  /** Stands in for waiting: lets the virtual keyboards run that long. */
  const wait = async (ms: number) => {
    advanceVirtualTime(ms)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  it('is found wire by wire, whichever way it is crossed', async () => {
    const { left, right } = await halves([[0, 1], [1, 0]])
    const wires = await during(findWires(left, right, pins, pins, wait))
    expect(wires).toEqual([{ a: 0, b: 1 }, { a: 1, b: 0 }])
    expect(chooseLink(wires, 'Rp2040', 'Rp2040')).toEqual({ ok: true, a: { tx: 0, rx: 1 }, b: { tx: 0, rx: 1 } })

    // The halves type again afterwards.
    await during(setHardware(left, { matrix: { Direct: { pins: [20], active_high: false } }, reserved_pins: [], debounce_ms: 5, encoders: [], split: 'None' }))
    expect(left.settings.hardware.matrix).not.toBe('None')

    // A straight cable to other pins: the directions are assigned to fit the chip.
    const straight = await halves([[12, 13], [13, 12]])
    const found = await during(findWires(straight.left, straight.right, pins, pins, wait))
    expect(chooseLink(found, 'Rp2040', 'Rp2040')).toEqual({ ok: true, a: { tx: 12, rx: 13 }, b: { tx: 12, rx: 13 } })
  })

  it('says plainly what is wrong with a cable it cannot use', async () => {
    const none = await halves([])
    expect(await during(findWires(none.left, none.right, pins, pins, wait))).toEqual([])
    expect(chooseLink([], 'Rp2040', 'Rp2040')).toMatchObject({ ok: false, problem: expect.stringContaining('No wire') })
    expect(chooseLink([{ a: 0, b: 1 }], 'Rp2040', 'Rp2040')).toMatchObject({ ok: false, problem: expect.stringContaining('update the firmware') })
    expect(chooseLink([{ a: 0, b: 1 }], 'Nrf52840', 'Nrf52840')).toMatchObject({ ok: false, problem: expect.stringContaining('needs two') })
    // Firmware that can take turns on a wire needs only the one, on any pin.
    expect(chooseLink([{ a: 3, b: 7 }], 'Rp2040', 'Rp2040', undefined, true)).toEqual({ ok: true, a: { tx: 3, rx: 3 }, b: { tx: 7, rx: 7 }, shared: true })
    expect(chooseLink([{ a: 0, b: 1 }, { a: 12, b: 0 }], 'Rp2040', 'Rp2040', undefined, true)).toMatchObject({ ok: true, shared: true, a: { tx: 0, rx: 0 } })
    // Two wires that suit a serial port are still used as two.
    expect(chooseLink([{ a: 0, b: 1 }, { a: 1, b: 0 }], 'Rp2040', 'Rp2040', undefined, true)).toEqual({ ok: true, a: { tx: 0, rx: 1 }, b: { tx: 0, rx: 1 } })
    // Both wires on sending pins of this half: no serial port fits.
    expect(chooseLink([{ a: 0, b: 1 }, { a: 12, b: 0 }], 'Rp2040', 'Rp2040')).toMatchObject({ ok: false, problem: expect.stringContaining('cannot run a serial connection') })
    // Newer firmware runs two wires on any pins, and two wires win over one.
    expect(chooseLink([{ a: 0, b: 0 }, { a: 1, b: 1 }], 'Rp2040', 'Rp2040', undefined, true, true)).toEqual({ ok: true, a: { tx: 0, rx: 1 }, b: { tx: 1, rx: 0 } })
    expect(chooseLink([{ a: 0, b: 0 }, { a: 1, b: 1 }], 'Rp2040', 'Rp2040', undefined, true)).toMatchObject({ ok: true, shared: true })
    // The other chip takes any pins.
    expect(chooseLink([{ a: 2, b: 7 }, { a: 3, b: 9 }], 'Nrf52840', 'Nrf52840')).toEqual({ ok: true, a: { tx: 2, rx: 3 }, b: { tx: 9, rx: 7 } })
    // An RP2350 has a serial port on more pins than an RP2040, and takes turns on one wire as well.
    expect(chooseLink([{ a: 2, b: 3 }, { a: 3, b: 2 }], 'Rp2350', 'Rp2350')).toEqual({ ok: true, a: { tx: 2, rx: 3 }, b: { tx: 2, rx: 3 } })
    expect(chooseLink([{ a: 2, b: 3 }, { a: 3, b: 2 }], 'Rp2040', 'Rp2040')).toMatchObject({ ok: false })
    expect(chooseLink([{ a: 2, b: 5 }, { a: 3, b: 4 }], 'Rp2350', 'Rp2040')).toEqual({ ok: true, a: { tx: 2, rx: 3 }, b: { tx: 4, rx: 5 } })
    expect(chooseLink([{ a: 2, b: 4 }, { a: 3, b: 6 }], 'Rp2350', 'Rp2350')).toMatchObject({ ok: false, problem: expect.stringContaining('An RP2350 also') })
    expect(chooseLink([{ a: 0, b: 1 }], 'Rp2350', 'Rp2350')).toMatchObject({ ok: false, problem: expect.stringContaining('update the firmware') })
    // Spare wires are skipped until a pair fits.
    expect(chooseLink([{ a: 2, b: 3 }, { a: 4, b: 9 }, { a: 5, b: 8 }], 'Rp2040', 'Rp2040')).toEqual({ ok: true, a: { tx: 4, rx: 5 }, b: { tx: 8, rx: 9 } })
  })
})

describe('a keyboard that comes back', () => {
  it('takes its old place instead of opening a second time', async () => {
    const first = await open('macropad')
    const other = await open('macropad')
    addSession(first.session)
    addSession(other.session)
    expect(app.sessions.length).toBe(2)
    app.currentId = first.session.id

    // Unplugged, then plugged back in: same serial number, new connection.
    first.session.closed = true
    const demo = DEMOS.find((d) => d.id === 'macropad')!
    const transport = new VirtualTransport(demo.name, demo.halves[0].wiring, first.session.info.uid[0])
    const back = await during(openSession(transport, demo.halves[0]))
    addSession(back)

    expect(app.sessions.length).toBe(2)
    expect(app.sessions[0].closed).toBe(false)
    expect(app.sessions[0].id).toBe(first.session.id)
    expect(app.currentId).toBe(first.session.id)
    expect(app.sessions[1].id).toBe(other.session.id)
  })
})

describe('virtual knob pad', () => {
  it('lets the app find the knob pins while probing', async () => {
    const { session, transport } = await open('knobpad')
    const finder = new KnobFinder()
    let found: ReturnType<KnobFinder['update']>
    const seen: Contact[][] = []
    session.client.onProbe = (contacts) => {
      seen.push(contacts)
      found ??= finder.update(contacts)
    }
    await during(session.client.startProbe([...Array(23).keys()]))
    advanceVirtualTime(100)
    for (let i = 0; i < 4; i++) {
      transport.turnEncoder(0, true)
      advanceVirtualTime(140)
    }
    expect(seen.length).toBeGreaterThan(0)
    expect(found?.map((contact) => ('Ground' in contact ? contact.Ground : contact)).sort()).toEqual([10, 11])
  })

  it('adds no keys when a knob with pull-up resistors is turned on after it was found', async () => {
    // Four keys, the knob's two contacts, and the resistors that tie its pins to supply for good.
    const [A, B] = [4, 5]
    const resistors = [6, 7]
    const switches: Wire[] = [...[2, 3, 4, 5, 10, 11].map((pin) => ({ Ground: pin })), { Supply: 10 }, { Supply: 11 }]
    const transport = new VirtualTransport('Knob with pull-ups', { switches, encoders: [] }, uid++)
    const session = await during(openSession(transport))
    resistors.forEach((index) => transport.setKey(index, true))

    let now = 0
    const collector = new KeyCollector(() => now)
    let listen = (contacts: Contact[]) => collector.update(contacts)
    session.client.onProbe = (contacts) => listen(contacts)
    await during(session.client.startProbe([...Array(23).keys()]))
    const wait = (ms: number) => {
      advanceVirtualTime(ms)
      now += ms
    }
    /** At a hand's pace: each contact is seen on its own. */
    const turn = (clicks: number) => {
      const steps: [number, boolean][] = [[A, true], [B, true], [A, false], [B, false]]
      for (let click = 0; click < clicks; click++) {
        for (const [index, closed] of steps) {
          transport.setKey(index, closed)
          wait(100)
        }
      }
    }
    wait(600)
    expect(collector.stuck).toEqual([{ Supply: 10 }, { Supply: 11 }])
    for (let index = 0; index < 4; index++) {
      transport.setKey(index, true)
      wait(100)
      transport.setKey(index, false)
      wait(100)
    }
    expect(collector.keys).toHaveLength(4)

    const finder = new KnobFinder()
    let found: ReturnType<KnobFinder['update']>
    listen = (contacts) => (found ??= finder.update(contacts))
    turn(3)
    expect(found).toEqual([{ Ground: 10 }, { Ground: 11 }])

    collector.setKnobContacts(found!)
    listen = (contacts) => collector.update(contacts)
    turn(3)
    expect(collector.keys).toEqual([2, 3, 4, 5].map((pin) => ({ kind: 'ground', pin })))
    expect(collector.confused).toBe(false)
  })
})

describe('virtual Cheapino', () => {
  it('finds the knob in the matrix and adds no keys for it', async () => {
    const transport = new VirtualTransport('Cheapino', { switches: CHEAPINO.switches, encoders: [] }, uid++)
    const session = await during(openSession(transport))
    let now = 0
    const wait = (ms: number) => {
      advanceVirtualTime(ms)
      now += ms
    }
    const collector = new KeyCollector(() => now)
    let listen = (contacts: Contact[]) => collector.update(contacts)
    session.client.onProbe = (contacts) => listen(contacts)
    await during(session.client.startProbe(CHEAPINO.pins))
    /** At a hand's pace: each contact is seen on its own, and both together between. */
    const turn = (clicks: number) => {
      const steps: [number, boolean][] = [[CHEAPINO.a, true], [CHEAPINO.b, true], [CHEAPINO.a, false], [CHEAPINO.b, false]]
      for (let click = 0; click < clicks; click++) {
        for (const [index, closed] of steps) {
          transport.setKey(index, closed)
          wait(100)
        }
      }
    }
    wait(600)
    for (const index of CHEAPINO.keys) {
      transport.setKey(index, true)
      wait(100)
      transport.setKey(index, false)
      wait(100)
    }
    const pressed = [...collector.keys]
    expect(pressed).toHaveLength(13)

    // Both of these are checked, whether or not the first holds.
    const finder = new KnobFinder()
    let found: ReturnType<KnobFinder['update']>
    listen = (contacts) => (found ??= finder.update(contacts))
    turn(3)
    expect.soft(found, 'the knob that was found').toEqual(CHEAPINO.turns)
    if (found) collector.setKnobContacts(found)

    listen = (contacts) => collector.update(contacts)
    turn(3)
    expect.soft(collector.keys, 'the keys after turning the knob').toEqual(pressed)
  })
})

describe('lights', () => {
  it('shine on a virtual keyboard as soon as it is told the pin', async () => {
    const { session, transport } = await open('knobpad')
    const hardware = {
      matrix: { Direct: { pins: [2, 3, 4, 5], active_high: false } },
      reserved_pins: [], debounce_ms: 5, encoders: [{ a: { Ground: 10 }, b: { Ground: 11 }, steps_per_detent: 4 }], split: 'None' as const,
    }
    await during(setHardware(session, hardware))
    await during(setLayout(session, starterLayout(hardware)))
    // The knob has a place in the picture, at the first of its two positions.
    expect(knobPositions(session)).toEqual([4])
    expect(session.settings.layout[4].w).toBeGreaterThan(0)
    expect(session.settings.layout[5].w).toBe(0)

    const red = { effect: 'Solid' as const, hue: 0, sat: 255, val: 255, speed: 0 }
    const leds = ring(session.settings.layout, 3)
    leds[0] = { key: 1, ...placeAtKey(session.settings.layout, 1) }
    await during(setLighting(session, { pin: 16, order: 'Grb', limit: 255, leds, keys: red, underglow: { ...red, effect: 'Off' } }))
    await during(save(session))
    expect(needsRestart(session)).toBe(false)
    expect(session.settings.lighting.leds[0].key).toBe(1)
    advanceVirtualTime(40)
    // As sent down the chain: green first.
    expect(session.lights).toEqual([[0, 255, 0], [0, 0, 0], [0, 0, 0]])

    // A pin in use for keys is refused.
    await expect(during(session.client.setLighting({ ...session.settings.lighting, pin: 3 }))).rejects.toThrow('used twice')

    // A layer has lights of its own, which a file carries along.
    await during(setLayerCount(session, 2))
    expect(exportKeymap(session).layerLights).toBeUndefined()
    const blue = { effect: 'Solid' as const, hue: 172, sat: 255, val: 255, speed: 0 }
    await during(setLayerLight(session, 1, { Own: { keys: blue, underglow: blue } }))
    await during(setAction(session, 0, 0, { Basic: { MomentaryLayer: 1 } }))
    transport.setKey(0, true)
    advanceVirtualTime(60)
    expect(session.lights[0]).toEqual([0, 0, 255])
    transport.setKey(0, false)
    advanceVirtualTime(60)
    expect(session.lights[0]).toEqual([0, 255, 0])
    const kept = exportKeymap(session)
    expect(kept.layerLights).toEqual(['Base', { Own: { keys: blue, underglow: blue } }])
    await during(setLayerLight(session, 1, 'Tint'))
    await during(applyKeymap(session, kept))
    expect((await during(session.client.layerLights()))[1]).toEqual({ Own: { keys: blue, underglow: blue } })

    // A light key changes them on the keyboard, and the app follows, as a step to undo.
    session.setup = false
    session.settingsManager.startHistory()
    await during(setAction(session, 0, 1, { Basic: { Lighting: 'NextHue' } }))
    await during(new Promise((done) => setTimeout(done, 450)))
    const { undo } = session.settingsManager.steps
    for (const down of [true, false, true, false]) {
      transport.setKey(1, down)
      advanceVirtualTime(20)
    }
    await during(new Promise((done) => setTimeout(done, 600)))
    expect(session.settings.lighting.keys.hue).toBe(16)
    expect(session.settingsManager.steps.undo).toBe(undo + 1)
    await during(session.settingsManager.undo())
    expect((await during(session.client.lighting())).keys.hue).toBe(0)

    // Layer 3 is on while layers 1 and 2 are; the keyboard reports it as active.
    await during(setLayerCount(session, 4))
    await during(setLayerWith(session, 3, 0b110))
    expect((await during(session.client.layersWith()))[3]).toBe(0b110)
    await during(setAction(session, 0, 0, { Basic: { MomentaryLayer: 1 } }))
    await during(setAction(session, 0, 1, { Basic: { MomentaryLayer: 2 } }))
    transport.setKey(0, true)
    transport.setKey(1, true)
    advanceVirtualTime(40)
    expect(session.activeLayers).toBe(0b1111)
    transport.setKey(0, false)
    transport.setKey(1, false)
    advanceVirtualTime(40)
    expect(session.activeLayers).toBe(1)

    // A light of the chain that turns blue while layer 1 is on; it comes back with a fresh read.
    const indicators = { pin: 25, active_low: false, list: [{ led: 1, shows: { Layer: 1 }, hue: 172, sat: 255, level: 255 }] }
    await during(setLayerCount(session, 2))
    await during(setAction(session, 0, 0, { Basic: { MomentaryLayer: 1 } }))
    await during(setIndicators(session, indicators))
    expect(await during(session.client.indicators())).toEqual(indicators)
    transport.setKey(0, true)
    advanceVirtualTime(40)
    expect(session.lights[1]).toEqual([0, 0, 255])
    transport.setKey(0, false)
    advanceVirtualTime(40)
    expect(session.lights[1]).toEqual([0, 0, 0])
    transport.close()
  })

  it('converts colours the way the firmware does', () => {
    expect(hsvToRgb(0, 255, 255)).toEqual([255, 0, 0])
    expect(hsvToRgb(85, 255, 255)[1]).toBe(255)
    expect(hsvToRgb(10, 0, 77)).toEqual([77, 77, 77])
    const { hue, sat } = rgbToHsv(0, 0, 255)
    const blue = hsvToRgb(hue, sat, 255)
    expect(blue[2]).toBe(255)
    expect(blue[0] + blue[1]).toBeLessThan(20)
  })
})

/** Two halves of 20 keys each on one cable, set up as far as their wiring. */
async function splitHalves(uid: number, encoders: [number, number][] = []) {
  const demo = DEMOS.find((d) => d.id === 'split')!
  const transports = demo.halves.map((half, i) => new VirtualTransport(half.label, { ...half.wiring, encoders }, uid + i))
  VirtualTransport.connect(transports[0], transports[1])
  const [left, right] = [await during(openSession(transports[0])), await during(openSession(transports[1]))]
  const matrix = { Matrix: { rows: [2, 3, 4, 5], cols: [6, 7, 8, 9, 10], diodes: 'Col2Row' as const } }
  const base = { matrix, reserved_pins: [], debounce_ms: 5, encoders: [] }
  const link = { Uart: { tx: 0, rx: 1 } }
  await during(setHardware(left, { ...base, split: { Half: { link, offset: 0 } } }))
  await during(setHardware(right, { ...base, split: { Half: { link, offset: 20 } } }))
  return { transports, left, right, link, half: starterLayout(left.settings.hardware) }
}

describe('virtual split keyboard', () => {
  it('lets either half type for both and keeps their keymaps the same', async () => {
    const { transports, left, right, half } = await splitHalves(200)
    await during(setLayout(left, [...half, ...half]))
    await during(setAction(left, 0, 0, starterAction(0)))
    await during(setAction(left, 0, 20, starterAction(1)))

    advanceVirtualTime(1200)
    left.split = await during(left.client.splitStatus())
    right.split = await during(right.client.splitStatus())
    expect(left.split).toMatchObject({ connected: true, remote_positions: 20, leading: true, sync: 'Unknown' })
    expect(right.split).toMatchObject({ connected: true, leading: false, peer_uid: left.info.uid })

    // The second half is given what the first holds.
    expect(await during(alignHalves(left, right))).toBe(true)
    expect(right.settings.layout).toHaveLength(40)
    expect(right.settings.layers[0][20]).toEqual(starterAction(1))
    advanceVirtualTime(1200)
    expect((await during(left.client.splitStatus())).sync).toBe('Same')
    expect(await during(alignHalves(left, right))).toBe(false)

    const lastKeys = (session: typeof left) => session.typed.flatMap((e) => ('Keyboard' in e ? [e.Keyboard.keys] : [])).at(-1)
    transports[1].setKey(0, true)
    advanceVirtualTime(30)
    expect(lastKeys(left)).toEqual([0x05]) // "b": the first key of the second half
    expect([...left.pressed]).toEqual([20])
    expect([...right.pressed]).toEqual([20])
    expect(right.typed).toHaveLength(0)
    transports[1].setKey(0, false)
    advanceVirtualTime(30)

    // With only the second half plugged into the computer, it types for both.
    transports[0].setUsb(false)
    advanceVirtualTime(200)
    transports[0].setKey(0, true)
    advanceVirtualTime(30)
    expect(lastKeys(right)).toEqual([0x04])

    // A change made on one half reaches the other while both are open.
    left.client.mirror = right.client
    await during(setAction(left, 0, 1, starterAction(5)))
    expect((await during(right.client.actions(0, 2)))[1]).toEqual(starterAction(5))
    left.client.mirror = undefined

    // Saved on one half, a change travels to the other through their cable.
    transports[0].setUsb(true)
    await during(save(left))
    await during(save(right))
    advanceVirtualTime(1500)
    await during(setAction(left, 0, 2, starterAction(7)))
    await during(save(left))
    advanceVirtualTime(2000)
    expect((await during(right.client.actions(0, 3)))[2]).toEqual(starterAction(7))
    const [onLeft, onRight] = [await during(left.client.splitStatus()), await during(right.client.splitStatus())]
    expect(onLeft.sync).toBe('Same')
    expect([onRight.revision, onRight.digest]).toEqual([onLeft.revision, onLeft.digest])

    // So does what the lights show; the chain stays each half's own.
    const glow = { effect: 'Solid' as const, hue: 40, sat: 255, val: 200, speed: 0 }
    await during(setLighting(left, { ...left.settings.lighting, underglow: glow }))
    await during(save(left))
    advanceVirtualTime(2000)
    expect((await during(right.client.lighting())).underglow).toEqual(glow)

    // Without the cable, both on USB, the app brings the older half up to date.
    left.setup = right.setup = false
    transports[0].setCable(false)
    advanceVirtualTime(500)
    await during(setAction(right, 0, 3, starterAction(9)))
    await during(save(right))
    expect(await during(reconcile(left, right))).toBe(left)
    expect(left.settings.layers[0][3]).toEqual(starterAction(9))
    expect(await during(reconcile(left, right))).toBeUndefined()

    // Both changed while apart: that is the user's call.
    await during(setAction(left, 0, 4, starterAction(1)))
    await during(save(left))
    await during(setAction(right, 0, 4, starterAction(2)))
    await during(save(right))
    expect(await during(reconcile(left, right))).toBe('conflict')
    // Joined again they wait too, until one is chosen.
    transports[0].setCable(true)
    advanceVirtualTime(1500)
    expect((await during(left.client.splitStatus())).sync).toBe('Conflict')
    await during(left.client.resolveSplit(true))
    advanceVirtualTime(2000)
    expect((await during(right.client.actions(0, 5)))[4]).toEqual(starterAction(1))
    expect((await during(right.client.splitStatus())).sync).toBe('Same')
  })
})

describe('a knob added to the first half of a split', () => {
  it('moves the other half along, and back when it is taken out', { timeout: 20_000 }, async () => {
    const { transports, left, right, link, half } = await splitHalves(240, [[11, 12]])
    left.setup = right.setup = false
    for (const each of [left, right]) await during(setLayout(each, [...half, ...half.map((key) => ({ ...key, x: key.x + 1000 }))]))
    app.sessions = [left, right]
    pairUp(left, right)
    await during(setAction(left, 0, 20, starterAction(1)))
    await during(setLetterRows(left, [[0, 1, 20, 21], [], []]))
    await during(setLighting(right, { ...right.settings.lighting, pin: 16, leds: [{ key: 20, x: 0, y: 0 }, { key: 255, x: 0, y: 0 }] }))
    advanceVirtualTime(1200)
    left.split = await during(left.client.splitStatus())

    const plan = planAddedKnob(left.settings.hardware, [{ Ground: 11 }, { Ground: 12 }])
    if (!plan.ok) throw new Error(plan.problem)
    await expect(rewire(left, plan)).rejects.toThrow(/other half has to be connected/)
    await during(rewire(left, plan, right))
    expect(knobPositions(left)).toEqual([20])
    expect(right.settings.hardware.split).toEqual({ Half: { link, offset: 22 } })
    expect(left.settings.layout).toHaveLength(42)
    expect(left.settings.letterRows[0]).toEqual([0, 1, 22, 23])
    expect((await during(right.client.lighting())).leds.map((led) => led.key)).toEqual([22, 255])
    expect((await during(right.client.actions(0, 23)))[22]).toEqual(starterAction(1))

    advanceVirtualTime(1200)
    transports[1].setKey(0, true)
    advanceVirtualTime(30)
    expect([...left.pressed]).toEqual([22])
    expect(keys(left.typed).at(-1)).toEqual([0x05])
    transports[1].setKey(0, false)
    advanceVirtualTime(30)
    left.typed.splice(0)
    transports[0].turnEncoder(0, true)
    advanceVirtualTime(30)
    expect(JSON.stringify(left.typed)).toContain(String(0xe9))

    await during(rewire(left, withoutKnob(left.settings.hardware, 0), right))
    expect(right.settings.hardware.split).toEqual({ Half: { link, offset: 20 } })
    expect(left.settings.letterRows[0]).toEqual([0, 1, 20, 21])
    expect(left.settings.layers[0][20]).toEqual(starterAction(1))
    expect((await during(right.client.lighting())).leds.map((led) => led.key)).toEqual([20, 255])

    // On the second half, while the first one's editor is the open one: what
    // was just changed there stays, and saving there keeps the knob.
    await during(setAction(left, 0, 1, starterAction(9)))
    await during(rewire(right, plan, left))
    await during(saveAll(left))
    expect(knobPositions(right)).toEqual([40])
    for (const half of [left, right]) {
      expect(await during(half.client.layout())).toHaveLength(42)
      const actions = await during(half.client.actions(0, 42))
      expect([actions[1], actions[20], actions[41]]).toEqual([starterAction(9), starterAction(1), { Basic: { Consumer: 0xe9 } }])
    }
  })
})

describe('the Svalboard keyboard file', () => {
  it('sets up both halves of a virtual Svalboard so each key types once', { timeout: 20_000 }, async () => {
    const definition = parseDefinition(readFileSync(new URL('../../../keyboards/svalboard.jmk.json', import.meta.url), 'utf8'))
    // Every crossing a light-beam sensor, numbered like the positions.
    const rows = [8, 7, 6, 5, 4]
    const cols = [14, 13, 12, 11, 10, 9]
    const wiring = { switches: rows.flatMap((power) => cols.map((out) => ({ Sensor: { power, out } }))), encoders: [] }
    const transports = [0, 1].map((i) => new VirtualTransport(`Svalboard ${i}`, wiring, 210 + i))
    // The finger clusters' centre keys conduct at rest.
    const centres = [1, 2, 3, 4].map((row) => row * 6 + 2)
    for (const transport of transports) for (const key of centres) transport.setKey(key, true)
    // The cable runs straight through: GP0 to GP0, GP1 to GP1.
    VirtualTransport.connect(transports[0], transports[1], [[0, 0], [1, 1]])
    const [left, right] = [await during(openSession(transports[0])), await during(openSession(transports[1]))]
    await during(applyDefinition(left, definition, 0))
    await during(applyDefinition(right, definition, 1))
    advanceVirtualTime(1500)
    expect((await during(left.client.splitStatus())).connected).toBe(true)
    expect([...left.pressed, ...right.pressed]).toEqual([])
    left.typed.splice(0)
    advanceVirtualTime(50)
    expect(keys(left.typed)).toEqual([])

    const tap = (transport: VirtualTransport, key: number, pressed = true) => {
      transport.setKey(key, pressed)
      advanceVirtualTime(30)
      transport.setKey(key, !pressed)
      advanceVirtualTime(30)
    }
    tap(transports[1], 1 * 6 + 3) // right index north: u
    tap(transports[0], 1 * 6 + 2, false) // left index centre lets go: f
    tap(transports[0], 4 * 6 + 0) // left pinky south: z
    tap(transports[1], 0 * 6 + 3) // right thumb pad: space
    expect(keys(left.typed).filter((pressed) => pressed.length)).toEqual([[0x18], [0x09], [0x1d], [0x2c]])

    // With USB on the left half only, the right one opens over the cable,
    // also when it was on USB before and is still listed as unplugged: it
    // takes that entry's place.
    transports[1].unplug()
    left.split = await during(left.client.splitStatus())
    right.closed = true
    app.sessions.splice(0, app.sessions.length, left, right)
    const rightId = right.id
    await during(openFarHalf(left))
    expect(app.sessions).toHaveLength(2)
    const far = app.sessions.find((each) => each !== left)!
    expect(far.transport.kind).toBe('cable')
    expect(far.closed).toBe(false)
    expect(far.id).toBe(rightId)
    expect(far.info.uid).toEqual(right.info.uid)
    expect(far.settings.hardware.split).toEqual(right.settings.hardware.split)
    expect(partnerOf(left)).toBe(far)
    // Its keys show, as it watches them for the app over the cable.
    transports[1].setKey(0 * 6 + 3, true)
    await during(new Promise((done) => setTimeout(done, 50)))
    expect([...far.pressed]).toEqual([30 + 3])
    transports[1].setKey(0 * 6 + 3, false)
    // Its setup changes and is saved over the cable.
    const scan = { ...far.settings.hardware.scan!, settle_us: 120 }
    await during(setHardware(far, { ...far.settings.hardware, scan }))
    // So do its lights: the chain's pin and how many there are.
    const taken = new Set((JSON.stringify(far.settings.hardware).match(/\d+/g) ?? []).map(Number))
    const pin = [...Array(30).keys()].find((each) => !taken.has(each))!
    await during(setLighting(far, { ...far.settings.lighting, pin, leds: ring(far.settings.layout, 3) }))
    await during(save(far))
    transports[1].setUsb(true)
    const again = await during(openSession(transports[1].again()))
    expect(again.settings.hardware.scan?.settle_us).toBe(120)
    expect([again.settings.lighting.pin, again.settings.lighting.leds.length]).toEqual([pin, 3])
  })
})

describe('lights and pictures', () => {
  const layout = gridLayout({ Matrix: { rows: [1, 2], cols: [3, 4, 5], diodes: 'Col2Row' } })

  it('underglow starts as a ring around the keyboard, per key as one light per key', () => {
    const around = ring(layout, 10)
    expect(around).toHaveLength(10)
    expect(lightMode(around)).toBe('underglow')
    // Every light sits on the edge: 3 keys wide, 2 high.
    expect(around.every((led) => led.x === 0 || led.x === 255 || led.y === 0 || led.y === 170)).toBe(true)
    expect(new Set(around.map((led) => `${led.x},${led.y}`)).size).toBe(10)

    const under = underKeys(layout, 6, [5])
    expect(lightMode(under)).toBe('keys')
    expect(under.map((led) => led.key)).toEqual([0, 1, 2, 3, 4, 0])
  })

  it('layers have a colour and the whole keymap draws as one picture', () => {
    expect(layerHex([], 0)).toBeUndefined()
    expect(layerHex([], 1)).toBe('#f59e0b')
    expect(layerHex([0, 4], 1)).toBe('#ef4444')
    const source = {
      name: 'Test <pad>',
      layout,
      layers: [layout.map((_, i) => ({ Basic: i === 0 ? { MomentaryLayer: 1 } : { Key: 0x04 + i } })), layout.map(() => 'Transparent' as const)],
      layerColors: [0, 4],
      knobs: [],
      combos: [
        { keys: [1, 2], action: { Basic: { Key: 0x29 } }, timeout_ms: 50 },
        { keys: [3, 4], action: { Basic: { Key: 0x2b } }, timeout_ms: 500, sequence: true, layers: 0b10 },
      ],
    }
    for (const mode of ['grid', 'stacked'] as const) {
      const poster = keymapPoster(source, { mode, dark: false })
      expect(poster.svg).toContain('Test &lt;pad&gt;')
      expect(poster.svg).toContain('Layer 1')
      expect(poster.svg).toContain('#ef4444')
      expect(poster.svg).toContain('B + C')
      expect(poster.svg).toContain('D, then E  →  Tab  (layer 1)')
      expect(poster.width).toBeGreaterThan(100)
    }
  })

  it('a combo keeps its layers and whether it is a sequence', async () => {
    const { session } = await open('macropad')
    expect(canTuneCombos(session)).toBe(true)
    const combos = [
      { keys: [0, 1, 2, 3, 4, 5], action: { Basic: { Key: 0x29 } }, timeout_ms: 50 },
      { keys: [2, 1], action: { Basic: { Key: 0x2b } }, timeout_ms: 500, layers: 0b10, sequence: true },
    ]
    await during(setCombos(session, combos))
    // Read back exactly as set: nothing added to the plain one.
    expect(await during(session.client.combos())).toEqual(combos)
    // Taking the first away must not leave its options on the second.
    await during(setCombos(session, [combos[1]]))
    expect(await during(session.client.combos())).toEqual([combos[1]])
    await during(setCombos(session, [combos[0]]))
    expect(await during(session.client.combos())).toEqual([combos[0]])
  })
})

describe('the two-phase pad keyboard file', () => {
  it('types a letter from the first key pressed and the spot of the second', { timeout: 20_000 }, async () => {
    const definition = parseDefinition(readFileSync(new URL('../../../keyboards/two-phase-pad.jmk.json', import.meta.url), 'utf8'))
    const { session, transport, typed } = await open('twophase')
    await during(applyDefinition(session, definition))
    typed.splice(0)
    const tap = (key: number) => {
      transport.setKey(key, true)
      advanceVirtualTime(30)
      transport.setKey(key, false)
      advanceVirtualTime(30)
    }
    const report = (typed: HostEvent[]) =>
      typed.flatMap((e) => ('Keyboard' in e && e.Keyboard.keys.length ? [[e.Keyboard.mods, ...e.Keyboard.keys]] : []))
    tap(0); tap(0) // n, the green one: the same key twice
    tap(0); tap(1) // g
    tap(5); tap(5) // t
    tap(3); tap(0) // !, shifted
    tap(2); tap(6) // a first press, then SPC types a space and ends it
    tap(7) // DEL deletes
    expect(report(typed)).toEqual([[0, 0x11], [0, 0x0a], [0, 0x17], [2, 0x1e], [0, 0x2c], [0, 0x2a]])
  })
})
