// Key names of other firmware, QMK (`KC_A`, `LT(1, KC_SPC)`) and KMK
// (`KC.A`, `KC.LT(1, KC.SPC)`), read into this configurator's actions. Both
// write a key as a small expression, so one reader serves both: the prefix
// (`KC_`, `KC.`) is dropped and the rest looked up in one table of names.

import { textToSteps } from '../keycodes'
import type { Action, Basic, HoldTapProfile, MacroStep, TapDance } from '../protocol'
import { LIMITS, NO_DANCE } from '../protocol'

// --- Reading an expression ------------------------------------------------------

export type Node =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'name'; name: string; args?: Node[]; kwargs?: Record<string, Node> }
  | { kind: 'or'; parts: Node[] }
  /** Python's `(a, b)`, as KMK's `simple_key_sequence` takes. */
  | { kind: 'tuple'; parts: Node[] }

/** Read one key expression, such as `KC.LT(1, KC.SPC, prefer_hold=False)` or `MT(MOD_LCTL | MOD_LSFT, KC_A)`. */
export function parseKey(text: string): Node {
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|0x[0-9a-f]+|\d+|[A-Za-z_][\w.]*|[(),|=]/gi) ?? []
  let at = 0
  const peek = () => tokens[at]
  const next = () => tokens[at++]
  function primary(): Node {
    const token = next()
    if (token === undefined) throw new Error('unexpected end')
    if (token === '(') {
      const parts = [expr()]
      while (peek() === ',') {
        next()
        if (peek() !== ')') parts.push(expr())
      }
      next()
      return parts.length === 1 && tokens[at - 2] !== ',' ? parts[0] : { kind: 'tuple', parts }
    }
    if (/^["']/.test(token)) return { kind: 'str', value: JSON.parse(token[0] === "'" ? `"${token.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"')}"` : token) }
    if (/^(0x[0-9a-f]+|\d+)$/i.test(token)) return { kind: 'num', value: Number(token) }
    const node: Node = { kind: 'name', name: token }
    if (peek() === '(') {
      next()
      node.args = []
      node.kwargs = {}
      while (peek() !== undefined && peek() !== ')') {
        if (/^[A-Za-z_]\w*$/.test(peek()!) && tokens[at + 1] === '=') {
          const key = next()!
          next()
          node.kwargs[key] = expr()
        } else node.args.push(expr())
        if (peek() === ',') next()
      }
      next()
    }
    return node
  }
  function expr(): Node {
    const parts = [primary()]
    while (peek() === '|') {
      next()
      parts.push(primary())
    }
    return parts.length === 1 ? parts[0] : { kind: 'or', parts }
  }
  return expr()
}

/** Split `a, b(c, d), e` at its top-level commas. */
export function splitTopLevel(text: string, separator = ','): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quote) {
      if (char === '\\') i++
      else if (char === quote) quote = null
    } else if (char === '"' || char === "'") quote = char
    else if ('([{'.includes(char)) depth++
    else if (')]}'.includes(char)) depth--
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts.map((part) => part.trim()).filter((part) => part.length)
}

// --- The names --------------------------------------------------------------------

