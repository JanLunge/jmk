// A finished keyboard from nothing but how many keys were pressed: the
// picture and a whole keymap, for the sizes keyboards usually come in. The
// setup offers these, so a new keyboard types letters, digits and modifiers
// without any of them being assigned by hand.
//
// Every suggestion lists its keys in the order they are pressed in: row by
// row from the top, each row from left to right.
import { keyboardsOf } from './catalogue'
import { key, NONE } from './keycodes'
import { bounds, hasKey, UNIT } from './layout'
import type { Action, Basic, KeyGeometry } from './protocol'
import shapesData from './shapes.json'
import { ALPHAS, usageOf, type Alphas } from './starter'

/** The few choices a suggestion leaves open. */
export interface SuggestOptions {
  /** The id of a letter arrangement in `ALPHAS`. */
  alphas: string
  /** Made for a Mac: Command sits next to the space bar. */
  mac: boolean
  /** Holding a home row key gives Ctrl, Alt, Command or Shift. Only where `Suggestion.homeRowMods` says it can be chosen. */
  homeRowMods: boolean
}

/** One half's keys, or the whole of a keyboard in one piece. */
export interface SuggestedHalf {
  /** A shape per key, in press order. */
  layout: KeyGeometry[]
  /** What each key does on each layer, in press order. */
  layers: (options: SuggestOptions) => Action[][]
  /** The keys, by press order, of the top, home and bottom letter row. */
  letterRows: number[][]
  /** How many keys each row has, from the top; thumb keys are the last row. */
  rows: number[]
  /**
   * The same keys with no column lower than the next and nothing turned, as
   * on a keyboard whose keys sit in a plain grid: still two hands, with the
   * thumb keys below. Only where the usual shape is not like that already.
   */
  straight?: KeyGeometry[]
}

export interface Suggestion {
  id: string
  name: string
  /** One line on what it is, for the list of choices. */
  about: string
  halves: SuggestedHalf[]
  /** The names of the layers above the first. */
  layerNames: string[]
  /** Whether modifiers on the home row can be chosen, and what they start as. */
  homeRowMods?: boolean
  /** Keyboards people know that are built like this, for "like the …". */
  known: string[]
}

const SHIFT = 0x02
const shifted = (usage: number): Action => ({ Basic: { ModKey: { mods: SHIFT, key: usage } } })
const media = (usage: number): Action => ({ Basic: { Consumer: usage } })
const holdTap = (hold: Basic, tap: number): Action => ({ HoldTap: { hold, tap: { Key: tap }, profile: 0 } })
const THROUGH: Action = 'Transparent'

const alphasOf = (id: string): Alphas => ALPHAS.find((each) => each.id === id) ?? ALPHAS[0]
const QWERTY = ALPHAS[0]
/** Where a letter key of a QWERTY board sits among the letter rows. */
function letterPlace(char: string): [row: number, column: number] | undefined {
  for (const [row, keys] of QWERTY.rows.entries()) {
    const column = keys.indexOf(char)
    if (column >= 0) return [row, column]
  }
  return undefined
}

/**
 * Keyboards people know, by the suggestion that is built like them. Only to
 * say "like the …" beside a suggestion, and to offer what is known before
 * what is merely possible; a keyboard not listed gets the same suggestions.
 */
const knownAs = (id: string) => keyboardsOf(id).map((each) => each.name)

// --- Keyboards in one piece, in the usual sizes -------------------------------------

/** What the named keys of a usual keyboard send. */
const NAMED: Record<string, number> = {
  Esc: 0x29, Tab: 0x2b, Caps: 0x39, Bksp: 0x2a, Enter: 0x28, Space: 0x2c, Menu: 0x65,
  '`': 0x35, '-': 0x2d, '=': 0x2e, '[': 0x2f, ']': 0x30, '\\': 0x31, '#': 0x32, "'": 0x34, 'Iso\\': 0x64,
  LCtrl: 0xe0, LShift: 0xe1, LAlt: 0xe2, LGui: 0xe3, RCtrl: 0xe4, RShift: 0xe5, RAlt: 0xe6, RGui: 0xe7,
  PrtSc: 0x46, ScrLk: 0x47, Pause: 0x48, Ins: 0x49, Home: 0x4a, PgUp: 0x4b, Del: 0x4c, End: 0x4d, PgDn: 0x4e,
  Right: 0x4f, Left: 0x50, Down: 0x51, Up: 0x52,
  NumLk: 0x53, 'Kp/': 0x54, 'Kp*': 0x55, 'Kp-': 0x56, 'Kp+': 0x57, KpEnter: 0x58, Kp0: 0x62, 'Kp.': 0x63,
}
const DIGITS = '1234567890'
const digitUsage = (digit: string) => (digit === '0' ? 0x27 : 0x1e + Number(digit) - 1)

function namedUsage(token: string): number | undefined {
  if (token in NAMED) return NAMED[token]
  if (/^F\d+$/.test(token)) return 0x3a + Number(token.slice(1)) - 1
  if (/^Kp[1-9]$/.test(token)) return 0x59 + Number(token.slice(2)) - 1
  if (token.length === 1 && DIGITS.includes(token)) return digitUsage(token)
  return undefined
}

interface BoardKey {
  token: string
  shape: KeyGeometry
  /** The row of the text it is in, from 0. */
  row: number
}

/**
 * The keys of a usual keyboard from its rows as text. A key is `name`,
 * `name:width` or `name:width:height` in key units; `_:width` leaves a gap
 * and a row starting with `^height` sits that much lower. `IsoEnter` is the
 * tall Enter of an ISO board, hanging down from the row above its own.
 */
