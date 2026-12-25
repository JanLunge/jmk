// Controller boards the configurator can draw. A board says which chip pins
// are reachable and where, so the user can point at real solder pads.

import { pinsOf } from './collector'
import type { Battery, Contact, Encoder, Mcu, Pin } from './protocol'

export interface Pad {
  /** Printed name on the board. */
  label: string
  /** Chip pin number, or undefined for power, ground and reset pads. */
  pin?: Pin
  kind: 'gpio' | 'power' | 'ground' | 'other'
}

export interface Board {
  id: string
  name: string
  /** Other boards with the same pad layout. */
  alsoKnownAs?: string
  /**
   * The socket on a keyboard it fits, as keyboards.json names it: a known
   * keyboard made for that socket is found whichever board is in it.
   */
  socket?: 'promicro' | 'elite_c' | 'zero' | 'pico' | 'xiao'
  mcu: Mcu
  /** Pads down the left and right edge, USB connector at the top. */
  left: Pad[]
  right: Pad[]
  /** Pads along the bottom edge, left to right, level with the last pads down the sides. */
  bottom?: Pad[]
  /** Chip pins wired to things on the board itself; never offered for keys. */
  internal: { pin: Pin; use: string }[]
  /** Width of the board in pad pitches, for drawing. */
  width: number
  /** The pad layout was written from memory and not checked against a board. */
  unverified?: boolean
  /** How the board's battery is measured, for boards that carry a charger. */
  battery?: Battery
}

const gp = (n: number): Pad => ({ label: `GP${n}`, pin: n, kind: 'gpio' })
const gnd: Pad = { label: 'GND', kind: 'ground' }
const pwr = (label: string): Pad => ({ label, kind: 'power' })
const other = (label: string): Pad => ({ label, kind: 'other' })
/** nRF52840 pads are named by port: P0.n is pin n, P1.n is pin 32 + n. */
const p = (port: 0 | 1, n: number): Pad => ({
  label: `P${port}.${String(n).padStart(2, '0')}`,
  pin: port * 32 + n,
  kind: 'gpio',
})

/** The pads of the Raspberry Pi Pico. The Pico 2 has the same ones in the same places. */
const picoPads = {
  width: 8,
  left: [
    gp(0), gp(1), gnd, gp(2), gp(3), gp(4), gp(5), gnd, gp(6), gp(7),
    gp(8), gp(9), gnd, gp(10), gp(11), gp(12), gp(13), gnd, gp(14), gp(15),
  ],
  right: [
    pwr('VBUS'), pwr('VSYS'), gnd, other('3V3 EN'), pwr('3V3'), other('VREF'), gp(28), gnd, gp(27), gp(26),
    other('RUN'), gp(22), gnd, gp(21), gp(20), gp(19), gp(18), gnd, gp(17), gp(16),
  ],
  internal: [
    { pin: 23, use: 'power supply mode' },
    { pin: 24, use: 'USB power sense' },
    { pin: 25, use: 'on-board LED' },
    { pin: 29, use: 'supply voltage sense' },
  ],
}