const KEYS = new Map<string, number>()
const key = (usage: number, ...names: string[]) => names.forEach((name) => KEYS.set(name, usage))
;[...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].forEach((letter, i) => key(0x04 + i, letter))
;[...'1234567890'].forEach((digit, i) => key(0x1e + i, digit, `N${digit}`))
for (let i = 1; i <= 12; i++) key(0x3a + i - 1, `F${i}`)
for (let i = 13; i <= 24; i++) key(0x68 + i - 13, `F${i}`)
key(0x28, 'ENTER', 'ENT')
key(0x29, 'ESCAPE', 'ESC')
key(0x2a, 'BACKSPACE', 'BSPACE', 'BSPC')
key(0x2b, 'TAB')
key(0x2c, 'SPACE', 'SPC')
key(0x2d, 'MINUS', 'MINS')
key(0x2e, 'EQUAL', 'EQL')
key(0x2f, 'LEFT_BRACKET', 'LBRACKET', 'LBRC')
key(0x30, 'RIGHT_BRACKET', 'RBRACKET', 'RBRC')
key(0x31, 'BACKSLASH', 'BSLASH', 'BSLS')
key(0x32, 'NONUS_HASH', 'NUHS')
key(0x33, 'SEMICOLON', 'SCOLON', 'SCLN')
key(0x34, 'QUOTE', 'QUOT')
key(0x35, 'GRAVE', 'GRV', 'ZKHK')
key(0x36, 'COMMA', 'COMM')
key(0x37, 'DOT')
key(0x38, 'SLASH', 'SLSH')
key(0x39, 'CAPS_LOCK', 'CAPSLOCK', 'CAPS', 'CLCK')
key(0x46, 'PRINT_SCREEN', 'PSCREEN', 'PSCR')
key(0x47, 'SCROLL_LOCK', 'SCROLLLOCK', 'SCRL', 'SLCK')
key(0x48, 'PAUSE', 'PAUS', 'BRK')
key(0x49, 'INSERT', 'INS')
key(0x4a, 'HOME')
key(0x4b, 'PAGE_UP', 'PGUP')
key(0x4c, 'DELETE', 'DEL')
key(0x4d, 'END')
key(0x4e, 'PAGE_DOWN', 'PGDOWN', 'PGDN')
key(0x4f, 'RIGHT', 'RGHT')
key(0x50, 'LEFT')
key(0x51, 'DOWN')
key(0x52, 'UP')
key(0x53, 'NUM_LOCK', 'NUMLOCK', 'NUM', 'NLCK')
key(0x54, 'KP_SLASH', 'PSLS')
key(0x55, 'KP_ASTERISK', 'PAST')
key(0x56, 'KP_MINUS', 'PMNS')
key(0x57, 'KP_PLUS', 'PPLS')
key(0x58, 'KP_ENTER', 'PENT')
;[...'1234567890'].forEach((digit, i) => key(0x59 + i, `KP_${digit}`, `P${digit}`))
key(0x63, 'KP_DOT', 'PDOT')
key(0x64, 'NONUS_BACKSLASH', 'NONUS_BSLASH', 'NUBS')
key(0x65, 'APPLICATION', 'APP')
key(0x67, 'KP_EQUAL', 'PEQL')
key(0x85, 'KP_COMMA', 'PCMM')
key(0x87, 'INTERNATIONAL_1', 'INT1', 'RO')
key(0x88, 'INTERNATIONAL_2', 'INT2', 'KANA')
key(0x89, 'INTERNATIONAL_3', 'INT3', 'JYEN')
key(0x8a, 'INTERNATIONAL_4', 'INT4', 'HENK')
key(0x8b, 'INTERNATIONAL_5', 'INT5', 'MHEN')
key(0x90, 'LANGUAGE_1', 'LANG1', 'LNG1', 'HAEN')
key(0x91, 'LANGUAGE_2', 'LANG2', 'LNG2', 'HANJ')
key(0xe0, 'LEFT_CTRL', 'LCTRL', 'LCTL')
key(0xe1, 'LEFT_SHIFT', 'LSHIFT', 'LSFT')
key(0xe2, 'LEFT_ALT', 'LALT', 'LOPT')
key(0xe3, 'LEFT_GUI', 'LGUI', 'LCMD', 'LWIN')
key(0xe4, 'RIGHT_CTRL', 'RCTRL', 'RCTL')
key(0xe5, 'RIGHT_SHIFT', 'RSHIFT', 'RSFT')
key(0xe6, 'RIGHT_ALT', 'RALT', 'ROPT', 'ALGR')
key(0xe7, 'RIGHT_GUI', 'RGUI', 'RCMD', 'RWIN')

/** Symbols typed with Shift, as their own names. */
const SHIFTED = new Map<string, number>()
const shifted = (usage: number, ...names: string[]) => names.forEach((name) => SHIFTED.set(name, usage))
shifted(0x35, 'TILDE', 'TILD')
shifted(0x1e, 'EXCLAIM', 'EXLM')
shifted(0x1f, 'AT')
shifted(0x20, 'HASH')
shifted(0x21, 'DOLLAR', 'DLR')
shifted(0x22, 'PERCENT', 'PERC')
shifted(0x23, 'CIRCUMFLEX', 'CIRC')
shifted(0x24, 'AMPERSAND', 'AMPR')
shifted(0x25, 'ASTERISK', 'ASTR')
shifted(0x26, 'LEFT_PAREN', 'LPRN')
shifted(0x27, 'RIGHT_PAREN', 'RPRN')
shifted(0x2d, 'UNDERSCORE', 'UNDS')
shifted(0x2e, 'PLUS')
shifted(0x2f, 'LEFT_CURLY_BRACE', 'LCBR')
shifted(0x30, 'RIGHT_CURLY_BRACE', 'RCBR')
shifted(0x31, 'PIPE')
shifted(0x33, 'COLON', 'COLN')
shifted(0x34, 'DOUBLE_QUOTE', 'DQUO', 'DQT')
shifted(0x36, 'LEFT_ANGLE_BRACKET', 'LABK', 'LT')
shifted(0x37, 'RIGHT_ANGLE_BRACKET', 'RABK', 'GT')
shifted(0x38, 'QUESTION', 'QUES')