function parseBoard(rows: string[]): BoardKey[] {
  const keys: BoardKey[] = []
  let y = 0
  for (const [line, row] of rows.entries()) {
    let x = 0
    for (const part of row.split(' ').filter(Boolean)) {
      if (part.startsWith('^')) {
        y += Number(part.slice(1))
        continue
      }
      // A backslash is a key too, so only the last colons count.
      const [token, w = '1', h = '1'] = part.split(/:(?=[\d.]+(?::[\d.]+)?$)/)
      const [width, height] = [Number(w), Number(h)]
      if (token === '_') {
        x += width
        continue
      }
      if (token === 'IsoEnter') {
        keys.push({
          row: line,
          token: 'Enter',
          shape: { x: x * UNIT, y: (y - 1) * UNIT, w: 1.25 * UNIT, h: 2 * UNIT, r: 0, second: { x: -0.25 * UNIT, y: 0, w: 1.5 * UNIT, h: UNIT } },
        })
        x += 1.25
        continue
      }
      keys.push({ token, row: line, shape: { x: x * UNIT, y: y * UNIT, w: width * UNIT, h: height * UNIT, r: 0 } })
      x += width
    }
    y += 1
  }
  return keys
}

const MEDIA_ON_FN: Record<string, number> = { z: 0xb6, x: 0xcd, c: 0xb5, m: 0xe2, ',': 0xea, '.': 0xe9 }

/** A usual keyboard's two layers: what is printed on the keys, and what Fn adds where the board has an Fn key. */
function boardLayers(keys: BoardKey[], options: SuggestOptions): Action[][] {
  const alphas = alphasOf(options.alphas)
  const has = (token: string) => keys.some((each) => each.token === token)
  // On a Mac, Command is the key next to the space bar.
  const forMac: Record<string, string> = { LAlt: 'LGui', LGui: 'LAlt', RAlt: 'RGui', RGui: 'RAlt' }
  const base = keys.map(({ token }): Action => {
    if (token === 'Fn') return { Basic: { MomentaryLayer: 1 } }
    const place = token.length === 1 ? letterPlace(token) : undefined
    if (place) return key(usageOf(alphas.rows[place[0]][place[1]]))
    const usage = namedUsage(options.mac ? (forMac[token] ?? token) : token)
    return usage === undefined ? NONE : key(usage)
  })
  if (!has('Fn')) return [base]
  const arrows: Record<string, number> = has('Up')
    ? { Up: 0x4b, Down: 0x4e, Left: 0x4a, Right: 0x4d }
    : { i: 0x52, j: 0x50, k: 0x51, l: 0x4f }
  const fn = keys.map(({ token }): Action => {
    if (!has('F1')) {
      const at = '1234567890-='.indexOf(token)
      if (token.length === 1 && at >= 0) return key(0x3a + at)
    }
    if (token === 'Esc' && !has('`')) return key(0x35)
    if (token === 'Bksp') return key(0x4c)
    if (token in arrows) return key(arrows[token])
    if (token in MEDIA_ON_FN) return media(MEDIA_ON_FN[token])
    return THROUGH
  })
  return [base, fn]
}

const LETTER_ROWS = ['q w e r t y u i o p', 'a s d f g h j k l ;', 'z x c v b n m , . /']
const NAV = ['Ins Home PgUp', 'Del End PgDn', '', 'Up', 'Left Down Right']
const NUMPAD = ['NumLk Kp/ Kp* Kp-', 'Kp7 Kp8 Kp9 Kp+:1:2', 'Kp4 Kp5 Kp6', 'Kp1 Kp2 Kp3 KpEnter:1:2', 'Kp0:2 Kp.']
const F_ROW = 'Esc _:1 F1 F2 F3 F4 _:.5 F5 F6 F7 F8 _:.5 F9 F10 F11 F12'
const BOTTOM = 'LCtrl:1.25 LGui:1.25 LAlt:1.25 Space:6.25 RAlt:1.25 RGui:1.25'

/** The five rows under the F keys, with what follows each row at its right end. */
function mainRows(iso: boolean, first: string, tails: string[], bottom: string): string[] {
  return [
    `${first} 1 2 3 4 5 6 7 8 9 0 - = Bksp:2 ${tails[0]}`,
    `Tab:1.5 ${LETTER_ROWS[0]} [ ] ${iso ? '_:1.5' : '\\:1.5'} ${tails[1]}`,
    `Caps:1.75 ${LETTER_ROWS[1]} ' ${iso ? '# IsoEnter' : 'Enter:2.25'} ${tails[2]}`,
    `${iso ? 'LShift:1.25 Iso\\' : 'LShift:2.25'} ${LETTER_ROWS[2]} ${tails[3]}`,
    `${bottom} ${tails[4]}`,
  ]
}

/** A full-size board or one without the number pad. */
function bigBoard(iso: boolean, numpad: boolean): string[] {
  const tail = (row: number, gap: string) => {
    const nav = NAV[row] ? `_:${gap} ${NAV[row]}` : `_:${Number(gap) + 3}`
    const up = row === 3 ? `_:${Number(gap) + 1} Up _:1` : nav
    return `${up}${numpad ? ` _:.25 ${NUMPAD[row]}` : ''}`
  }
  const rows = mainRows(iso, '`', [tail(0, '.25'), tail(1, '.25'), tail(2, '.25'), `RShift:2.75 ${tail(3, '.25')}`, tail(4, '.25')], `${BOTTOM} Menu:1.25 RCtrl:1.25`)
  return [`${F_ROW} _:.25 PrtSc ScrLk Pause`, `^.5 ${rows[0]}`, ...rows.slice(1)]
}

const COMPACT_BOTTOM = `${BOTTOM.replace('RAlt:1.25 RGui:1.25', 'RAlt Fn RCtrl')} Left Down Right`

interface Board {
  id: string
  name: string
  about: string
  rows: string[]
}

