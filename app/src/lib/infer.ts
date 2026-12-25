// Works out how a keyboard is wired from what the firmware's probe saw while
// the user pressed each key once.

import { LIMITS, type Contact, type DiodeDirection, type MatrixConfig, type Pin } from './protocol'

/**
 * What pressing one key connected, or with `inverted`, what it let go of: a
 * key that reads closed at rest and opens when pressed.
 */
export type KeySignature = (
  | { kind: 'ground'; pin: Pin }
  | { kind: 'supply'; pin: Pin }
  /** `diode`: current only flows one way, from `sensed` to `driven`. */
  | { kind: 'link'; driven: Pin; sensed: Pin; diode: boolean }
) & { inverted?: boolean }

export function contactKey(contact: Contact): string {
  if ('Ground' in contact) return `g${contact.Ground}`
  if ('Supply' in contact) return `s${contact.Supply}`
  return `l${contact.Link.driven}>${contact.Link.sensed}`
}

/**
 * The key that a set of newly appeared contacts stands for, or undefined if
 * they do not look like exactly one key (e.g. two keys pressed together).
 */
export function signatureOf(contacts: Contact[]): KeySignature | undefined {
  if (contacts.length === 1) {
    const [contact] = contacts
    if ('Ground' in contact) return { kind: 'ground', pin: contact.Ground }
    if ('Supply' in contact) return { kind: 'supply', pin: contact.Supply }
    return { kind: 'link', ...contact.Link, diode: true }
  }
  if (contacts.length === 2) {
    const [a, b] = contacts
    if ('Link' in a && 'Link' in b && a.Link.driven === b.Link.sensed && a.Link.sensed === b.Link.driven) {
      // Seen in both directions: a switch without a diode.
      const [driven, sensed] = [a.Link.driven, a.Link.sensed].sort((x, y) => x - y)
      return { kind: 'link', driven, sensed, diode: false }
    }
  }
  return undefined
}

export function sameKey(a: KeySignature, b: KeySignature): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'link' && b.kind === 'link') {
    const direct = a.driven === b.driven && a.sensed === b.sensed
    return direct || (!a.diode && !b.diode && a.driven === b.sensed && a.sensed === b.driven)
  }
  return (a as { pin: Pin }).pin === (b as { pin: Pin }).pin
}

export interface Wiring {
  matrix: MatrixConfig
  /** Further groups of switches, for a board that mixes wiring styles. */
  more: MatrixConfig[]
  /** For each pressed key, in press order, its position in the keymap. */
  positions: number[]
  /**
   * Positions the keyboard must not report: where a key without a diode in
   * a matrix read in both directions is read a second time.
   */
  doubles: number[]
  /** Positions read the other way round: closed at rest, open when pressed. Ascending. */
  inverted: number[]
  /** Things the user should know, in plain words. */
  notes: string[]
}

export type InferResult = { ok: true; wiring: Wiring } | { ok: false; problem: string }

type LinkKey = Extract<KeySignature, { kind: 'link' }>

/** One group of switches and, for each of its keys in press order, the position within the group. */
interface Part {
  config: MatrixConfig
  /** Index into the pressed keys, and where that key sits in this group. */
  keys: { key: number; local: number }[]
  size: number
  /** Positions within the group that read a key a second time. */
  doubles: number[]
  notes: string[]
  /** Positions within this group closed at rest that no key was pressed on. */
  closed?: number[]
}

/** The most switch positions one board can have (the firmware's limit). */
const MAX_POSITIONS = 128

/**
 * A board may mix styles: matrices, keys that each connect a pin of their
 * own to ground, and keys that connect one to supply voltage. Each is a
 * group, and the groups take their positions one after the other, the
 * matrices first. Keys that join two pins and share none with the rest (the
 * push switch of a knob on two pins of its own, say) are a matrix of their
 * own, as long as the keyboard has room for another group (`groups` in all).
 *
 * `knobs` are the contacts of the knobs. Those that join two pins are read
 * with the matrix, so it gets their rows and columns too, even where no key
 * was pressed on them.
 */