/** Media and application keys, by their consumer-page usage. */
const CONSUMER = new Map<string, number>()
const consumer = (usage: number, ...names: string[]) => names.forEach((name) => CONSUMER.set(name, usage))
consumer(0xe2, 'AUDIO_MUTE', 'MUTE', 'KB_MUTE')
consumer(0xe9, 'AUDIO_VOL_UP', 'VOLU', 'KB_VOLUME_UP')
consumer(0xea, 'AUDIO_VOL_DOWN', 'VOLD', 'KB_VOLUME_DOWN')
consumer(0xb5, 'MEDIA_NEXT_TRACK', 'MNXT')
consumer(0xb6, 'MEDIA_PREV_TRACK', 'MPRV')
consumer(0xb7, 'MEDIA_STOP', 'MSTP')
consumer(0xcd, 'MEDIA_PLAY_PAUSE', 'MPLY')
consumer(0xb3, 'MEDIA_FAST_FORWARD', 'MFFD')
consumer(0xb4, 'MEDIA_REWIND', 'MRWD')
consumer(0xcc, 'MEDIA_EJECT', 'EJCT')
consumer(0x183, 'MEDIA_SELECT', 'MSEL')
consumer(0x6f, 'BRIGHTNESS_UP', 'BRIU', 'BRIGHTNESS_INC')
consumer(0x70, 'BRIGHTNESS_DOWN', 'BRID', 'BRIGHTNESS_DEC')
consumer(0x192, 'CALCULATOR', 'CALC')
consumer(0x18a, 'MAIL')
consumer(0x194, 'MY_COMPUTER', 'MYCM')
consumer(0x221, 'WWW_SEARCH', 'WSCH')
consumer(0x223, 'WWW_HOME', 'WHOM')
consumer(0x224, 'WWW_BACK', 'WBAK')
consumer(0x225, 'WWW_FORWARD', 'WFWD')
consumer(0x226, 'WWW_STOP', 'WSTP')
consumer(0x227, 'WWW_REFRESH', 'WREF')
consumer(0x22a, 'WWW_FAVORITES', 'WFAV')
consumer(0x29f, 'MISSION_CONTROL', 'MCTL')
consumer(0x2a0, 'LAUNCHPAD', 'LPAD')

const OTHER = new Map<string, Basic>()
const other = (basic: Basic, ...names: string[]) => names.forEach((name) => OTHER.set(name, basic))
other({ MouseButtons: 0x01 }, 'MS_BTN1', 'BTN1', 'MB_LMB')
other({ MouseButtons: 0x02 }, 'MS_BTN2', 'BTN2', 'MB_RMB')
other({ MouseButtons: 0x04 }, 'MS_BTN3', 'BTN3', 'MB_MMB')
other({ MouseButtons: 0x08 }, 'MS_BTN4', 'BTN4', 'MB_BTN4')
other({ MouseButtons: 0x10 }, 'MS_BTN5', 'BTN5', 'MB_BTN5')
other({ MouseMove: 'Up' }, 'MS_UP', 'MS_U')
other({ MouseMove: 'Down' }, 'MS_DOWN', 'MS_DN', 'MS_D')
other({ MouseMove: 'Left' }, 'MS_LEFT', 'MS_LT', 'MS_L')
other({ MouseMove: 'Right' }, 'MS_RIGHT', 'MS_RT', 'MS_R')
other({ MouseWheel: 'Up' }, 'MS_WH_UP', 'WH_U', 'MS_WHLU', 'MW_UP')
other({ MouseWheel: 'Down' }, 'MS_WH_DOWN', 'WH_D', 'MS_WHLD', 'MW_DOWN', 'MW_DN')
other({ MouseWheel: 'Left' }, 'MS_WH_LEFT', 'WH_L', 'MS_WHLL', 'MW_LEFT', 'MW_LT')
other({ MouseWheel: 'Right' }, 'MS_WH_RIGHT', 'WH_R', 'MS_WHLR', 'MW_RIGHT', 'MW_RT')

const CTRL = 0x01
const SHIFT = 0x02
const ALT = 0x04
const GUI = 0x08
const RIGHT = (mods: number) => mods << 4