export const BOARDS: Board[] = [
  {
    id: 'pico',
    name: 'RP2040 controller, long',
    alsoKnownAs: '40 pads in two rows, like the Raspberry Pi Pico',
    socket: 'pico',
    mcu: 'Rp2040',
    ...picoPads,
  },
  {
    id: 'pico2',
    name: 'RP2350 controller, long',
    alsoKnownAs: '40 pads in two rows, like the Raspberry Pi Pico 2',
    socket: 'pico',
    mcu: 'Rp2350',
    unverified: true,
    ...picoPads,
  },
  {
    id: 'promicro-rp2040',
    name: 'RP2040 controller, short',
    alsoKnownAs: '0xCB Helios, Elite-Pi, Sea-Picro',
    // Pads along the bottom too, as on an Elite-C.
    socket: 'elite_c',
    mcu: 'Rp2040',
    width: 7,
    unverified: true,
    left: [gp(0), gp(1), gnd, gnd, gp(2), gp(3), gp(4), gp(5), gp(6), gp(7), gp(8), gp(9)],
    right: [pwr('RAW'), gnd, other('RST'), pwr('3V3'), gp(29), gp(28), gp(27), gp(26), gp(22), gp(20), gp(23), gp(21)],
    bottom: [gp(12), gp(13), gp(14), gp(15), gp(16)],
    // The Helios and the Sea-Picro tell on pin 19 whether USB power is there: with a cable in, it reads as
    // connected to supply, and is no key.
    internal: [
      { pin: 17, use: 'on-board LED' },
      { pin: 19, use: 'USB power sense' },
      { pin: 25, use: 'on-board RGB light' },
    ],
  },
  {
    id: 'rp2040-zero',
    name: 'RP2040 controller, tiny',
    alsoKnownAs: '23 pads, like the Waveshare RP2040-Zero and its copies',
    socket: 'zero',
    mcu: 'Rp2040',
    width: 7,
    unverified: true,
    left: [pwr('5V'), gnd, pwr('3V3'), gp(29), gp(28), gp(27), gp(26), gp(15), gp(14)],
    right: [gp(0), gp(1), gp(2), gp(3), gp(4), gp(5), gp(6), gp(7), gp(8)],
    bottom: [gp(13), gp(12), gp(11), gp(10), gp(9)],
    internal: [{ pin: 16, use: 'on-board RGB LED' }],
  },
  // The XIAO boards: which pad is which chip pin from Zephyr's boards
  // (seeed_xiao_connector.dtsi) and Seeed's wiki, which agree. D0 to D6 down
  // the left edge, D10 to D7 under 5V, GND and 3V3 on the right.
  {
    id: 'xiao-rp2040',
    name: 'XIAO RP2040',
    alsoKnownAs: '14 pads, like the Seeed Studio XIAO RP2040',
    socket: 'xiao',
    mcu: 'Rp2040',
    width: 7,
    left: [gp(26), gp(27), gp(28), gp(29), gp(6), gp(7), gp(0)],
    right: [pwr('5V'), gnd, pwr('3V3'), gp(3), gp(4), gp(2), gp(1)],
    internal: [
      { pin: 16, use: 'on-board RGB LED, green' },
      { pin: 17, use: 'on-board RGB LED, red' },
      { pin: 25, use: 'on-board RGB LED, blue' },
    ],
  },
  {
    id: 'nice-nano',
    name: 'nice!nano v2',
    alsoKnownAs: 'most Pro Micro style nRF52840 boards',
    socket: 'promicro',
    mcu: 'Nrf52840',
    width: 7,
    unverified: true,
    left: [p(0, 6), p(0, 8), gnd, gnd, p(0, 17), p(0, 20), p(0, 22), p(0, 24), p(1, 0), p(0, 11), p(1, 4), p(1, 6)],
    right: [pwr('BAT+'), gnd, other('RST'), pwr('3V3'), p(0, 31), p(0, 29), p(0, 2), p(1, 15), p(1, 13), p(1, 11), p(0, 10), p(0, 9)],
    internal: [
      { pin: 13, use: 'power to external devices' },
      { pin: 15, use: 'on-board LED' },
      { pin: 4, use: 'battery voltage sense' },
    ],
    battery: 'Vddh',
  },
  {
    id: 'xiao-nrf52840',
    name: 'XIAO nRF52840',
    alsoKnownAs: '14 pads, like the Seeed Studio XIAO nRF52840',
    socket: 'xiao',
    mcu: 'Nrf52840',
    width: 7,
    left: [p(0, 2), p(0, 3), p(0, 28), p(0, 29), p(0, 4), p(0, 5), p(1, 11)],
    right: [pwr('5V'), gnd, pwr('3V3'), p(1, 15), p(1, 14), p(1, 13), p(1, 12)],
    internal: [
      { pin: 26, use: 'on-board RGB LED, red' },
      { pin: 30, use: 'on-board RGB LED, green' },
      { pin: 6, use: 'on-board RGB LED, blue' },
      { pin: 17, use: 'charge LED' },
      { pin: 14, use: 'battery voltage sense' },
      { pin: 13, use: 'battery charge current' },
    ],
  },
]