export function inferWiring(
  keys: KeySignature[],
  groups: number = LIMITS.moreWiring + 1,
  closedAtRest: Contact[] = [],
  knobs: Contact[] = [],
): InferResult {
  if (keys.length === 0) return { ok: false, problem: 'No keys were pressed yet.' }
  const indexed = keys.map((key, index) => ({ key, index }))
  const knobLinks = knobs.flatMap((contact) => ('Link' in contact ? [{ key: { kind: 'link' as const, ...contact.Link, diode: true } }] : []))
  const parts: Part[] = []

  const direct = (['ground', 'supply'] as const).map((kind) => indexed.filter(({ key }) => key.kind === kind)).filter((group) => group.length)
  const links = [...indexed.filter(({ key }) => key.kind === 'link'), ...knobLinks] as { key: LinkKey; index?: number }[]
  const islands = islandsOf(links)
  // More islands than groups to read them in: the smallest share a matrix,
  // which then has crossings without a key.
  const room = Math.max(1, groups - direct.length)
  const shared = islands.length > room
  const matrices = shared ? [...islands.slice(0, room - 1), islands.slice(room - 1).flat()] : islands
  // A knob can rest with a contact closed.
  const knobContacts = new Set(knobs.map(contactKey))
  const linksAtRest = closedAtRest.flatMap((contact) => ('Link' in contact && !knobContacts.has(contactKey(contact)) ? [contact.Link] : []))
  for (const [n, group] of matrices.entries()) {
    const pressed = group.filter((entry): entry is { key: LinkKey; index: number } => entry.index !== undefined)
    const turned = group.filter(({ index }) => index === undefined)
    const matrix = inferMatrix(pressed.map(({ key }) => key), linksAtRest, turned.map(({ key }) => key))
    if ('problem' in matrix) return { ok: false, problem: matrix.problem }
    if (shared && n === matrices.length - 1) matrix.notes.push('Its keys are on pins apart from each other, so some of its crossings have no key.')
    parts.push({ ...matrix, keys: pressed.map(({ index }, i) => ({ key: index, local: matrix.positions[i] })) })
  }
  for (const group of direct) {
    const activeHigh = group[0].key.kind === 'supply'
    parts.push({
      config: { Direct: { pins: group.map(({ key }) => (key as { pin: Pin }).pin), active_high: activeHigh } },
      keys: group.map(({ index }, local) => ({ key: index, local })),
      size: group.length,
      doubles: [],
      notes: [
        activeHigh
          ? `${count(group.length)} its own pin to supply voltage.`
          : `${count(group.length)} its own pin to ground. Simple and reliable; it uses one pin per key.`,
      ],
    })
  }

  const positions: number[] = Array(keys.length).fill(0)
  const inverted = new Set<number>()
  const doubles: number[] = []
  let base = 0
  for (const part of parts) {
    for (const { key, local } of part.keys) positions[key] = base + local
    for (const local of part.closed ?? []) inverted.add(base + local)
    doubles.push(...part.doubles.map((local) => base + local))
    base += part.size
  }
  keys.forEach((key, index) => key.inverted && inverted.add(positions[index]))
  if (base > MAX_POSITIONS) return { ok: false, problem: `This wiring has room for ${base} keys, but a board can have ${MAX_POSITIONS}.` }
  if (doubles.length > LIMITS.doubles) {
    return {
      ok: false,
      problem: `${doubles.length} keys without a diode sit in a matrix whose diodes point both ways; a board can have ${LIMITS.doubles}. Check the diodes of the other keys there.`,
    }
  }
  const notes = parts.flatMap((part) => part.notes)
  if (parts.length > 1) notes.push('The keyboard mixes these wiring styles; each group is read in its own way.')
  if (inverted.size) {
    notes.push(
      `${inverted.size === 1 ? 'One key reads' : `${inverted.size} keys read`} closed at rest, so ${inverted.size === 1 ? 'it counts' : 'they count'} as pressed when ${inverted.size === 1 ? 'it opens' : 'they open'}. ` +
        'That is how light-beam sensor keys work; on mechanical switches it means a stuck key.',
    )
  }
  const clash = sharedPinProblem(parts.map((part) => part.config))
  if (clash) return { ok: false, problem: clash }
  const wiring = { matrix: parts[0].config, more: parts.slice(1).map((part) => part.config), positions, inverted: [...inverted].sort((a, b) => a - b), doubles, notes }
  return { ok: true, wiring }
}

/**
 * The keyboard reads each pin in one group only and refuses wiring with a
 * pin in two. What the keys showed can still put one there: a row or column
 * whose wire ends on ground makes its keys look like keys to ground on the
 * pins of the lines that cross it. Says which pin and which two readings,
 * since either may be the mistake, or the board may be built that way.
 */