/** Wrappers that hold modifiers with a key: `LCTL(KC_C)`, `KC.LSFT(KC.N1)`. */
const MOD_WRAPPERS = new Map<string, number>()
const wrapper = (mods: number, ...names: string[]) => names.forEach((name) => MOD_WRAPPERS.set(name, mods))
wrapper(CTRL, 'LCTL', 'LCTRL', 'C', 'LEFT_CTRL')
wrapper(SHIFT, 'LSFT', 'LSHIFT', 'S', 'LEFT_SHIFT')
wrapper(ALT, 'LALT', 'A', 'LOPT', 'LEFT_ALT')
wrapper(GUI, 'LGUI', 'G', 'LCMD', 'LWIN', 'LEFT_GUI')
wrapper(RIGHT(CTRL), 'RCTL', 'RCTRL', 'RIGHT_CTRL')
wrapper(RIGHT(SHIFT), 'RSFT', 'RSHIFT', 'RIGHT_SHIFT')
wrapper(RIGHT(ALT), 'RALT', 'ROPT', 'ALGR', 'RIGHT_ALT')
wrapper(RIGHT(GUI), 'RGUI', 'RCMD', 'RWIN', 'RIGHT_GUI')
wrapper(CTRL | SHIFT, 'C_S', 'LCS')
wrapper(CTRL | ALT, 'LCA')
wrapper(SHIFT | ALT, 'LSA')
wrapper(ALT | GUI, 'LAG')
wrapper(CTRL | GUI, 'LCG')
wrapper(SHIFT | GUI, 'SGUI', 'SCMD', 'SWIN', 'LSG')
wrapper(CTRL | ALT | GUI, 'LCAG')
wrapper(CTRL | SHIFT | ALT, 'MEH')
wrapper(CTRL | SHIFT | ALT | GUI, 'HYPR', 'HYPER')

/** QMK's mod-taps: `LCTL_T(KC_A)` is Control held, A tapped. */
const MOD_TAPS = new Map<string, number>()
for (const [name, mods] of MOD_WRAPPERS) if (name.length > 1) MOD_TAPS.set(`${name}_T`, mods)
for (const [name, mods] of [['CTL', CTRL], ['SFT', SHIFT], ['ALT', ALT], ['OPT', ALT], ['GUI', GUI], ['CMD', GUI], ['WIN', GUI], ['ALL', CTRL | SHIFT | ALT | GUI]] as const) MOD_TAPS.set(`${name}_T`, mods)

/** QMK's `MOD_LCTL` and friends, as used in `MT()` and `OSM()`. */
const MOD_BITS = new Map<string, number>([
  ['MOD_LCTL', CTRL], ['MOD_LSFT', SHIFT], ['MOD_LALT', ALT], ['MOD_LGUI', GUI],
  ['MOD_RCTL', RIGHT(CTRL)], ['MOD_RSFT', RIGHT(SHIFT)], ['MOD_RALT', RIGHT(ALT)], ['MOD_RGUI', RIGHT(GUI)],
  ['MOD_MEH', CTRL | SHIFT | ALT], ['MOD_HYPR', CTRL | SHIFT | ALT | GUI],
])

// --- From a name to an action -----------------------------------------------------

/** What a whole import collects besides the layers: macros, hold-tap timings and what could not be carried over. */
export class KeyReader {
  readonly macros: MacroStep[][] = []
  readonly macroNames: string[] = []
  readonly profiles: HoldTapProfile[]
  private readonly skipped = new Map<string, number>()
  /** Keys a keymap names that stand for a macro: QMK's custom keycodes. */
  private readonly namedMacros = new Map<string, number>()
  /** The file's numbered macros (`M0`, `QK_MACRO_1`): which of these each one became. */
  private readonly numberedMacros = new Map<number, number>()
  readonly tapDances: TapDance[] = []
  /** The file's numbered tap dances (`TD(0)`): which of these each one became. */
  private readonly numberedDances = new Map<number, number>()
  readonly notes: string[] = []

  /**
   * `layerOf` turns a layer as written (a number, or a name like `_LOWER`) into its index.
   * `holdTap` is how the firmware decides between hold and tap by default.
   */
  constructor(
    private readonly prefix: 'qmk' | 'kmk',
    private readonly layerOf: (node: Node) => number | undefined,
    holdTap: HoldTapProfile,
    /** QMK `#define`s and the like: a name that stands for another expression. */
    private readonly aliases: Map<string, string> = new Map(),
  ) {
    this.profiles = [holdTap]
  }

