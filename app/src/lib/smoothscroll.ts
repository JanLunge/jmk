// Smooth trackball scrolling on a Mac. macOS makes every wheel step a jump of
// several lines, so a keyboard whose trackball scrolls is asked to send that
// scrolling here instead (`KeyboardClient.hostScroll`), and the desktop shell
// posts it to macOS by the pixel (electron/scroll.cjs). The keyboard goes back
// to the wheel by itself once the app stops asking: when it quits, the setting
// is turned off, or the keyboard is unplugged.

import { reactive, ref, watch } from 'vue'
import { HOST_SCROLL_PROTOCOL } from './client'
import { desktop, type ScrollAccess, type ScrollPhase } from './desktop'
import { HOST_SCROLL_MS } from './protocol'
import type { Session } from './session'
import { isTrackball } from './pointers'

/** How often the app asks again; well within HOST_SCROLL_MS, so one late answer does not matter. */
export const RENEW_MS = 500
/** A pause this long ends a scroll gesture, as lifting the fingers off a trackpad would. */
export const GESTURE_END_MS = 80
export const SPEED = { min: 0.1, max: 3, step: 0.1, usual: 0.6 }

/**
 * How much further a fast roll scrolls than a slow one. Pixel scrolling
 * reaches macOS past its own acceleration, which only the wheel gets: without
 * this a long page takes many rolls. Slow rolls stay one to one, for fine
 * placement; from `ACCEL_FROM` counts per millisecond on, the distance
 * grows with the speed, up to `ACCEL_MAX` times.
 */
export const ACCEL_FROM = 1
export const ACCEL_MAX = 10
export function acceleration(countsPerMs: number): number {
  const over = Math.max(0, countsPerMs - ACCEL_FROM)
  return Math.min(ACCEL_MAX, 1 + 0.5 * over ** 1.5)
}
/** Gaps longer than this count as a fresh start, not as a slow roll. */
const SPEED_WINDOW_MS = 40

export interface SmoothScrollSettings {
  on: boolean
  /** Pixels per sensor count. */
  speed: number
  /** The other way round from what macOS's natural scrolling setting says. */
  reverse: boolean
}

const KEY = 'pog.smoothScroll'

function stored(): SmoothScrollSettings {
  const usual = { on: false, speed: SPEED.usual, reverse: false }
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    const speed = Number(saved.speed)
    return {
      on: saved.on === true,
      speed: Number.isFinite(speed) ? Math.min(SPEED.max, Math.max(SPEED.min, speed)) : usual.speed,
      reverse: saved.reverse === true,
    }
  } catch {
    return usual
  }
}

/** The user's choice, for this Mac: kept by the app, not by the keyboard. */
export const smoothScroll = reactive<SmoothScrollSettings>(stored())
watch(smoothScroll, (settings) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings))
  } catch {
    // Without storage the choice lasts until the app quits.
  }
})

/** What the desktop shell last said about scrolling; undefined until asked, or outside the Mac app. */
export const scrollAccess = ref<ScrollAccess>()

/** The app can scroll for this keyboard's trackball: Mac app, new enough firmware. */
export const canSmoothScroll = (session: Session) => !!desktop?.scroll && session.info.protocol >= HOST_SCROLL_PROTOCOL

/** A sensor is set up on one of these boards (the halves of one keyboard). */
export const hasTrackball = (boards: Session[]) => boards.some((board) => board.settings.pointers.some((status) => isTrackball(status.pointer)))

/**
 * Which way and how far to scroll for sensor counts (right and down
 * positive), in macOS's own signs: positive `dy` scrolls up, positive `dx`
 * left. Without natural scrolling, rolling the ball up scrolls up, as the
 * wheel would; with it, the content follows the ball like it follows two
 * fingers on a trackpad.
 */
export function pixelsFor(x: number, y: number, settings: { speed: number; reverse: boolean }, natural: boolean): { dx: number; dy: number } {
  const sign = (natural ? -1 : 1) * (settings.reverse ? -1 : 1) * settings.speed
  return { dx: -x * sign, dy: -y * sign }
}

/**
 * Turns sensor counts into whole-pixel scroll steps, keeping the fractions
 * for the next one, and frames them as a trackpad gesture: began, changed,
 * and ended after a pause.
 */
export class PixelScroller {
  private rest = { dx: 0, dy: 0 }
  private gesture = false
  private ending: ReturnType<typeof setTimeout> | undefined
  /** When counts last came, for the speed of the roll. */
  private last: number | undefined