export function sharedPinProblem(parts: MatrixConfig[]): string | undefined {
  const reading = (part: MatrixConfig, pin: Pin) => {
    if (part === 'None') return undefined
    if ('Direct' in part) return part.Direct.pins.includes(pin) ? (part.Direct.active_high ? 'supply' : 'ground') : undefined
    return part.Matrix.rows.includes(pin) || part.Matrix.cols.includes(pin) ? 'matrix' : undefined
  }
  const direct = (kind: string) => `a key connects it straight to ${kind === 'supply' ? 'supply voltage' : 'ground'}`
  for (const [index, part] of parts.entries()) {
    if (part === 'None') continue
    const pins = 'Direct' in part ? part.Direct.pins : [...part.Matrix.rows, ...part.Matrix.cols]
    for (const pin of pins) {
      const mine = reading(part, pin)!
      for (const other of parts.slice(0, index)) {
        const theirs = reading(other, pin)
        if (!theirs) continue
        const kinds = [theirs, mine]
        if (kinds.includes('matrix')) {
          const plain = kinds.find((kind) => kind !== 'matrix')
          if (!plain) return `Pin ${pin} is part of two groups of keys that are read apart from each other. A keyboard cannot read one pin in two ways.`
          return (
            `Pin ${pin} is a row or column of a matrix, and ${direct(plain)} as well. A keyboard cannot read one pin in both ways yet. ` +
            'If yours is not built like that, check where the wires of that key end: a row or column wire may sit on ' +
            `${plain === 'supply' ? 'a supply' : 'a ground'} pad, or on a pin that is not looked at.`
          )
        }
        return `On pin ${pin}, one key connects it straight to ground and another to supply voltage. A keyboard cannot read one pin in both ways. Check the wires of those keys.`
      }
    }
  }
  return undefined
}

const count = (keys: number) => (keys === 1 ? 'One key connects' : `${keys} keys each connect`)

/**
 * The keys in groups that share no pin with each other, each in press
 * order; the group with the most keys first.
 */
function islandsOf<T extends { key: LinkKey }>(keys: T[]): T[][] {
  const island = new Map<Pin, number>()
  const members = new Map<number, T[]>()
  keys.forEach((entry, n) => {
    const joined = [...new Set([island.get(entry.key.driven), island.get(entry.key.sensed)])].filter((id): id is number => id !== undefined)
    const mine = [...joined.flatMap((id) => members.get(id)!), entry]
    joined.forEach((id) => members.delete(id))
    members.set(n, mine)
    for (const { key } of mine) [key.driven, key.sensed].forEach((pin) => island.set(pin, n))
  })
  // Joining two islands puts the later one's keys behind the earlier one's.
  const order = new Map(keys.map((entry, n) => [entry, n]))
  return [...members.values()]
    .map((group) => group.sort((a, b) => order.get(a)! - order.get(b)!))
    .sort((a, b) => b.length - a.length || order.get(a[0])! - order.get(b[0])!)
}