  /** Read one key as written in the file. */
  action(text: string | undefined | null): Action {
    if (text === undefined || text === null || text.trim() === '') return 'Transparent'
    try {
      return this.fromNode(parseKey(text))
    } catch {
      return this.skip(text)
    }
  }

  /** The kinds of keys that were left empty, for the person importing. */
  summary(): string[] {
    const skipped = [...this.skipped.entries()].sort((a, b) => b[1] - a[1])
    if (!skipped.length) return this.notes
    const shown = skipped.slice(0, 8).map(([name, count]) => (count > 1 ? `${name} (${count}×)` : name))
    const more = skipped.length > 8 ? `, and ${skipped.length - 8} more` : ''
    return [...this.notes, `Left empty, as this firmware has no such key: ${shown.join(', ')}${more}.`]
  }

  note(text: string) {
    if (!this.notes.includes(text)) this.notes.push(text)
  }

  private skip(name: string): Action {
    const short = name.length > 40 ? `${name.slice(0, 37)}…` : name
    this.skipped.set(short, (this.skipped.get(short) ?? 0) + 1)
    return { Basic: 'None' }
  }

  /** A name without its `KC_` or `KC.` prefix, and with `#define`s followed. */
  private resolve(node: Node, depth = 0): Node {
    if (node.kind !== 'name' || node.args || depth > 8) return node
    const alias = this.aliases.get(node.name)
    return alias === undefined ? node : this.resolve(parseKey(alias), depth + 1)
  }

  private bare(name: string): string {
    return name.replace(/^KC\.|^KC_|^QK_/, '').toUpperCase()
  }

  private fromNode(raw: Node): Action {
    const node = this.resolve(raw)
    if (node.kind === 'name' && !node.args) {
      const name = this.bare(node.name)
      if (['TRNS', 'TRANSPARENT', '_______', '___', 'TRANS'].includes(name) || node.name === '_______') return 'Transparent'
    }
    // KMK's `KC.TD(KC.ESC, KC.CAPS, …, tap_time=200)`: the keys for one tap, two, and on; a hold-tap among them also holds.
    if (node.kind === 'name' && this.bare(node.name) === 'TD' && this.prefix === 'kmk' && node.args?.length) {
      const steps = node.args.slice(0, 4).map((arg) => this.fromNode(arg))
      const part = (action: Action, hold: boolean): Basic =>
        typeof action !== 'object' || 'TapDance' in action ? 'None' : 'Basic' in action ? (hold ? 'None' : action.Basic) : action.HoldTap[hold ? 'hold' : 'tap']
      const four = (hold: boolean) => [0, 1, 2, 3].map((at) => (steps[at] ? part(steps[at], hold) : 'None')) as TapDance['taps']
      if (node.args.length > 4) this.note('Tap dances keep their first four taps.')
      const time = node.kwargs?.tap_time
      const term = time?.kind === 'num' && time.value > 0 ? Math.min(time.value, 0xffff) : NO_DANCE.tapping_term_ms
      return this.addDance({ taps: four(false), holds: four(true), tapping_term_ms: term }) ?? this.skip(this.text(raw))
    }
    if (node.kind === 'name' && this.bare(node.name) === 'TD' && node.args?.length === 1) {
      // A number, or a name from the keymap's enum, like a layer's.
      const number = this.layerOf(this.resolve(node.args[0]))
      const index = number === undefined ? undefined : this.numberedDances.get(number)
      return index === undefined ? this.skip(this.text(raw)) : { TapDance: index }
    }
    const held = this.holdTapOf(node)
    if (held !== null) return held ?? this.skip(this.text(raw))
    const basic = this.basic(node)
    return basic === undefined ? this.skip(this.text(raw)) : { Basic: basic }
  }

  private text(node: Node): string {
    if (node.kind === 'num') return node.value > 0xff ? `0x${node.value.toString(16)}` : String(node.value)
    if (node.kind === 'str') return JSON.stringify(node.value)
    if (node.kind === 'or') return node.parts.map((part) => this.text(part)).join(' | ')
    if (node.kind === 'tuple') return `(${node.parts.map((part) => this.text(part)).join(', ')})`
    return node.args ? `${node.name}(…)` : node.name
  }