const BOARDS: Board[] = [
  {
    id: '60-ansi',
    name: '60%',
    about: 'Letters, digits and modifiers. Arrows and F keys with Fn.',
    rows: mainRows(false, 'Esc', ['', '', '', 'RShift:2.75', ''], `${BOTTOM} Fn:1.25 RCtrl:1.25`),
  },
  {
    id: '60-iso',
    name: '60% ISO',
    about: 'A 60% with the tall Enter key.',
    rows: mainRows(true, 'Esc', ['', '', '', 'RShift:2.75', ''], `${BOTTOM} Fn:1.25 RCtrl:1.25`),
  },
  {
    id: '60-hhkb',
    name: '60%, Happy Hacking style',
    about: 'Ctrl beside A, Backspace above Enter, a short bottom row. Arrows and F keys with Fn.',
    rows: [
      'Esc 1 2 3 4 5 6 7 8 9 0 - = \\ `',
      `Tab:1.5 ${LETTER_ROWS[0]} [ ] Bksp:1.5`,
      `LCtrl:1.75 ${LETTER_ROWS[1]} ' Enter:2.25`,
      `LShift:2.25 ${LETTER_ROWS[2]} RShift:1.75 Fn`,
      '_:1.5 LAlt LGui:1.5 Space:6 RGui:1.5 RAlt',
    ],
  },
  {
    id: '60-arrows',
    name: '60% with arrow keys',
    about: 'A 60% that makes room for arrows at the bottom right. F keys with Fn.',
    rows: [...mainRows(false, 'Esc', ['', '', '', '', ''], '').slice(0, 3), `LShift:2 ${LETTER_ROWS[2]} RShift Up Del`, `${BOTTOM.replace(' RAlt:1.25 RGui:1.25', '')} RAlt Fn Left Down Right`],
  },
  {
    id: '65-ansi',
    name: '65%',
    about: 'A 60% with arrow keys and a column on the right.',
    rows: mainRows(false, 'Esc', ['Del', 'PgUp', 'PgDn', 'RShift:1.75 Up End', ''], COMPACT_BOTTOM),
  },
  {
    id: '65-short',
    name: '65% with a gap before the arrows',
    about: 'A 65% with one key less in the bottom row.',
    rows: mainRows(false, 'Esc', ['Del', 'PgUp', 'PgDn', 'RShift:1.75 Up End', ''], `${BOTTOM.replace('RAlt:1.25 RGui:1.25', 'RAlt:1.25 Fn:1.25')} _:.5 Left Down Right`),
  },
  {
    id: '75-ansi',
    name: '75%',
    about: 'F keys on top, arrows, everything close together.',
    rows: ['Esc F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 F11 F12 PrtSc Pause Del', ...mainRows(false, '`', ['Home', 'PgUp', 'PgDn', 'RShift:1.75 Up End', ''], COMPACT_BOTTOM)],
  },
  { id: 'numpad', name: 'Number pad', about: 'The digits, the four sums and Enter, as on the right of a full-size keyboard.', rows: NUMPAD },
  { id: 'tkl-ansi', name: 'Tenkeyless', about: 'Full size without the number pad.', rows: bigBoard(false, false) },
  { id: 'tkl-iso', name: 'Tenkeyless ISO', about: 'Without the number pad, with the tall Enter key.', rows: bigBoard(true, false) },
  { id: 'full-ansi', name: 'Full size', about: 'Everything, number pad included.', rows: bigBoard(false, true) },
  { id: 'full-iso', name: 'Full size ISO', about: 'Everything, with the tall Enter key.', rows: bigBoard(true, true) },
]

function boardSuggestion(board: Board): Suggestion {
  const keys = parseBoard(board.rows)
  const letterRows = QWERTY.rows.map((row) => [...row].map((char) => keys.findIndex((each) => each.token === char)))
  return {
    id: board.id,
    name: board.name,
    about: board.about,
    layerNames: keys.some((each) => each.token === 'Fn') ? ['Fn'] : [],
    known: knownAs(board.id),
    halves: [{ layout: keys.map((each) => each.shape), layers: (options) => boardLayers(keys, options), letterRows, rows: board.rows.map((_, row) => keys.filter((each) => each.row === row).length) }],
  }
}

// --- Ergonomic keyboards: columns of letters and a few thumb keys per hand ---------------

/** One hand of an ergonomic keyboard. */
interface Hand {
  /** Rows of letters, with a row of digits above them when there are four. */
  rows: number
  columns: number
  thumbs: number
  /** A plain grid: no finger's column sits lower than another, and the thumb keys are a straight row as wide as the others. */
  flat?: boolean
}

/** A key of an ergonomic keyboard: where it is among the letters, or which thumb key. */
type Cell =
  /** `row` 0 is the top letter row (-1 a row of digits above it); `column` 0 to 9 across both hands, -1 and 10 the outer columns. */
  | { row: number; column: number }
  /** Thumb keys of a hand count from the middle of the keyboard outwards. */
  | { thumb: number; side: 'left' | 'right' }

/** How much lower each finger's column sits, from the little finger to the index finger's inner column. */
const STAGGER = [0.6, 0.25, 0, 0.15, 0.3]

