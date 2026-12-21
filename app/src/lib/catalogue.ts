// The catalogue of keyboards the app knows by name. An entry says as much
// about a keyboard as is known, in parts that stand on their own:
//
// - its shape, with the keymap usual for it (a suggestion of lib/suggest.ts);
// - its wiring, where that is known: for a keyboard with a socket for a
//   controller by the place in the socket, so that any controller that fits
//   can be the one in it, and for a keyboard with the chip on its own board
//   by that chip's pins;
// - its lights, where those are known (lib/lighting.ts).
//
// The setup offers the entries that have as many keys as were pressed, and
// what is picked there is remembered for the keyboard (lib/model.ts), so that
// later screens can offer what belongs to it.

import type { Mcu } from './protocol'

/** How the controller sits on a keyboard. */
export type Controller =
  /** A socket: any controller of this outline fits, whatever chip is on it. */
  | { socket: 'pro-micro' | 'xiao' | 'pico' }
  /** The chip is on the keyboard's own board. */
  | { chip: Mcu }

export interface Keyboard {
  id: string
  name: string
  /** The suggestion whose shape and usual keymap are this keyboard's. */
  shape: string
  /** How its controller sits, where that is known. */
  controller?: Controller
  /** Its key wiring is known, so its keys need not be pressed. Not used by the setup yet. */
  wiring?: boolean
  /** Its lights are known: their pins and which key each sits under. */
  lights?: boolean
}

const socketed = (names: string[], shape: string, socket: 'pro-micro' | 'xiao' | 'pico' = 'pro-micro'): Keyboard[] =>
  names.map((name) => ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name, shape, controller: { socket } }))
const own = (names: string[], shape: string): Keyboard[] => names.map((name) => ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name, shape }))

export const KEYBOARDS: Keyboard[] = [
  ...own(['GH60', 'Poker', 'Anne Pro'], '60-ansi'),
  ...own(['Happy Hacking Keyboard'], '60-hhkb'),
  ...own(['GK64'], '60-arrows'),
  ...own(['Keychron K6', 'Tada68'], '65-ansi'),
  ...own(['Keychron K2'], '75-ansi'),
  ...own(['Planck'], 'grid-4x12'),
  ...own(['Planck with a wide space bar', 'BM40'], 'grid-4x12-wide'),
  ...own(['Preonic'], 'grid-5x12'),
  ...socketed(['Ferris Sweep', 'Cradio'], 'ergo-3x5-2'),
  ...socketed(['Corne with five columns', 'Chocofi'], 'ergo-3x5-3'),
  ...socketed(['Corne'], 'ergo-3x6-3'),
  ...socketed(['Piantor'], 'ergo-3x6-3', 'pico'),
  ...socketed(['Kyria'], 'kyria'),
  ...socketed(['Iris'], 'ergo-4x6-4'),
  ...socketed(['Lily58', 'Sofle'], 'ergo-4x6-5'),
  ...socketed(["Let's Split", 'Levinson'], 'ortho-4x6'),
  { id: 'glove80', name: 'Glove80', shape: 'moergo/glove80', controller: { chip: 'Nrf52840' }, wiring: true, lights: true },
  ...socketed(['Nyquist'], 'ortho-5x6'),
  ...socketed(['Bad Wings'], 'unibody-3x5-3', 'xiao'),
]

/** The keyboards built in a shape, by the shape's suggestion. */
export const keyboardsOf = (shape: string): Keyboard[] => KEYBOARDS.filter((each) => each.shape === shape)
export const keyboardById = (id: string | undefined): Keyboard | undefined => KEYBOARDS.find((each) => each.id === id)

/** What an entry holds, said in a few words each, for its card. */
export function partsOf(keyboard: Keyboard | undefined): string[] {
  const parts = ['layout', 'keymap']
  if (keyboard?.wiring) parts.push('wiring')
  if (keyboard?.lights) parts.push('lights')
  return parts
}

/** How its controller sits, in words. */
export function controllerOf(keyboard: Keyboard | undefined): string {
  const controller = keyboard?.controller
  if (!controller) return ''
  if ('chip' in controller) return controller.chip === 'Nrf52840' ? 'nRF52840 on its own board' : `${controller.chip} on its own board`
  return controller.socket === 'pro-micro' ? 'any Pro Micro-shaped controller' : controller.socket === 'xiao' ? 'any XIAO-shaped controller' : 'any Pico-shaped controller'
}