  /** Modifier bits from `MOD_LCTL | MOD_LSFT`, or from a modifier key such as `KC.LSFT`. */
  private mods(raw: Node): number | undefined {
    const node = this.resolve(raw)
    if (node.kind === 'num') return node.value
    if (node.kind === 'or') {
      let bits = 0
      for (const part of node.parts) {
        const more = this.mods(part)
        if (more === undefined) return undefined
        bits |= more
      }
      return bits
    }
    if (node.kind !== 'name') return undefined
    if (MOD_BITS.has(node.name)) return MOD_BITS.get(node.name)
    const usage = KEYS.get(this.bare(node.name))
    if (usage !== undefined && usage >= 0xe0 && usage <= 0xe7) return 1 << (usage - 0xe0)
    if (node.args?.length === 1 && MOD_WRAPPERS.has(this.bare(node.name))) {
      const inner = this.mods(node.args[0])
      return inner === undefined ? undefined : inner | MOD_WRAPPERS.get(this.bare(node.name))!
    }
    return undefined
  }

  private layer(node: Node | undefined): number | undefined {
    return node ? this.layerOf(this.resolve(node)) : undefined
  }

  /** The tap side of a hold-tap: a plain key, or a key with modifiers. */
  private tapOf(node: Node | undefined): Basic | undefined {
    return node && this.basic(node)
  }

  /** The hold-tap timing for a key that sets its own (KMK's `tap_time=`, `prefer_hold=`). */
  private profileFor(kwargs: Record<string, Node> | undefined): number {
    const base = this.profiles[0]
    const time = kwargs?.tap_time?.kind === 'num' ? kwargs.tap_time.value : base.tapping_term_ms
    const preferHold = kwargs?.prefer_hold?.kind === 'name' ? kwargs.prefer_hold.name === 'True' : undefined
    const flavor = preferHold === undefined ? base.flavor : preferHold ? 'HoldPreferred' : 'TapPreferred'
    const wanted: HoldTapProfile = { ...base, tapping_term_ms: time, flavor }
    const found = this.profiles.findIndex((p) => p.flavor === wanted.flavor && p.tapping_term_ms === wanted.tapping_term_ms)
    if (found >= 0) return found
    if (this.profiles.length >= LIMITS.holdTapProfiles) {
      this.note(`Only ${LIMITS.holdTapProfiles} different hold-tap timings fit; the others use the first one.`)
      return 0
    }
    this.profiles.push(wanted)
    return this.profiles.length - 1
  }

  private holdTap(hold: Basic | undefined, tap: Basic | undefined, kwargs?: Record<string, Node>): Action | undefined {
    if (hold === undefined || tap === undefined) return undefined
    return { HoldTap: { hold, tap, profile: this.profileFor(kwargs) } }
  }

  /**
   * A key that does one thing when held and another when tapped: `LT`, `MT`,
   * `TT`, QMK's mod-taps such as `LCTL_T` and KMK's `HT`. Null for any other
   * key; undefined for one of these that cannot be read.
   */
  private holdTapOf(node: Node): Action | undefined | null {
    if (node.kind !== 'name' || !node.args) return null
    const name = this.bare(node.name)
    const args = node.args
    switch (name) {
      case 'TT': {
        // Held: the layer while held; tapped: the layer stays on.
        const layer = this.layer(args[0])
        return layer === undefined ? undefined : this.holdTap({ MomentaryLayer: layer }, { ToggleLayer: layer }, node.kwargs)
      }
      case 'LT': {
        const layer = this.layer(args[0])
        return layer === undefined ? undefined : this.holdTap({ MomentaryLayer: layer }, this.tapOf(args[1]), node.kwargs)
      }
      case 'MT': {
        const mods = this.mods(args[0])
        return mods === undefined ? undefined : this.holdTap({ Mods: mods }, this.tapOf(args[1]), node.kwargs)
      }
      case 'HT': {
        // KMK: tap first, then hold.
        const holdNode = args[1] && this.resolve(args[1])
        const mods = holdNode && this.mods(holdNode)
        const hold = mods !== undefined ? { Mods: mods } : holdNode && this.tapOf(holdNode)
        return this.holdTap(hold, this.tapOf(args[0]), node.kwargs)
      }
    }
    if (MOD_TAPS.has(name) && args.length === 1) return this.holdTap({ Mods: MOD_TAPS.get(name)! }, this.tapOf(args[0]), node.kwargs)
    return null
  }

