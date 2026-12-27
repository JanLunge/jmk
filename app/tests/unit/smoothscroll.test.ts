// Smooth trackball scrolling on a Mac: the keyboard's side through the
// client, the conversion to pixels, and the loop that keeps it going.
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { HOST_SCROLL_PROTOCOL } from '../../src/lib/client'
import { DEMOS } from '../../src/lib/demos'
import { HOST_SCROLL_MS, type Pointer } from '../../src/lib/protocol'
import { openSession, type Session } from '../../src/lib/session'
import { GESTURE_END_MS, hasTrackball, PixelScroller, pixelsFor, acceleration, ACCEL_FROM, ACCEL_MAX } from '../../src/lib/smoothscroll'
import { advanceVirtualTime, VirtualTransport } from '../../src/lib/transport'
import { loadBridge } from '../../src/lib/wasm'
import { newPointer, trackballWiring } from '../../src/lib/pointers'

beforeAll(async () => {
  await loadBridge(readFileSync(new URL('../../src/wasm/jmk.wasm', import.meta.url)))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** A ball that turns the wheel, one step per 10 counts, on pins the macro pad leaves free. */
const scrollingBall: Pointer = { ...newPointer(trackballWiring({ sck: 2, mosi: 3, miso: 4, cs: 5 })), scroll: true, scroll_counts: 10 }

let uid = 200
async function open(): Promise<{ session: Session; transport: VirtualTransport }> {
  const demo = DEMOS.find((d) => d.id === 'macropad')!
  const transport = new VirtualTransport(demo.name, demo.halves[0].wiring, uid++)
  const session = await during(openSession(transport, demo.halves[0]))
  await during(session.client.request({ SetPointers: [scrollingBall] }))
  return { session, transport }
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

/** Let virtual time pass and the messages it produced arrive. */
async function pass(ms: number) {
  advanceVirtualTime(ms)
  await new Promise((resolve) => setTimeout(resolve, 5))
}

describe('the keyboard scrolling through the app', () => {
  it('sends the ball as scroll events while asked, and the wheel again when not asked any more', async () => {
    const { session, transport } = await open()
    expect(session.info.protocol).toBeGreaterThanOrEqual(HOST_SCROLL_PROTOCOL)
    const scrolled: [number, number][] = []
    session.client.onScroll = (x, y) => scrolled.push([x, y])
    const wheel = () => session.typed.filter((event) => 'Mouse' in event && event.Mouse.wheel !== 0)

    await during(session.client.hostScroll(true))
    transport.moveBall(4, 25)
    await pass(10)
    expect(scrolled.reduce((sum, [x, y]) => [sum[0] + x, sum[1] + y], [0, 0])).toEqual([4, 25])
    expect(wheel()).toEqual([])

    // Not renewed: the wheel turns again.
    await pass(HOST_SCROLL_MS + 10)
    scrolled.length = 0
    transport.moveBall(0, 20)
    await pass(10)
    expect(scrolled).toEqual([])
    expect(wheel().map((event) => 'Mouse' in event && event.Mouse.wheel)).toEqual([-2])
  })

  it('reads whether a board has a trackball', async () => {
    const { session } = await open()
    // Read when the session opened, before the test set the ball up.
    expect(session.settings.pointers).toEqual([])
    expect((await during(session.client.pointers()))[0].pointer.scroll).toBe(true)
    expect(hasTrackball([session])).toBe(false)
    session.settings.pointers = [{ pointer: newPointer(trackballWiring({ sck: 2, mosi: 3, miso: 4, cs: 5 })), found: true }]
    expect(hasTrackball([session])).toBe(true)
  })
})

describe('pixels for sensor counts', () => {
  const settings = { speed: 0.5, reverse: false }

  it('scrolls up for a ball rolled up, as the wheel does, without natural scrolling', () => {
    // macOS: positive dy scrolls up, positive dx left.
    expect(pixelsFor(0, -10, settings, false)).toEqual({ dx: -0, dy: 5 })
    expect(pixelsFor(10, 0, settings, false)).toEqual({ dx: -5, dy: -0 })
  })

  it('turns round with natural scrolling, and again when reversed', () => {
    expect(pixelsFor(0, -10, settings, true).dy).toBe(-5)
    expect(pixelsFor(0, -10, { ...settings, reverse: true }, true).dy).toBe(5)
    expect(pixelsFor(0, -10, { ...settings, reverse: true }, false).dy).toBe(-5)
  })
})

describe('a scroll gesture', () => {
  it('keeps the fractions of a pixel and frames the steps as a trackpad gesture', () => {
    vi.useFakeTimers()
    const posted: [number, number, string][] = []
    // Slow rolls, 40 ms apart: no acceleration.
    let clock = 0
    const scroller = new PixelScroller((dx, dy, phase) => posted.push([dx, dy, phase]), () => (clock += 40))
    const settings = { speed: 0.4, reverse: false }
    scroller.counts(0, -1, settings, false) // 0.4 px: nothing yet
    scroller.counts(0, -2, settings, false) // 1.2 px: one pixel, 0.2 kept
    scroller.counts(0, -2, settings, false) // 1.0 px
    expect(posted).toEqual([
      [0, 1, 'began'],
      [0, 1, 'changed'],
    ])
    vi.advanceTimersByTime(GESTURE_END_MS)
    expect(posted.at(-1)).toEqual([0, 0, 'ended'])
    scroller.counts(0, 10, settings, false)
    expect(posted.at(-1)).toEqual([0, -4, 'began'])
  })
})

describe('acceleration', () => {
  it('leaves slow rolls as they are and lets fast ones scroll much further', () => {
    expect(acceleration(0.5)).toBe(1)
    expect(acceleration(ACCEL_FROM)).toBe(1)
    expect(acceleration(5)).toBeGreaterThan(3)
    expect(acceleration(100)).toBe(ACCEL_MAX)
    // The same distance rolled in a quick flick goes further than slowly.
    const total = (gap: number) => {
      let clock = 0
      let sum = 0
      const scroller = new PixelScroller((_dx, dy) => (sum += dy), () => (clock += gap))
      for (let i = 0; i < 25; i++) scroller.counts(0, -4, { speed: 0.6, reverse: false }, false)
      return sum
    }
    // 100 counts at 0.6 px: 60, less a pixel still in the fractions.
    expect(total(40)).toBeGreaterThanOrEqual(59)
    expect(total(1)).toBeGreaterThan(3 * total(40))
  })
})

describe('the loop that keeps the keyboard scrolling through the app', () => {
  it('asks the keyboard, posts its scrolling, and lets go when turned off', async () => {
    const posted: [number, number, string][] = []
    const scroll = {
      access: vi.fn(async () => ({ available: true, trusted: true, natural: false })),
      ask: vi.fn(async () => true),
      openSettings: vi.fn(async () => {}),
      post: (dx: number, dy: number, phase: string) => posted.push([dx, dy, phase]),
    }
    vi.stubGlobal('window', { jmkDesktop: { platform: 'darwin', scroll }, addEventListener: () => {} })
    vi.resetModules()
    // Loaded afresh, so they see the desktop shell stubbed above.
    const smooth = await import('../../src/lib/smoothscroll')
    const sessionModule = await import('../../src/lib/session')
    const transportModule = await import('../../src/lib/transport')
    const { loadBridge: load } = await import('../../src/lib/wasm')
    await load(readFileSync(new URL('../../src/wasm/jmk.wasm', import.meta.url)))
    const demo = DEMOS.find((d) => d.id === 'macropad')!
    const transport = new transportModule.VirtualTransport(demo.name, demo.halves[0].wiring, uid++)
    const pump = setInterval(() => transportModule.advanceVirtualTime(5), 1)
    try {
      const session = await sessionModule.openSession(transport, demo.halves[0])
      await session.client.request({ SetPointers: [scrollingBall] })
      expect(smooth.canSmoothScroll(session)).toBe(true)

      smooth.smoothScroll.on = true
      smooth.smoothScroll.speed = 1
      smooth.runSmoothScrolling(() => [session])
      await vi.waitFor(() => expect(smooth.scrollAccess.value?.trusted).toBe(true))
      // Taken over once the keyboard was asked.
      await new Promise((resolve) => setTimeout(resolve, 50))
      transport.moveBall(0, -30)
      await vi.waitFor(() => expect(posted.reduce((sum, [, dy]) => sum + dy, 0)).toBe(30))
      expect(posted[0][2]).toBe('began')
      expect(session.typed.filter((event) => 'Mouse' in event && event.Mouse.wheel !== 0)).toEqual([])

      // Turned off: the keyboard is told at once and turns the wheel again.
      smooth.smoothScroll.on = false
      await new Promise((resolve) => setTimeout(resolve, 50))
      transport.moveBall(0, -20)
      await vi.waitFor(() => expect(session.typed.some((event) => 'Mouse' in event && event.Mouse.wheel === 2)).toBe(true))
    } finally {
      clearInterval(pump)
    }
  })
})