/** A board we know nothing about: every usable chip pin in two columns. */
export function genericBoard(mcu: Mcu, usablePins: number): Board {
  const pins: Pin[] = []
  for (let pin = 0; pin < 53; pin++) if (Math.floor(usablePins / 2 ** pin) % 2 === 1) pins.push(pin)
  const pads = pins.map((pin) => (mcu === 'Nrf52840' ? p(pin < 32 ? 0 : 1, pin % 32) : gp(pin)))
  const half = Math.ceil(pads.length / 2)
  return {
    id: 'generic',
    name: 'Other board',
    mcu,
    width: 8,
    left: pads.slice(0, half),
    right: pads.slice(half),
    internal: [],
  }
}

/**
 * Every RP2040 board reports the same thing, so which shape this one has
 * cannot be read from it. It shows in use: each shape brings out pins the
 * others do not. Returns the board's id once only one shape has every pin in
 * use, and nothing while more than one could still be it.
 */
export function shapeFromPins(used: Pin[]): string | undefined {
  const fits = (board: Board) => {
    const internal = new Set(board.internal.map((i) => i.pin))
    const pins = new Set(boardPads(board).flatMap((pad) => (pad.pin !== undefined && !internal.has(pad.pin) ? [pad.pin] : [])))
    return used.every((pin) => pins.has(pin))
  }
  const candidates = boardsFor('Rp2040').filter(fits)
  return candidates.length === 1 ? candidates[0].id : undefined
}

/**
 * Pins to look at while the shape of an RP2040 board is not known: all that
 * either shape brings out. A pin that is wired to something on the board in
 * both shapes is left alone.
 */
export function pinsOfAnyShape(mcu: Mcu, usablePins: number): Pin[] {
  const shapes = boardsFor(mcu)
  const pins = new Set(shapes.flatMap((board) => wirablePins(board, usablePins)))
  return [...pins].sort((a, b) => a - b)
}

/** The chip as its maker writes it. A virtual keyboard stands in for an RP2040. */
export function chipLabel(mcu: Mcu): string {
  return mcu === 'Nrf52840' ? 'nRF52840' : mcu === 'Rp2350' ? 'RP2350' : 'RP2040'
}

/** The chip a board counts as: virtual keyboards behave like an RP2040. */
export const chipFamily = (mcu: Mcu): Exclude<Mcu, 'Simulated'> => (mcu === 'Simulated' ? 'Rp2040' : mcu)

export function boardsFor(mcu: Mcu): Board[] {
  return BOARDS.filter((board) => board.mcu === chipFamily(mcu))
}

export function findBoard(id: string, mcu: Mcu, usablePins: number): Board {
  // A controller saved for another chip (left from an earlier setup) does not
  // describe this one: its pins would not be this chip's.
  return boardsFor(mcu).find((board) => board.id === id) ?? genericBoard(mcu, usablePins)
}

export function boardPads(board: Board): Pad[] {
  return [...board.left, ...board.right, ...(board.bottom ?? [])]
}

/** Pins that can carry keyboard wiring on this board. */
export function wirablePins(board: Board, usablePins: number): Pin[] {
  const internal = new Set(board.internal.map((i) => i.pin))
  return boardPads(board)
    .filter((pad) => pad.pin !== undefined && !internal.has(pad.pin))
    .map((pad) => pad.pin!)
    .filter((pin) => Math.floor(usablePins / 2 ** pin) % 2 === 1)
}

export function pinLabel(board: Board | undefined, pin: Pin): string {
  const pad = board && boardPads(board).find((candidate) => candidate.pin === pin)
  return pad?.label ?? (board?.mcu === 'Nrf52840' ? `P${pin < 32 ? 0 : 1}.${String(pin % 32).padStart(2, '0')}` : `GP${pin}`)
}

/** Where a knob is connected, one contact after the other: "GP10 + GP11", or "GP5–GP0 + GP4–GP0" in a matrix. */
export function encoderLabel(board: Board | undefined, encoder: Encoder): string {
  const label = (contact: Contact) => pinsOf(contact).map((pin) => pinLabel(board, pin)).join('–')
  return `${label(encoder.a)} + ${label(encoder.b)}`
}