/** One hand's keys in press order, with their shapes; the left hand's leftmost key is at x 0. */
function handKeys(hand: Hand, side: 'left' | 'right'): { cell: Cell; shape: KeyGeometry }[] {
  const { rows, columns, thumbs } = hand
  const keys: { cell: Cell; shape: KeyGeometry }[] = []
  const top = rows === 4 ? -1 : 0
  /** A column counted from the hand's outer edge sits like its finger's. */
  const drop = (fromOuter: number) => (hand.flat ? 0 : STAGGER[Math.max(0, fromOuter - (columns - 5))])
  for (let row = 0; row < rows; row++) {
    for (let at = 0; at < columns; at++) {
      const fromOuter = side === 'left' ? at : columns - 1 - at
      // Letter columns 0 to 4 for the left hand and 5 to 9 for the right; a sixth column is outside them.
      const column = side === 'left' ? at - (columns - 5) : 5 + at
      keys.push({ cell: { row: top + row, column }, shape: { x: at * UNIT, y: (row + drop(fromOuter)) * UNIT, w: UNIT, h: UNIT, r: 0 } })
    }
  }
  // Thumb keys fan out under the inner columns, turned towards the middle.
  const thumbKeys = [...Array(thumbs).keys()].map((fromInner) => {
    if (hand.flat) {
      const at = side === 'left' ? columns - 1 - fromInner : fromInner
      return { cell: { thumb: fromInner, side }, shape: { x: at * UNIT, y: rows * UNIT, w: UNIT, h: UNIT, r: 0 } }
    }
    const x = columns - 0.25 - fromInner * 1.05
    // An arc: the second key from the middle sits highest, and the outer ones stay clear of the keys above them.
    const low = 0.55 + 0.1 * Math.min(4, (fromInner - 1) ** 2)
    const shape = { x: x * UNIT, y: (rows + low) * UNIT, w: UNIT, h: UNIT, r: Math.max(0, 250 - fromInner * 100) }
    const mirrored = { ...shape, x: (columns - 1) * UNIT - shape.x, r: -shape.r }
    return { cell: { thumb: fromInner, side }, shape: side === 'left' ? shape : mirrored }
  })
  // Pressed from left to right: the left hand's outer thumb key first, the right hand's inner one.
  keys.push(...(side === 'left' ? thumbKeys.reverse() : thumbKeys))
  const left = Math.min(...keys.map((each) => each.shape.x))
  // The keyboard keeps whole hundredths of a key.
  return keys.map((each) => ({ ...each, shape: { ...each.shape, x: Math.round(each.shape.x - left), y: Math.round(each.shape.y) } }))
}

const NUM_LAYER = 1
const NAV_LAYER = 2
/** Ctrl, Shift, Alt and Command as the bits a held key sends. */
const [CTRL, ALT, GUI] = [0x01, 0x04, 0x08]

/** The modifiers of the home row from the little finger to the index finger. Command is where Ctrl is on a PC. */
const homeMods = (mac: boolean) => (mac ? [CTRL, ALT, GUI, SHIFT] : [GUI, ALT, CTRL, SHIFT])
const MOD_KEY: Record<number, number> = { [CTRL]: 0xe0, [SHIFT]: 0xe1, [ALT]: 0xe2, [GUI]: 0xe3 }
/** Which finger a letter column belongs to, from the little finger (0); nothing for the two inner columns. */
const fingerOf = (column: number) => (column <= 3 ? column : column >= 6 ? 9 - column : undefined)

/** Digits on top, the characters above them on the home row, brackets and the rest below. */
const SYMBOLS: Action[][] = [
  [...DIGITS].map((digit) => key(digitUsage(digit))),
  [...DIGITS].map((digit) => shifted(digitUsage(digit))),
  [key(0x2f), key(0x30), shifted(0x2f), shifted(0x30), key(0x31), shifted(0x31), key(0x2d), shifted(0x2d), key(0x2e), shifted(0x2e)],
]

/** What a key of an ergonomic keyboard does on each of its three layers. */
function cellActions(cell: Cell, hand: Hand, options: SuggestOptions): Action[] {
  const alphas = alphasOf(options.alphas)
  const mods = homeMods(options.mac)
  if ('thumb' in cell) {
    // Space and Enter under the thumbs; held, the keys next to them bring up the other layers.
    const left = [key(0x2c), holdTap({ MomentaryLayer: NUM_LAYER }, 0x2b), key(0x29), key(MOD_KEY[GUI]), key(MOD_KEY[ALT]), key(MOD_KEY[CTRL]), key(0xe1)]
    const right = [holdTap({ MomentaryLayer: NAV_LAYER }, 0x28), key(0x2a), key(0x4c), key(MOD_KEY[ALT]), key(MOD_KEY[GUI]), key(MOD_KEY[CTRL]), key(0xe5)]
    // With one thumb key per hand, it has to do both.
    const single = cell.side === 'left' ? holdTap({ MomentaryLayer: NUM_LAYER }, 0x2c) : holdTap({ MomentaryLayer: NAV_LAYER }, 0x28)
    const base = hand.thumbs === 1 ? single : ((cell.side === 'left' ? left : right)[cell.thumb] ?? NONE)
    return [base, THROUGH, THROUGH]
  }
  const { row, column } = cell
  if (row === -1) {
    // A row of digits above the letters; F keys on the number layer.
    if (column < 0) return [key(0x35), key(0x44), THROUGH]
    if (column > 9) return [key(0x2d), key(0x45), THROUGH]
    return [key(digitUsage(DIGITS[column])), key(0x3a + column), THROUGH]
  }
  if (column < 0 || column > 9) {
    const outer = column < 0 ? [key(0x2b), holdTap({ Mods: CTRL }, 0x29), key(0xe1)] : [key(0x2a), key(0x34), key(0xe5)]
    return [outer[row] ?? NONE, THROUGH, THROUGH]
  }
  const usage = usageOf(alphas.rows[row][column])
  const finger = fingerOf(column)
  let base = key(usage)
  if (row === 1 && options.homeRowMods && finger !== undefined) base = holdTap({ Mods: mods[finger] }, usage)
  // Without modifiers on the home row and without an outer column, the bottom corners are Shift when held.
  if (row === 2 && !options.homeRowMods && hand.columns === 5 && (column === 0 || column === 9)) base = holdTap({ Mods: SHIFT }, usage)

  const numbers = SYMBOLS[row][column]
  const navigation: Action[][] = [
    [key(0x29), key(0x35), shifted(0x35), key(0x34), shifted(0x34), key(0x4a), key(0x4e), key(0x4b), key(0x4d), key(0x4c)],
    [...mods.map((mod) => key(MOD_KEY[mod])), key(0x39), key(0x50), key(0x51), key(0x52), key(0x4f), key(0x49)],
    // Tab and Backspace once more, for a keyboard whose thumb keys have no room for them.
    [media(0xb6), media(0xea), media(0xe2), media(0xe9), media(0xb5), media(0xcd), key(0x2a), key(0x2b), key(0x46), THROUGH],
  ]
  return [base, numbers, navigation[row][column]]
}

