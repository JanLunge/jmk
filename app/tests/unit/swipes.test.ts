import { expect, it } from 'vitest'
import { directionsFrom, isClear, type Swipe } from '../../src/lib/swipes'

/** Where a swipe moves the pointer, as the firmware works it out: swapped first, then turned round. */
function pointerMoves(swipe: Swipe, set: { swap_xy: boolean; invert_x: boolean; invert_y: boolean }): Swipe {
  const [x, y] = set.swap_xy ? [swipe.y, swipe.x] : [swipe.x, swipe.y]
  return { x: set.invert_x ? -x : x, y: set.invert_y ? -y : y }
}

it('finds the directions of a trackpad however it sits', () => {
  const far = 300
  const alongX: Swipe[] = [{ x: far, y: 20 }, { x: -far, y: 20 }]
  const alongY: Swipe[] = [{ x: 20, y: far }, { x: 20, y: -far }]
  const ways = [...alongX.flatMap((down) => alongY.map((right) => [down, right])), ...alongY.flatMap((down) => alongX.map((right) => [down, right]))]
  expect(ways).toHaveLength(8)
  for (const [down, right] of ways) {
    const directions = directionsFrom(down, right)!
    expect(pointerMoves(down, directions).y).toBe(far)
    expect(pointerMoves(right, directions).x).toBe(far)
  }
})

it('takes no directions from two swipes along the same axis', () => {
  expect(directionsFrom({ x: 0, y: 300 }, { x: 0, y: 300 })).toBeUndefined()
  expect(directionsFrom({ x: 300, y: 0 }, { x: -300, y: 0 })).toBeUndefined()
})

it('does not take a short or slanted swipe', () => {
  expect(isClear({ x: 0, y: -300 })).toBe(true)
  expect(isClear({ x: 0, y: 40 })).toBe(false)
  expect(isClear({ x: 200, y: 250 })).toBe(false)
})
