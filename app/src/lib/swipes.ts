// How a trackpad sits, told from two swipes: one down, one to the right.

import type { Pointer } from './protocol'

/** Which way a pointer's axes go, once it is known how it sits. */
export type Directions = Pick<Pointer, 'swap_xy' | 'invert_x' | 'invert_y'>
/** The axes as the chip counts them. */
export const AS_THE_CHIP: Directions = { swap_xy: false, invert_x: false, invert_y: false }

/** How far a finger moved, in the chip's own axes. */
export interface Swipe {
  x: number
  y: number
}

/** The shortest swipe that counts: about 8 mm on an Azoteq trackpad. */
const SHORTEST = 100

const isAlongX = (swipe: Swipe) => Math.abs(swipe.x) > Math.abs(swipe.y)

/** Whether a swipe is long enough, and clearly along one axis. */
export function isClear(swipe: Swipe): boolean {
  const [shorter, longer] = [Math.abs(swipe.x), Math.abs(swipe.y)].sort((a, b) => a - b)
  return longer >= SHORTEST && longer >= 2 * shorter
}

/**
 * The settings with which `down` moves the pointer down and `right` moves it
 * to the right. Undefined when both went along the same axis: one of them
 * was not what was asked for.
 */
export function directionsFrom(down: Swipe, right: Swipe): Directions | undefined {
  if (isAlongX(down) === isAlongX(right)) return undefined
  // The firmware swaps the axes first, then turns them round.
  if (isAlongX(down)) return { swap_xy: true, invert_x: right.y < 0, invert_y: down.x < 0 }
  return { swap_xy: false, invert_x: right.x < 0, invert_y: down.y < 0 }
}
