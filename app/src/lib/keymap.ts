// What the Keymap tab works out about keys: the knobs' places in the keymap,
// the key typing moves on to, and what a typed or placed letter makes of a key.
// Pure, so it can be tested.

import { hasKey, nextInRow } from './layout'
import type { Action, Basic, KeyGeometry } from './protocol'

/** A knob's two directions, by their positions in the keymap. */
export interface Knob {
  index: number
  ccw: number
  cw: number
}

/** Knob directions live after this half's switches in the keymap: `count` knobs, ending at `positions`. */
export function knobsAt(positions: number, count: number): Knob[] {
  const first = positions - 2 * count
  return [...Array(count).keys()].map((index) => ({ index, ccw: first + 2 * index, cw: first + 2 * index + 1 }))
}

/**
 * The key after `pos`: the next one to the right, else the first of the row
 * below, as text is read. `pos` itself after the last key.
 */
export function nextKey(layout: KeyGeometry[], knobs: Knob[], pos: number): number {
  // A knob is turned both ways: the second direction comes right after the first, and has no shape of its own.
  const knob = knobs.find((k) => k.ccw === pos || k.cw === pos)
  if (knob?.ccw === pos) return knob.cw
  const from = knob ? knob.ccw : pos
  if (hasKey(layout[from])) return nextInRow(layout, from) ?? pos
  // Without a place in the picture, keymap order is all there is.
  for (let next = pos + 1; next < layout.length; next++) {
    if (hasKey(layout[next]) || knobs.some((k) => k.ccw === next || k.cw === next)) return next
  }
  return pos
}

/** What a key becomes when `basic` is typed onto it. The tap half of a hold-tap is the key; its hold half stays. */
export const typedOn = (before: Action, basic: Basic): Action =>
  typeof before === 'object' && 'HoldTap' in before ? { HoldTap: { ...before.HoldTap, tap: basic } } : { Basic: basic }

/** A typed key with the modifiers held for it: Ctrl, Shift and Alt. */
export function typedKey(held: { ctrlKey: boolean; shiftKey: boolean; altKey: boolean }, usage: number): Basic {
  const mods = (held.ctrlKey ? 0x01 : 0) | (held.shiftKey ? 0x02 : 0) | (held.altKey ? 0x04 : 0)
  return mods ? { ModKey: { mods, key: usage } } : { Key: usage }
}

/** What a key becomes when a letter is placed on it. What a key does when held stays; only the letter it types changes. */
export const letterOn = (before: Action, action: Action): Action =>
  typeof before === 'object' && 'HoldTap' in before && typeof action === 'object' && 'Basic' in action ? { HoldTap: { ...before.HoldTap, tap: action.Basic } } : action

/**
 * A keyboard big enough for the alphabet that types no letter yet: point at
 * the quick way to place them. A macro pad has no use for it.
 */
export function wantsLetters(layout: KeyGeometry[], knobs: number[], layers: Action[][]): boolean {
  const switches = layout.filter((key, pos) => hasKey(key) && !knobs.includes(pos)).length
  if (switches < 26) return false
  const usages = [...JSON.stringify(layers).matchAll(/"Key":(\d+)/g)].map((match) => Number(match[1]))
  return !usages.some((usage) => usage >= 0x04 && usage <= 0x1d)
}