const handId = (hand: Hand) => (hand.flat ? `ortho-${hand.rows + 1}x${hand.columns}` : `ergo-${hand.rows}x${hand.columns}-${hand.thumbs}`)
const handName = ({ rows, columns, thumbs, flat }: Hand) => (flat ? `${rows + 1} × ${columns} grid` : `${rows} × ${columns} and ${thumbs} thumb ${thumbs === 1 ? 'key' : 'keys'}`)

/** The ways `count` keys make one hand of an ergonomic keyboard, the likeliest first. */
function handsOf(count: number): Hand[] {
  const hands: (Hand & { odd: number })[] = []
  for (const rows of [3, 4]) {
    for (const columns of [5, 6]) {
      const thumbs = count - rows * columns
      if (thumbs >= 1 && thumbs <= 7) {
        // Two to four thumb keys are usual; a row of digits is rarer than three rows.
        hands.push({ rows, columns, thumbs, odd: Math.abs(thumbs - 3) + (rows === 4 ? 0.5 : 0) + (thumbs === 1 ? 1 : 0) })
      }
      // A grid with nothing set apart for the thumbs: its bottom row is theirs.
      if (thumbs === columns) hands.push({ rows, columns, thumbs, flat: true, odd: 2.5 + (rows === 4 ? 0.5 : 0) })
    }
  }
  // What is known to exist comes before what merely adds up.
  const known = (hand: Hand) => (knownAs(handId(hand)).length ? 0 : 1)
  return hands.sort((a, b) => known(a) - known(b) || a.odd - b.odd)
}

function ergoHalf(hand: Hand, side: 'left' | 'right'): SuggestedHalf {
  const keys = handKeys(hand, side)
  const letterRows = [0, 1, 2].map((row) => keys.flatMap((each, index) => ('row' in each.cell && each.cell.row === row && each.cell.column >= 0 && each.cell.column <= 9 ? [index] : [])))
  return {
    layout: keys.map((each) => each.shape),
    layers: (options) => {
      const perKey = keys.map((each) => cellActions(each.cell, hand, options))
      return [0, 1, 2].map((layer) => perKey.map((actions) => actions[layer]))
    },
    letterRows,
    rows: [...Array(hand.rows).fill(hand.columns), hand.thumbs],
    straight: hand.flat ? undefined : handKeys({ ...hand, flat: true }, side).map((each) => each.shape),
  }
}

const ERGO_LAYERS = ['Numbers and symbols', 'Arrows and media']
const ergoAbout = (hand: Hand) =>
  `Letters under the fingers, Space and Enter ${hand.flat ? 'in the bottom row' : 'under the thumbs'}. ${hand.rows === 4 ? 'Digits on top; symbols' : 'Digits, symbols'} and arrows come up while a thumb key is held.`

// --- Shapes drawn by hand, from shapes.json -------------------------------------------
// Keyboards the shapes made by code do not fit: the Glove80, with rows of uneven
// length and a thumb cluster of two rows; the Kyria and the Corne v4, with keys
// beyond the inner column. Their pictures and what their keys are for are data.

/**
 * A key of a shape drawn by hand: where it is (hundredths of a key; turned
 * in tenths of a degree, about its middle) and what it is for. With
 * `keymap: "named"`, `key` names it as on a usual board; with
 * `keymap: "ergo"`, `cell` is its letter row and column, or `thumb` its
 * thumb key from the middle out, as on the ergonomic shapes. A key with
 * neither is left empty.
 */
interface ShapeKey {
  x: number
  y: number
  r?: number
  key?: string
  cell?: [row: number, column: number]
  thumb?: number
}

/** A shape of shapes.json: a keyboard drawn by hand, and what its keys do. */
interface DrawnShape {
  id: string
  name: string
  about: string
  /** How its keys get what they do: by the names of keys, or as an ergonomic hand's letters and thumb keys. */
  keymap: 'named' | 'ergo'
  /** The names of the layers above the first. */
  layers: string[]
  /** keymap "named": what each key does on the layer Fn brings up, by key name. */
  fn?: Record<string, string>
  /** keymap "named": keys that are other keys on a Mac. */
  mac?: Record<string, string>
  /** keymap "ergo": the hand its letters and thumb keys are those of. */
  hand?: Hand
  /** Each half's keys row by row, as they are pressed; and where they sit when nothing is lower or turned, if not like that already. */
  halves: { rows: ShapeKey[][]; straight?: [x: number, y: number][][] }[]
}

const DRAWN = shapesData.shapes as unknown as DrawnShape[]

/** Media keys by name, for shapes.json. */
const MEDIA: Record<string, number> = { Prev: 0xb6, Next: 0xb5, Play: 0xcd, Mute: 0xe2, VolUp: 0xe9, VolDown: 0xea }
const named = (name: string): Action => (name in MEDIA ? media(MEDIA[name]) : key(namedUsage(name) ?? 0))