  /** A key as one of this firmware's own, for anything but a hold-tap. */
  private basic(raw: Node): Basic | undefined {
    const node = this.resolve(raw)
    // A number above 0xff is one of QMK's own codes (Vial writes those it has no name for so), not a key.
    if (node.kind === 'num') return node.value <= 0xff ? { Key: node.value } : undefined
    if (node.kind !== 'name') return undefined
    const name = this.bare(node.name)
    const args = node.args ?? []
    if (!node.args) {
      if (['NO', 'XXXXXXX', 'NONE'].includes(name) || node.name === 'XXXXXXX') return 'None'
      if (KEYS.has(name)) return { Key: KEYS.get(name)! }
      if (SHIFTED.has(name)) return { ModKey: { mods: SHIFT, key: SHIFTED.get(name)! } }
      if (CONSUMER.has(name)) return { Consumer: CONSUMER.get(name)! }
      if (OTHER.has(name)) return OTHER.get(name)
      if (this.namedMacros.has(node.name)) return { Macro: this.namedMacros.get(node.name)! }
      // QMK's `QK_MACRO_0`, `MACRO_0`, `M0`: the file's macros, read beforehand.
      const macro = /^(?:MACRO_?|M)(\d+)$/.exec(name)
      const index = macro && this.prefix === 'qmk' ? this.numberedMacros.get(Number(macro[1])) : undefined
      if (index !== undefined) return { Macro: index }
      return undefined
    }
    switch (name) {
      case 'MO':
        return this.withLayer(args[0], (layer) => ({ MomentaryLayer: layer }))
      case 'TG':
        return this.withLayer(args[0], (layer) => ({ ToggleLayer: layer }))
      case 'TO':
        return this.withLayer(args[0], (layer) => ({ ToLayer: layer }))
      case 'DF':
        this.note('Default-layer keys (DF) became keys that switch to that layer.')
        return this.withLayer(args[0], (layer) => ({ ToLayer: layer }))
      case 'OSL':
        return this.withLayer(args[0], (layer) => ({ OneShotLayer: layer }))
      case 'OSM': {
        const mods = this.mods(args[0])
        return mods === undefined ? undefined : { OneShotMods: mods }
      }
      case 'OS':
      case 'STICKY': {
        // KMK: a one-shot modifier, layer or key.
        const inner = args[0] && this.resolve(args[0])
        const mods = inner && this.mods(inner)
        if (mods !== undefined) return { OneShotMods: mods }
        const basic = inner && this.basic(inner)
        if (basic && typeof basic === 'object' && 'MomentaryLayer' in basic) return { OneShotLayer: basic.MomentaryLayer }
        if (basic && typeof basic === 'object' && 'Key' in basic) return { OneShotKey: basic.Key }
        return undefined
      }
      case 'LM':
        this.note('Layer-with-modifier keys (LM) became plain layer keys.')
        return this.withLayer(args[0], (layer) => ({ MomentaryLayer: layer }))
      case 'MACRO':
      // KMK before its Macros module: send_string("text") and simple_key_sequence((KC.A, …)).
      case 'SEND_STRING':
      case 'SIMPLE_KEY_SEQUENCE':
        return this.kmkMacro(args)
    }
    if (MOD_WRAPPERS.has(name) && args.length === 1) {
      const inner = this.basic(args[0])
      const mods = MOD_WRAPPERS.get(name)!
      if (inner === 'None' || inner === undefined) return inner === 'None' ? { Mods: mods } : undefined
      if (typeof inner === 'object' && 'Key' in inner) return { ModKey: { mods, key: inner.Key } }
      if (typeof inner === 'object' && 'ModKey' in inner) return { ModKey: { mods: mods | inner.ModKey.mods, key: inner.ModKey.key } }
      return undefined
    }
    return undefined
  }

  private withLayer(node: Node | undefined, make: (layer: number) => Basic): Basic | undefined {
    const layer = this.layer(node)
    return layer === undefined ? undefined : make(layer)
  }

  /** A name in the keymap that types macro `steps`, like a QMK custom keycode handled in process_record_user. */
  /** The file's macro number `number` (`M0`, `QK_MACRO_0`): two the same become one here. */
  numberMacro(number: number, steps: MacroStep[], name = `Macro ${number}`) {
    const index = this.addMacro(steps, name)
    if (index !== undefined) this.numberedMacros.set(number, index)
  }

