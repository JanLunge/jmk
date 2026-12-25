import type { Contact, Wire } from '../../src/lib/protocol'

/**
 * A small Cheapino v2, with that board's pins: a duplex matrix, and a knob
 * whose contacts are crossings of the same columns with a row of its own.
 */
export const CHEAPINO = (() => {
  const [rows, cols, knobRow] = [[3, 1], [6, 5, 4], 0]
  // Two keys per crossing, their diodes pointing opposite ways.
  const keys: Wire[] = rows.flatMap((row) =>
    cols.flatMap((col) => [{ Diode: { anode: row, cathode: col } }, { Diode: { anode: col, cathode: row } }]),
  )
  const knob: Wire[] = cols.map((col) => ({ Diode: { anode: knobRow, cathode: col } }))
  const press = keys.length
  return {
    switches: [...keys, ...knob],
    pins: [...rows, ...cols, knobRow],
    /** The switches pressed as keys, pressing the knob included. */
    keys: [...keys.keys(), press],
    /** The one of those that pressing the knob closes. */
    press,
    /** The switches that turning the knob closes. */
    a: press + 1,
    b: press + 2,
    /** What those two connect. */
    turns: [{ Link: { driven: 5, sensed: knobRow } }, { Link: { driven: 4, sensed: knobRow } }] satisfies Contact[],
  }
})()