  constructor(
    private readonly post: (dx: number, dy: number, phase: ScrollPhase) => void,
    private readonly now: () => number = () => performance.now(),
  ) {}

  counts(x: number, y: number, settings: { speed: number; reverse: boolean }, natural: boolean) {
    const now = this.now()
    const gap = this.last === undefined ? SPEED_WINDOW_MS : Math.min(SPEED_WINDOW_MS, Math.max(1, now - this.last))
    this.last = now
    const gain = acceleration(Math.hypot(x, y) / gap)
    const { dx, dy } = pixelsFor(x * gain, y * gain, settings, natural)
    this.rest.dx += dx
    this.rest.dy += dy
    const whole = { dx: Math.trunc(this.rest.dx), dy: Math.trunc(this.rest.dy) }
    if (!whole.dx && !whole.dy) return
    this.rest.dx -= whole.dx
    this.rest.dy -= whole.dy
    this.post(whole.dx, whole.dy, this.gesture ? 'changed' : 'began')
    this.gesture = true
    clearTimeout(this.ending)
    this.ending = setTimeout(() => this.end(), GESTURE_END_MS)
  }

  /** End the gesture now, if one is going on. */
  end() {
    clearTimeout(this.ending)
    this.ending = undefined
    this.rest = { dx: 0, dy: 0 }
    if (!this.gesture) return
    this.gesture = false
    this.post(0, 0, 'ended')
  }
}

/** The boards the app asks to scroll for: on USB to this computer, new enough, part of a keyboard with a trackball. */
export function scrollingBoards(sessions: Session[], halvesOf: (session: Session) => Session[]): Session[] {
  return sessions.filter(
    (session) => !session.closed && session.transport.kind === 'usb' && canSmoothScroll(session) && hasTrackball(halvesOf(session)),
  )
}

/** Ask the desktop shell again whether it may scroll, e.g. after the user went to System Settings. */
export async function checkAccess(): Promise<ScrollAccess | undefined> {
  if (!desktop?.scroll) return undefined
  scrollAccess.value = await desktop.scroll.access()
  return scrollAccess.value
}

/**
 * Keep the keyboards that should scroll through the app doing so, and let
 * the others go back to the wheel. Call once; runs for the app's lifetime.
 * `boards` lists the sessions that should scroll right now.
 */
export function runSmoothScrolling(boards: () => Session[]): void {
  const scroll = desktop?.scroll
  if (!scroll) return
  const scroller = new PixelScroller((dx, dy, phase) => scroll.post(dx, dy, phase))
  /** Boards that were asked, so they are told when to stop. */
  const asked = new Set<Session>()
  const hooked = new WeakSet<Session>()
  let checked = 0

  const tick = async () => {
    // The permission or natural scrolling may change in System Settings meanwhile.
    if (smoothScroll.on && Date.now() - checked > 5 * RENEW_MS) {
      checked = Date.now()
      await checkAccess().catch(() => undefined)
    }
    const allowed = smoothScroll.on && !!scrollAccess.value?.available && !!scrollAccess.value?.trusted
    const wanted = new Set(allowed ? boards() : [])
    for (const session of wanted) {
      if (!hooked.has(session)) {
        hooked.add(session)
        session.client.onScroll = (x, y) => {
          if (!smoothScroll.on) return
          scroller.counts(x, y, smoothScroll, scrollAccess.value?.natural ?? true)
        }
      }
      asked.add(session)
      // A keyboard busy with a long change answers late; it falls back to
      // the wheel for a moment at worst.
      session.client.hostScroll(true).catch(() => undefined)
    }
    for (const session of [...asked]) {
      if (wanted.has(session)) continue
      asked.delete(session)
      if (!session.closed) session.client.hostScroll(false).catch(() => undefined)
    }
    if (!wanted.size) scroller.end()
  }
  watch(() => smoothScroll.on, () => void tick())
  setInterval(() => void tick(), RENEW_MS)
  // Let go at once when the window closes, not only after HOST_SCROLL_MS.
  window.addEventListener('beforeunload', () => {
    for (const session of asked) session.client.hostScroll(false).catch(() => undefined)
  })
  void tick()
}

/** For the settings text: how long the keyboard keeps waiting for the app. */
export const fallbackSeconds = HOST_SCROLL_MS / 1000
