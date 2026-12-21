// What a source answers with: a keyboard's wiring, its pins named as
// keyboards.json names them. scripts/keyboards/import.ts turns wiring into
// keyboards.json's entries.

export type Diodes = 'Col2Row' | 'Row2Col' | 'Both'

/** A keyboard's pins: rows and columns, or a pin for each key; null where there is none. */
export type Pins =
  | { rows: (string | null)[]; cols: (string | null)[]; direct?: undefined }
  | { direct: (string | null)[][]; rows?: undefined; cols?: undefined }

/** A keyboard as a source describes it. */
export interface Wiring {
  /** As the source names the keyboard, else as its folder is named. */
  name: string
  halves: {
    pins: Pins
    /** Which way the matrix diodes conduct: none for keys with a pin of their own. */
    diodes?: Diodes
    /** The two pins of each rotary knob. */
    knobs: [string, string][]
  }[]
  /** Each layout: per half, its keys row by row, as cells of that half's matrix. */
  layouts: { name: string; halves: [row: number, col: number][][][] }[]
}

/** The wiring with each of its pins renamed by `rename`; a missing pin stays missing. */
export function renamePins(wiring: Wiring, rename: (pin: string) => string): Wiring {
  const renamed = (pin: string | null) => (pin === null ? null : rename(pin))
  const halves = wiring.halves.map((half) => {
    const pins: Pins = half.pins.direct
      ? { direct: half.pins.direct.map((row) => row.map(renamed)) }
      : { rows: half.pins.rows.map(renamed), cols: half.pins.cols.map(renamed) }
    const knobs = half.knobs.map(([a, b]): [string, string] => [rename(a), rename(b)])
    return { ...half, pins, knobs }
  })
  return { ...wiring, halves }
}