function drawnHalf(shape: DrawnShape, index: number): SuggestedHalf {
  const half = shape.halves[index]
  const keys = half.rows.flat()
  const side = index === 0 ? 'left' : 'right'
  const at = (x: number, y: number, r = 0): KeyGeometry => ({ x, y, w: UNIT, h: UNIT, r })
  const common = { layout: keys.map((each) => at(each.x, each.y, each.r)), rows: half.rows.map((row) => row.length), straight: half.straight?.flat().map(([x, y]) => at(x, y)) }
  if (shape.keymap === 'ergo') {
    const hand = shape.hand!
    const cellOf = (each: ShapeKey): Cell | undefined => (each.cell ? { row: each.cell[0], column: each.cell[1] } : each.thumb !== undefined ? { thumb: each.thumb, side } : undefined)
    return {
      ...common,
      layers: (options) => {
        const perKey = keys.map((each) => {
          const cell = cellOf(each)
          return cell ? cellActions(cell, hand, options) : [NONE, THROUGH, THROUGH]
        })
        return [0, 1, 2].map((layer) => perKey.map((actions) => actions[layer]))
      },
      letterRows: [0, 1, 2].map((row) => keys.flatMap((each, n) => (each.cell && each.cell[0] === row && each.cell[1] >= 0 && each.cell[1] <= 9 ? [n] : []))),
    }
  }
  return {
    ...common,
    layers: (options) => {
      const alphas = alphasOf(options.alphas)
      const base = keys.map(({ key: token = '' }): Action => {
        if (token === 'Fn') return { Basic: { MomentaryLayer: 1 } }
        const place = token.length === 1 ? letterPlace(token) : undefined
        if (place) return key(usageOf(alphas.rows[place[0]][place[1]]))
        const usage = namedUsage(options.mac ? (shape.mac?.[token] ?? token) : token)
        return usage === undefined ? NONE : key(usage)
      })
      return shape.fn ? [base, keys.map(({ key: token = '' }) => (shape.fn![token] ? named(shape.fn![token]) : THROUGH))] : [base]
    },
    letterRows: QWERTY.rows.map((row) => [...row].map((char) => keys.findIndex((each) => each.key === char)).filter((n) => n >= 0)),
  }
}

function drawnSuggestion(shape: DrawnShape): Suggestion {
  return {
    id: shape.id,
    name: shape.name,
    about: shape.about,
    layerNames: shape.layers,
    known: knownAs(shape.id),
    homeRowMods: shape.keymap === 'ergo' ? shape.hand!.columns === 5 : undefined,
    halves: shape.halves.map((_, index) => drawnHalf(shape, index)),
  }
}

/** The shapes drawn by hand with this many keys in each half. */
const drawnFor = (counts: number[]) =>
  DRAWN.filter((shape) => shape.halves.length === counts.length && shape.halves.every((half, at) => half.rows.flat().length === counts[at])).map(drawnSuggestion)

/** Two halves, each one hand. */
function splitSuggestions(left: number, right: number): Suggestion[] {
  if (left !== right) return []
  const hands = handsOf(left).map((hand): Suggestion => ({
    id: handId(hand),
    name: handName(hand),
    about: ergoAbout(hand),
    layerNames: ERGO_LAYERS,
    known: knownAs(handId(hand)),
    homeRowMods: hand.columns === 5,
    halves: [ergoHalf(hand, 'left'), ergoHalf(hand, 'right')],
  }))
  // What is known to exist comes before what merely adds up, as among the hands.
  const drawn = drawnFor([left, right])
  return [...drawn.filter((each) => each.known.length), ...hands, ...drawn.filter((each) => !each.known.length)]
}

/** Both hands on one board: pressed row by row across both, then the thumb keys. */
function unibodySuggestion(hand: Hand): Suggestion {
  /** Both hands' keys in press order, as this hand or as another drawn in its place. */
  const both = (drawn: Hand) => {
    const [left, right] = [handKeys(drawn, 'left'), handKeys(drawn, 'right')]
    const gap = (hand.columns + 2) * UNIT
    const moved = right.map((each) => ({ ...each, shape: { ...each.shape, x: each.shape.x + gap } }))
    const grid = hand.rows * hand.columns
    const merged: typeof left = []
    for (let row = 0; row < hand.rows; row++) {
      const of = (side: typeof left) => side.slice(row * hand.columns, (row + 1) * hand.columns)
      merged.push(...of(left), ...of(moved))
    }
    merged.push(...left.slice(grid), ...moved.slice(grid))
    return merged
  }
  const keys = both(hand)
  const letterRows = [0, 1, 2].map((row) => keys.flatMap((each, index) => ('row' in each.cell && each.cell.row === row && each.cell.column >= 0 && each.cell.column <= 9 ? [index] : [])))
  return {
    id: `unibody-${hand.rows}x${hand.columns}-${hand.thumbs}`,
    name: `Two hands: ${handName(hand)} each`,
    about: ergoAbout(hand),
    layerNames: ERGO_LAYERS,
    known: knownAs(`unibody-${hand.rows}x${hand.columns}-${hand.thumbs}`),
    homeRowMods: hand.columns === 5,
    halves: [
      {
        layout: keys.map((each) => each.shape),
        layers: (options) => {
          const perKey = keys.map((each) => cellActions(each.cell, hand, options))
          return [0, 1, 2].map((layer) => perKey.map((actions) => actions[layer]))
        },
        letterRows,
        rows: [...Array(hand.rows).fill(2 * hand.columns), 2 * hand.thumbs],
        straight: both({ ...hand, flat: true }).map((each) => each.shape),
      },
    ],
  }
}

// --- Keys in a plain grid, letters and all (ortholinear) ---------------------------