  /**
   * The file's tap dance number `number`: what one to four taps do and what
   * holding does after none to three, each a key as written; empty for nothing.
   */
  numberDance(number: number, dance: { taps: string[]; holds: string[]; term?: number }) {
    const slot = (text: string | undefined): Basic => {
      if (!text) return 'None'
      const action = this.action(text)
      if (action === 'Transparent' || 'TapDance' in action) return 'None'
      return 'Basic' in action ? action.Basic : action.HoldTap.tap
    }
    const four = (texts: string[]) => [0, 1, 2, 3].map((at) => slot(texts[at])) as TapDance['taps']
    const term = dance.term && dance.term > 0 ? Math.min(dance.term, 0xffff) : NO_DANCE.tapping_term_ms
    const index = this.addDance({ taps: four(dance.taps), holds: four(dance.holds), tapping_term_ms: term })
    if (index) this.numberedDances.set(number, index.TapDance)
  }

  /** Add a tap dance; the key that has it, or undefined when no more fit. Two the same become one. */
  private addDance(dance: TapDance): { TapDance: number } | undefined {
    const same = this.tapDances.findIndex((each) => JSON.stringify(each) === JSON.stringify(dance))
    if (same >= 0) return { TapDance: same }
    if (this.tapDances.length >= LIMITS.tapDances) {
      this.note(`Only ${LIMITS.tapDances} tap dances fit; the others were left out.`)
      return undefined
    }
    this.tapDances.push(dance)
    return { TapDance: this.tapDances.length - 1 }
  }

  nameMacro(name: string, steps: MacroStep[]) {
    const index = this.addMacro(steps, name)
    if (index !== undefined) this.namedMacros.set(name, index)
  }

  /** Add a macro; its number, or undefined when no more fit. */
  addMacro(steps: MacroStep[], name = ''): number | undefined {
    const same = this.macros.findIndex((each) => JSON.stringify(each) === JSON.stringify(steps))
    if (same >= 0) return same
    if (this.macros.length >= LIMITS.macros) {
      this.note(`Only ${LIMITS.macros} macros fit; the others were left out.`)
      return undefined
    }
    this.macros.push(steps.slice(0, LIMITS.macroSteps))
    this.macroNames.push(name)
    return this.macros.length - 1
  }

  /** KMK's `KC.MACRO("text")` or `KC.MACRO(Tap(KC.A), Press(KC.LCTL), Delay(100), …)`. */
  private kmkMacro(args: Node[]): Basic | undefined {
    const steps: MacroStep[] = []
    for (const arg of args) {
      const more = this.macroSteps(arg)
      if (!more) return undefined
      steps.push(...more)
    }
    const index = this.addMacro(steps)
    return index === undefined ? undefined : { Macro: index }
  }

  /** Steps for one part of a macro: text, a key, or `Tap`/`Press`/`Release`/`Delay` of KMK. */
  macroSteps(raw: Node): MacroStep[] | undefined {
    const node = this.resolve(raw)
    if (node.kind === 'str') return textToSteps(node.value)
    if (node.kind === 'tuple') {
      const steps: MacroStep[] = []
      for (const part of node.parts) {
        const more = this.macroSteps(part)
        if (!more) return undefined
        steps.push(...more)
      }
      return steps
    }
    if (node.kind !== 'name') return undefined
    const kind = node.name.replace(/^.*\./, '')
    if ((kind === 'Delay' || kind === 'MACRO_SLEEP_MS') && node.args?.[0]?.kind === 'num') return [{ DelayMs: node.args[0].value }]
    if (['Tap', 'Press', 'Release'].includes(kind) && node.args?.[0]) {
      const keys = this.macroKeys(node.args[0])
      if (!keys) return undefined
      if (kind === 'Press') return keys.map((usage) => ({ Press: usage }))
      if (kind === 'Release') return keys.map((usage) => ({ Release: usage }))
      return tapAll(keys)
    }
    const keys = this.macroKeys(node)
    return keys && tapAll(keys)
  }

  /** The key codes a macro step presses: its modifiers first, then its key. */
  macroKeys(raw: Node): number[] | undefined {
    const basic = this.basic(raw)
    if (!basic || typeof basic !== 'object') return undefined
    if ('Key' in basic) return [basic.Key]
    if ('ModKey' in basic) return [...modUsages(basic.ModKey.mods), basic.ModKey.key]
    if ('Mods' in basic) return modUsages(basic.Mods)
    return undefined
  }
}

const modUsages = (mods: number) => [...Array(8).keys()].filter((bit) => mods & (1 << bit)).map((bit) => 0xe0 + bit)

/** Press every key, the last one tapped, then let go of the others. */
function tapAll(keys: number[]): MacroStep[] {
  const held = keys.slice(0, -1)
  return [...held.map((usage) => ({ Press: usage })), { Tap: keys[keys.length - 1] }, ...held.reverse().map((usage) => ({ Release: usage }))]
}