function inferMatrix(
  keys: LinkKey[],
  closedAtRest: { driven: Pin; sensed: Pin }[],
  /** The contacts of knobs in this matrix: they need its lines, but are no keys. */
  knobs: LinkKey[],
): { config: MatrixConfig; positions: number[]; size: number; doubles: number[]; notes: string[]; closed: number[] } | { problem: string } {
  const withDiodes = keys.filter((key) => key.diode)
  const without = keys.length - withDiodes.length
  // Split the pins into two groups so that every key joins one pin of each:
  // give neighbouring pins opposite sides until every key is placed or two
  // pins clash. A part of the matrix not yet joined to the rest starts with
  // the pin that was pulled low on side 0, which is where every such pin
  // ends up when all diodes point the same way. It starts from a key with a
  // diode where there is one: only such a key says which pin that is.
  const side = new Map<Pin, 0 | 1>()
  const pending = new Set([...withDiodes, ...knobs, ...keys.filter((key) => !key.diode)])
  while (pending.size) {
    let progressed = false
    for (const key of pending) {
      const a = side.get(key.driven)
      const b = side.get(key.sensed)
      if (a === undefined && b === undefined) continue
      if (a !== undefined && b !== undefined && a === b) {
        return { problem: 'The wiring does not form rows and columns. Check for a wire joining two rows or two columns.' }
      }
      if (a === undefined) side.set(key.driven, (1 - b!) as 0 | 1)
      if (b === undefined) side.set(key.sensed, (1 - a!) as 0 | 1)
      pending.delete(key)
      progressed = true
    }
    if (!progressed) {
      const [key] = pending
      side.set(key.driven, 0)
    }
  }
  const group = (which: 0 | 1) => [...side].filter(([, s]) => s === which).map(([pin]) => pin)
  const drivenPins = group(0)
  const sensedPins = group(1)
  // Call the smaller group rows; it reads more naturally for most boards.
  const drivenAreRows = drivenPins.length <= sensedPins.length
  const rows = drivenAreRows ? drivenPins : sensedPins
  const cols = drivenAreRows ? sensedPins : drivenPins
  // With diodes, a key whose low pin is on side 1 conducts the other way.
  const backwards = (key: LinkKey) => key.diode && side.get(key.driven) === 1
  const duplex = [...keys, ...knobs].some(backwards)
  // The firmware drives rows for Col2Row and columns for Row2Col.
  const diodes: DiodeDirection = duplex ? 'Both' : drivenAreRows ? 'Col2Row' : 'Row2Col'
  const crossings = rows.length * cols.length
  const doubles: number[] = []
  const positionOf = (key: { driven: Pin; sensed: Pin; diode?: boolean }, real = true) => {
    const pinOnSide = (which: 0 | 1) => (side.get(key.driven) === which ? key.driven : key.sensed)
    const row = rows.indexOf(pinOnSide(drivenAreRows ? 0 : 1))
    const col = cols.indexOf(pinOnSide(drivenAreRows ? 1 : 0))
    const crossing = row * cols.length + col
    // Read in both directions, a key without a diode shows at both positions
    // of its crossing. It is one key: the first position is its own.
    if (real && duplex && key.diode === false) doubles.push(crossings + crossing)
    // In a duplex matrix the keys found by pulling a row low come first.
    const second = duplex && key.diode !== false && !rows.includes(key.driven)
    return (second ? crossings : 0) + crossing
  }
  const positions = keys.map((key) => positionOf(key))
  // Crossings that conducted at rest the way the firmware reads them would
  // otherwise read as held for good, a cluster without its sensors plugged
  // in, say. Read the other way round they rest.
  const closed = closedAtRest
    .filter(({ driven, sensed }) => side.get(driven) !== undefined && side.get(sensed) !== undefined && side.get(driven) !== side.get(sensed))
    .filter(({ driven }) => duplex || side.get(driven) === 0)
    .map((link) => positionOf(link, false))
  if (new Set([...positions, ...doubles]).size !== positions.length + doubles.length) {
    return { problem: 'Two keys join the same two pins the same way round. Check for keys wired in parallel.' }
  }
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
  const size = crossings * (duplex ? 2 : 1)
  if (keys.length === 1 && crossings === 1) {
    const notes = [`One key joins two pins of its own${keys[0].diode ? ', through a diode' : ', without a diode'}.`]
    return { config: { Matrix: { rows, cols, diodes } }, positions, size, doubles, notes, closed }
  }
  const notes = [`A matrix of ${plural(rows.length, 'row')} and ${plural(cols.length, 'column')}.`]
  if (duplex) {
    const few = keys.filter((key) => key.diode && rows.includes(key.driven) !== drivenAreRows).length
    notes.push(
      `The diodes point both ways (${few} of ${keys.length} keys the other way round), so the matrix is read in both directions. ` +
        'That is right for a duplex matrix with two keys per crossing; if yours is not one, those diodes are soldered backwards. ' +
        'Holding four or more keys at once can then make another appear pressed.',
    )
    if (without) {
      notes.push(
        `${without === 1 ? 'One key there has' : `${without} keys there have`} no diode and would show as both keys of a crossing; ` +
          `the keyboard reads ${without === 1 ? 'it' : 'each'} as one key.`,
      )
    }
  } else if (!without) notes.push('Every key has a diode, so any combination of keys can be held at once.')
  else if (!withDiodes.length) notes.push('The keys have no diodes. Holding three keys that form a corner can make a fourth appear pressed.')
  else {
    notes.push(
      `${without === 1 ? 'One key has' : `${without} keys have`} no diode, the others do. ` +
        `Holding ${without === 1 ? 'it' : 'one of them'} together with two keys that form a corner with it can make a fourth appear pressed.`,
    )
  }
  return { config: { Matrix: { rows, cols, diodes } }, positions, size, doubles, notes, closed }
}