/** The bottom row of a grid from the middle outwards: what the thumbs reach first. */
function gridBottom(columns: number): Action[] {
  const half = columns / 2
  const left = [key(0x2c), holdTap({ MomentaryLayer: NUM_LAYER }, 0x2b), key(MOD_KEY[ALT]), key(MOD_KEY[GUI]), key(MOD_KEY[CTRL]), key(0x29)]
  const right =
    half >= 6
      ? [holdTap({ MomentaryLayer: NAV_LAYER }, 0x28), key(0x2a), key(0x50), key(0x51), key(0x52), key(0x4f)]
      : [holdTap({ MomentaryLayer: NAV_LAYER }, 0x28), key(0x2a), key(0x4c), key(0xe6), key(0xe4)]
  return [...left.slice(0, half).reverse(), ...right.slice(0, half)]
}

/** Rows of ten or twelve keys: letters like an ergonomic keyboard's, and a row of thumb keys and modifiers below. */
function gridSuggestions(count: number): Suggestion[] {
  const found: Suggestion[] = []
  for (const columns of [10, 12]) {
    const rows = count / columns
    if (rows !== 4 && rows !== 5) continue
    // Each hand's part of the grid is a hand without thumb keys of its own.
    const hand: Hand = { rows: rows - 1, columns: columns / 2, thumbs: 2 }
    const cells = [...Array(count - columns).keys()].map((n): Cell => ({ row: Math.floor(n / columns) - (rows === 5 ? 1 : 0), column: (n % columns) - (columns - 10) / 2 }))
    const isLetter = (cell: Cell, row: number) => 'row' in cell && cell.row === row && cell.column >= 0 && cell.column <= 9
    found.push({
      id: `grid-${rows}x${columns}`,
      name: `${rows} × ${columns} grid`,
      about: `Letters in a grid, thumb keys and modifiers in the bottom row. ${rows === 5 ? 'Digits on top; symbols' : 'Digits, symbols'} and arrows come up while a thumb key is held.`,
      layerNames: ERGO_LAYERS,
      known: knownAs(`grid-${rows}x${columns}`),
      homeRowMods: false,
      halves: [
        {
          layout: [...Array(count).keys()].map((n) => ({ x: (n % columns) * UNIT, y: Math.floor(n / columns) * UNIT, w: UNIT, h: UNIT, r: 0 })),
          layers: (options) => {
            // In a grid Shift has its own keys only with twelve columns; with ten, the bottom corners give it when held.
            const perKey = cells.map((cell) => cellActions(cell, hand, options))
            const bottom = gridBottom(columns)
            return [0, 1, 2].map((layer) => [...perKey.map((actions) => actions[layer]), ...bottom.map((action) => (layer === 0 ? action : THROUGH))])
          },
          letterRows: [0, 1, 2].map((row) => cells.flatMap((cell, index) => (isLetter(cell, row) ? [index] : []))),
          rows: Array(rows).fill(columns),
        },
      ],
    })
  }
  // Four rows of twelve with one wide space bar where the two middle keys of the bottom row would be.
  if (count === 47) {
    const [whole] = gridSuggestions(48)
    const half = whole.halves[0]
    // The bottom row without its eighth key: the sixth, Space, is twice as wide, and the layer key beside it moves up.
    // Backspace goes with it; there is another at the end of the top row.
    const keep = [...Array(48).keys()].filter((n) => n !== 43)
    found.push({
      ...whole,
      id: 'grid-4x12-wide',
      name: '4 × 12 grid with a wide space bar',
      known: knownAs('grid-4x12-wide'),
      halves: [
        {
          layout: keep.map((n) => (n === 41 ? { ...half.layout[41], w: 2 * UNIT } : n === 42 ? half.layout[43] : half.layout[n])),
          layers: (options) => half.layers(options).map((layer) => keep.map((n) => layer[n])),
          letterRows: half.letterRows,
          rows: [12, 12, 12, 11],
        },
      ],
    })
  }
  return found
}

// --- Small pads -------------------------------------------------------------------

/** A pad of keys in a grid: its keys type the digits, then the letters. */
function padSuggestions(count: number): Suggestion[] {
  const grids: [rows: number, columns: number][] = []
  for (let rows = 1; rows * rows <= count; rows++) {
    if (count % rows === 0) grids.push([rows, count / rows])
  }
  // The squarest grid first; a single row last.
  return grids.reverse().flatMap(([rows, columns]) => {
    const sizes = rows === columns ? [[rows, columns]] : [[rows, columns], [columns, rows]]
    return sizes.map(([r, c]) => ({
      id: `pad-${r}x${c}`,
      name: `${r} × ${c}`,
      about: `${r} ${r === 1 ? 'row' : 'rows'} of ${c}. The keys type 1, 2, 3 and so on until you give them something better.`,
      layerNames: [],
      known: [],
      halves: [
        {
          layout: [...Array(count).keys()].map((n) => ({ x: (n % c) * UNIT, y: Math.floor(n / c) * UNIT, w: UNIT, h: UNIT, r: 0 })),
          layers: () => [[...Array(count).keys()].map((n) => key(n < 9 ? 0x1e + n : n === 9 ? 0x27 : 0x04 + ((n - 10) % 26)))],
          letterRows: [[], [], []],
          rows: Array(r).fill(c),
        },
      ],
    }))
  })
}

/** The most keys a pad has; above that a grid is not a pad any more. */
const PAD_KEYS = 24

/**
 * What a keyboard with these many keys most likely is, the likeliest first:
 * `counts` has one number for a keyboard in one piece and one per half for a
 * split. Empty when nothing usual has that many keys.
 */
export function suggestions(counts: number[]): Suggestion[] {
  if (counts.length === 2) return splitSuggestions(counts[0], counts[1])
  const [count] = counts
  const boards = BOARDS.map(boardSuggestion).filter((board) => board.halves[0].layout.length === count)
  // Two hands on one board; a plain grid across both is offered as a grid already.
  const unibody = count % 2 === 0 && count >= 30 ? handsOf(count / 2).filter((hand) => !hand.flat).map(unibodySuggestion) : []
  const pads = count <= PAD_KEYS ? padSuggestions(count) : []
  return [...boards, ...gridSuggestions(count), ...unibody, ...pads]
}

