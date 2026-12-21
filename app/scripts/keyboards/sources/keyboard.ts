// What a source is asked for: a keyboard listed to be read, by which source
// and folder, with where its chip is; and the Source every source is, which
// answers with the keyboard's wiring (wiring.ts), and with the controllers
// that fit a socket.
import type { Wiring } from './wiring.ts'

/** Where the script reads keyboards from: QMK's tree, Vial's fork of it, or ZMK's. */
export type SourceName = 'qmk' | 'vial' | 'zmk'

/**
 * Where a keyboard's chip is: on a controller in a socket, its pins named
 * by their places in the socket, or "onboard", on the keyboard's own board,
 * its pins named as the chip names them.
 */
export type Socket = 'promicro' | 'elite_c' | 'zero' | 'pico' | 'xiao' | 'onboard'

/** A keyboard to read: a folder of keyboards/ in QMK or Vial, or of app/boards in ZMK. */
export interface Keyboard {
  source: SourceName
  folder: string
  socket: Socket
}

/**
 * A controller of a Pro Micro's or Elite-C's shape with an RP2040, as QMK's
 * converters have it: the chip pin at each place of the socket. Converters
 * whose pins are the same are one entry, with all their names. QMK has no
 * converters to the other chips JMK runs on.
 */
export interface Controller {
  socket: 'promicro' | 'elite_c'
  names: string[]
  pins: Record<string, number>
}

/** Somewhere keyboards are read from, and the controllers that fit their sockets. */
export interface Source {
  /** The keyboard's wiring, its pins named as keyboards.json names them. */
  read(keyboard: Keyboard): Wiring
  /** The controllers that fit a socket, as this source has them: none, if it has no converters. */
  controllers(): Controller[]
}
