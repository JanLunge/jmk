// A keyboard the app knows nothing about: one that is not open here, such as
// one that reaches the computer by Bluetooth only. It is drawn as a usual
// tenkeyless keyboard, and a key lights up where the computer says it sits.

import { legend, type Legend } from './keycodes'
import type { Action, KeyGeometry } from './protocol'
import { suggestions } from './suggest'

/** The browser's name for the place of a key (`KeyboardEvent.code`), by the key's USB usage. */
const CODES = new Map<number, string>([
  ...[...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((letter, index): [number, string] => [0x04 + index, 'Key' + letter]),
  ...[...'123456789'].map((digit, index): [number, string] => [0x1e + index, 'Digit' + digit]),
  [0x27, 'Digit0'], [0x28, 'Enter'], [0x29, 'Escape'], [0x2a, 'Backspace'], [0x2b, 'Tab'], [0x2c, 'Space'],
  [0x2d, 'Minus'], [0x2e, 'Equal'], [0x2f, 'BracketLeft'], [0x30, 'BracketRight'], [0x31, 'Backslash'],
  [0x33, 'Semicolon'], [0x34, 'Quote'], [0x35, 'Backquote'], [0x36, 'Comma'], [0x37, 'Period'], [0x38, 'Slash'], [0x39, 'CapsLock'],
  ...Array.from({ length: 12 }, (_, index): [number, string] => [0x3a + index, 'F' + (index + 1)]),
  [0x46, 'PrintScreen'], [0x47, 'ScrollLock'], [0x48, 'Pause'], [0x49, 'Insert'], [0x4a, 'Home'], [0x4b, 'PageUp'],
  [0x4c, 'Delete'], [0x4d, 'End'], [0x4e, 'PageDown'], [0x4f, 'ArrowRight'], [0x50, 'ArrowLeft'], [0x51, 'ArrowDown'], [0x52, 'ArrowUp'],
  [0x64, 'IntlBackslash'], [0x65, 'ContextMenu'],
  [0xe0, 'ControlLeft'], [0xe1, 'ShiftLeft'], [0xe2, 'AltLeft'], [0xe3, 'MetaLeft'],
  [0xe4, 'ControlRight'], [0xe5, 'ShiftRight'], [0xe6, 'AltRight'], [0xe7, 'MetaRight'],
])

export interface AnyKeyboard {
  layout: KeyGeometry[]
  legend: (pos: number) => Legend | undefined
  /** Where the key with this `KeyboardEvent.code` is drawn. */
  at: (code: string) => number | undefined
  /** Where the key that types this usage is drawn. */
  types: (usage: number) => number | undefined
}

const usageOf = (action: Action): number | undefined =>
  typeof action === 'object' && 'Basic' in action && typeof action.Basic === 'object' && 'Key' in action.Basic ? action.Basic.Key : undefined

/** The usual keyboard without a number pad. `mac`: Command next to the space bar. */
export function anyKeyboard(mac: boolean): AnyKeyboard {
  const board = suggestions([87]).find((each) => each.id === 'tkl-ansi')!.halves[0]
  const layer = board.layers({ alphas: 'qwerty', mac, homeRowMods: false })[0]
  const byUsage = new Map<number, number>()
  const byCode = new Map<string, number>()
  layer.forEach((action, pos) => {
    const usage = usageOf(action)
    if (usage === undefined || byUsage.has(usage)) return
    byUsage.set(usage, pos)
    const code = CODES.get(usage)
    if (code) byCode.set(code, pos)
  })
  return {
    layout: board.layout,
    legend: (pos) => (layer[pos] ? legend(layer[pos]) : undefined),
    at: (code) => byCode.get(code),
    types: (usage) => byUsage.get(usage),
  }
}