// --- For a keyboard that is set up already ------------------------------------------

/** A suggestion laid over a keyboard that exists: which of its keys is which of the suggestion's. */
export interface Fitted {
  suggestion: Suggestion
  /** The suggestion's picture, a shape per position of the keyboard; positions that are not keys keep theirs. */
  layout: KeyGeometry[]
  /** What each key does on each layer, by position; nothing for positions that are not keys. */
  layers: (options: SuggestOptions) => (Action | undefined)[][]
  /** The positions of the top, home and bottom letter row. */
  letterRows: number[][]
  /** The same keyboard with its keys in a plain grid: no column lower than the next, nothing turned. Missing where the suggestion is like that already. */
  plain?: KeyGeometry[]
}

/** The keys of a suggestion as one keyboard, a split's right half beside its left as the setup draws them. */
function wholeOf(suggestion: Suggestion, straight = false) {
  const layout: KeyGeometry[] = []
  const starts: number[] = []
  for (const half of suggestion.halves) {
    const shift = layout.length ? Math.round(bounds(layout).w + 2 * UNIT) : 0
    starts.push(layout.length)
    layout.push(...((straight && half.straight) || half.layout).map((shape) => ({ ...shape, x: shape.x + shift })))
  }
  return {
    layout,
    layers: (options: SuggestOptions) => {
      const perHalf = suggestion.halves.map((half) => half.layers(options))
      return perHalf[0].map((_, layer) => perHalf.flatMap((half) => half[layer]))
    },
    letterRows: [0, 1, 2].map((row) => suggestion.halves.flatMap((half, index) => half.letterRows[row].filter((n) => n >= 0).map((n) => starts[index] + n))),
    rows: suggestion.halves.length === 1 ? suggestion.halves[0].rows : undefined,
  }
}

const centre = (key: KeyGeometry) => ({ x: key.x + key.w / 2, y: key.y + key.h / 2 })

/** The keys in reading order, as rows: a key starts a new row when it sits more than half a key lower than the row's first. */
function readingRows(layout: KeyGeometry[], keys: number[]): number[][] {
  const sorted = [...keys].sort((a, b) => centre(layout[a]).y - centre(layout[b]).y)
  const rows: number[][] = []
  for (const pos of sorted) {
    const row = rows[rows.length - 1]
    if (row && centre(layout[pos]).y - centre(layout[row[0]]).y <= UNIT / 2) row.push(pos)
    else rows.push([pos])
  }
  return rows.map((row) => row.sort((a, b) => layout[a].x - layout[b].x))
}

/**
 * The suggestions that fit a keyboard as it is drawn now: `keys` are the
 * positions of its switches. A suggestion fits when the picture is its own
 * (the keyboard was set up from it), or when the keys, read row by row, have
 * its rows; then the first key of the top row is the suggestion's first.
 */
export function fitKeyboard(layout: KeyGeometry[], keys: number[]): Fitted[] {
  const count = keys.length
  if (!count || keys.some((pos) => !hasKey(layout[pos]))) return []
  const here = bounds(keys.map((pos) => layout[pos]))
  const read = readingRows(layout, keys)
  const candidates = [...suggestions([count]), ...(count % 2 === 0 ? suggestions([count / 2, count / 2]) : [])]
  const fitted: Fitted[] = []
  for (const suggestion of candidates) {
    const whole = wholeOf(suggestion)
    const there = bounds(whole.layout)
    /** For each of the suggestion's keys, the keyboard's position. */
    let order: number[] | undefined
    // Its own picture: every key of the suggestion has a key of the keyboard in the same place.
    const free = new Set(keys)
    const same = whole.layout.map((shape) => {
      const at = { x: centre(shape).x - there.x, y: centre(shape).y - there.y }
      const found = [...free].find((pos) => Math.hypot(centre(layout[pos]).x - here.x - at.x, centre(layout[pos]).y - here.y - at.y) < 0.3 * UNIT)
      if (found !== undefined) free.delete(found)
      return found
    })
    if (same.every((pos) => pos !== undefined)) order = same as number[]
    else if (whole.rows && read.map((row) => row.length).join() === whole.rows.join()) order = read.flat()
    if (!order) continue
    const placed = order
    /** A picture of the suggestion's keys, put where the keyboard's picture is now. */
    const onto = (picture: KeyGeometry[]) => {
      const from = bounds(picture)
      const shapes = layout.map((shape) => ({ ...shape }))
      placed.forEach((pos, n) => (shapes[pos] = { ...picture[n], x: picture[n].x - from.x + here.x, y: picture[n].y - from.y + here.y }))
      return shapes
    }
    const shapes = onto(whole.layout)
    fitted.push({
      suggestion,
      layout: shapes,
      layers: (options) =>
        whole.layers(options).map((layer) => {
          const actions: (Action | undefined)[] = Array(layout.length).fill(undefined)
          placed.forEach((pos, n) => (actions[pos] = layer[n]))
          return actions
        }),
      letterRows: whole.letterRows.map((row) => row.map((n) => placed[n])),
      plain: suggestion.halves.some((half) => half.straight) ? onto(wholeOf(suggestion, true).layout) : undefined,
    })
  }
  return fitted
}

/** A suggestion's keys as one picture: its halves side by side. */
export function pictureOf(suggestion: Suggestion): KeyGeometry[] {
  let x = 0
  return suggestion.halves.flatMap((half) => {
    const left = Math.min(...half.layout.map((key) => key.x))
    const right = Math.max(...half.layout.map((key) => key.x + key.w))
    const moved = half.layout.map((key) => ({ ...key, x: key.x - left + x }))
    x += right - left + 150
    return moved
  })
}
