import { describe, expect, it } from 'vitest'
import { inferWiring, type KeySignature } from '../../src/lib/infer'
import data from '../../src/lib/keyboards.json'
import { shapeOf } from '../../src/lib/suggest'
import { BOARDS } from '../../src/lib/boards'
import { applyKnownMatch, KNOWN, knownKeys, knownPicture, matchKnown, swapConfirmedMatch, type KnownKeyboard } from '../../src/lib/known'

const { controllers } = data as unknown as { controllers: { socket: string; names: string[]; pins: Record<string, number> }[] }
/** The chip pin at each place of the socket, on a controller of QMK's converters. */
const controller = (name: string, socket = 'promicro') => controllers.find((each) => each.socket === socket && each.names.includes(name))!.pins
/** The chip pin at each place of the socket, on a board of the app's. */
function boardPins(id: string): Record<string, number> {
  const board = BOARDS.find((each) => each.id === id)!
  const pins: Record<string, number> = {}
  for (const [edge, pads] of [['L', board.left], ['R', board.right], ['B', board.bottom ?? []]] as const) {
    pads.forEach((pad, at) => pad.pin !== undefined && (pins[`${edge}${at + 1}`] = pad.pin))
  }
  return pins
}
const ELITE_PI = controller('rp2040_ce')

/** A pin by its name: a place in a socket, with an Elite-Pi, an RP2040-Zero, a Pico or a XIAO RP2040 in it; without one, GPn or an nRF52840's Pp.nn (32 pins a port). */
function chipPin(keyboard: KnownKeyboard, name: string): number {
  if (keyboard.socket === 'promicro') return ELITE_PI[name]
  if (keyboard.socket === 'elite_c') return controller('rp2040_ce', 'elite_c')[name]
  if (keyboard.socket === 'zero') return boardPins('rp2040-zero')[name]
  if (keyboard.socket === 'pico') return boardPins('pico')[name]
  if (keyboard.socket === 'xiao') return boardPins('xiao-rp2040')[name]
  const nrf = /^P(\d)\.(\d+)$/.exec(name)
  return nrf ? Number(nrf[1]) * 32 + Number(nrf[2]) : Number(name.replace('GP', ''))
}
/** A keyboard's keys with another controller in its socket: `pins` is the chip pin at each place. */
const pressedOn = (keyboard: KnownKeyboard, pins: Record<string, number>) =>
  keyboard.halves.map((half) => {
    const rowsDriven = half.diodes !== 'Row2Col'
    return half.rows.flat().map((names): KeySignature => {
      const [a, b] = names.map((name) => pins[name])
      return { kind: 'link', driven: rowsDriven ? a : b, sensed: rowsDriven ? b : a, diode: true }
    })
  })

const byId = (id: string) => KNOWN.find((keyboard) => keyboard.id === id)!

/** The keys of a known keyboard as the wizard finds them, half by half, row by row: on an RP2040, or on its own chip. */
function pressed(keyboard: KnownKeyboard, leave: (pins: string[]) => boolean = () => false): KeySignature[][] {
  return keyboard.halves.map((half) => {
    const rowsDriven = half.diodes !== 'Row2Col'
    return half.rows.flat().flatMap((pins): KeySignature[] => {
      if (leave(pins)) return []
      const [a, b] = pins.map((name) => chipPin(keyboard, name))
      return [b === undefined ? { kind: 'ground', pin: a } : { kind: 'link', driven: rowsDriven ? a : b, sensed: rowsDriven ? b : a, diode: true }]
    })
  })
}
const names = (keys: KeySignature[][], mcu: 'Rp2040' | 'Nrf52840' = 'Rp2040') => matchKnown(keys, mcu).map((match) => [match.keyboard.id, match.missing])

/** The matches among these keyboards, leaving out others that happen to be wired alike. */
const among = (ids: string[], found: (string | number)[][]) => found.filter(([id]) => ids.includes(id as string))

describe('matchKnown', () => {
  it('finds every keyboard from its own keys, first or with others wired just like it', () => {
    for (const keyboard of KNOWN) {
      const keys = pressed(keyboard)
      const mcu = keyboard.halves[0].rows[0][0][0].startsWith('P') ? 'Nrf52840' : 'Rp2040'
      const [best, ...rest] = matchKnown(keys, mcu)
      const tied = [best, ...rest.filter((each) => each.missing === best.missing)].map((each) => each.keyboard.id)
      expect(tied, keyboard.id).toContain(keyboard.id)
    }
  })

  it('finds each keyboard from its own keys', () => {
    for (const id of ['lily58/rev1', 'sofle/rev1', 'silakka54', 'cheapino', 'cheapino2', 'ferris/sweep', 'crkbd/rev1:split_3x6_3', 'crkbd/rev4_1/standard:split_3x6_3_ex2']) {
      expect(names(pressed(byId(id)))[0], id).toEqual([id, 0])
    }
  })

  it('finds a duplex keyboard (Cheapino v1 and v2) and infers valid wiring from knownKeys', () => {
    for (const id of ['cheapino', 'cheapino2']) {
      const all = pressed(byId(id))
      const some = [all[0].slice(0, 3)]
      const [match] = matchKnown(some, 'Rp2040')
      expect(match).toMatchObject({ keyboard: { id }, settled: true, missing: 33 })
      const keys = knownKeys(match, some)
      expect(keys).toEqual(all)
      const inferred = inferWiring(keys![0], 4)
      expect(inferred.ok, id).toBe(true)
    }
  })

  it('tells a Sofle from a Lily58 by its outer thumb key', () => {
    const both = ['sofle/rev1', 'lily58/rev1']
    expect(among(both, names(pressed(byId('sofle/rev1'))))).toEqual([['sofle/rev1', 0]])
    // Before the thumb row, both match; once row 5 starts, Lily58's first thumb key diverges from Sofle's.
    const [lilyLeft] = pressed(byId('lily58/rev1'))
    expect(among(both, names([lilyLeft.slice(0, 24), []]))).toEqual([
      ['lily58/rev1', 34],
      ['sofle/rev1', 36],
    ])
    expect(among(both, names([lilyLeft.slice(0, 25), []]))).toEqual([['lily58/rev1', 33]])
  })

  it('offers the larger build of a keyboard too when the smaller is a prefix of it', () => {
    expect(among(['keebio/nyquist/rev5:ortho_4x12', 'keebio/nyquist/rev5:ortho_5x12'], names(pressed(byId('keebio/nyquist/rev5:ortho_4x12'))))).toEqual([
      ['keebio/nyquist/rev5:ortho_4x12', 0],
      ['keebio/nyquist/rev5:ortho_5x12', 12],
    ])
  })

  it('does not match when the diodes point the other way round', () => {
    const flip = (key: KeySignature): KeySignature => (key.kind === 'link' ? { ...key, driven: key.sensed, sensed: key.driven } : key)
    const [left, right] = pressed(byId('lily58/rev1'))
    expect(names([left, right.map(flip)])).toEqual([])
    const [sweepLeft, sweepRight] = pressed(byId('splitkb/aurora/sweep/rev1'))
    expect(names([sweepLeft, sweepRight])[0]).toEqual(['splitkb/aurora/sweep/rev1', 0])
    expect(names([sweepLeft.map(flip), sweepRight.map(flip)])).toEqual([])
  })

  it('tells which half is which where they are wired differently', () => {
    const [left, right] = pressed(byId('crkbd/rev4_1/standard:split_3x6_3_ex2'))
    expect(matchKnown([right, left], 'Rp2040')[0]).toMatchObject({ keyboard: { id: 'crkbd/rev4_1/standard:split_3x6_3_ex2' }, halves: [1, 0], missing: 0 })
  })

  it('tells which half is which by the order the keys were pressed in, where they are wired alike', () => {
    // A Lily58's right half is its left half's board turned over: the same pins join the same keys,
    // but pressed from the left they come in the other order.
    const [left, right] = pressed(byId('lily58/rev1'))
    expect(matchKnown([right, left], 'Rp2040')[0]).toMatchObject({ keyboard: { id: 'lily58/rev1' }, halves: [1, 0] })
  })

  it('counts keys not pressed yet', () => {
    const [left, right] = pressed(byId('silakka54'))
    expect(names([left.slice(0, -1), right.slice(0, -1)])[0]).toEqual(['silakka54', 2])
  })

  it('finds nothing for a key that is not on the keyboard', () => {
    const [left, right] = pressed(byId('lily58/rev1'))
    expect(names([[...left, { kind: 'link', driven: 12, sensed: 13, diode: true }], right])).toEqual([])
  })

  it('takes no more halves than the keyboard has', () => {
    const [left, right] = pressed(byId('lily58/rev1'))
    expect(names([left, right, []])).toEqual([])
  })

  it('finds a keyboard with a XIAO nRF52840 where its XIAO RP2040 was', () => {
    expect(names(pressedOn(byId('janus'), boardPins('xiao-nrf52840')), 'Nrf52840')[0]).toEqual(['janus', 0])
  })

  it('finds a keyboard with an nRF52840 board in its Pro Micro socket', () => {
    const keys = pressedOn(byId('lily58/rev1'), boardPins('nice-nano'))
    expect(names(keys, 'Nrf52840')[0]).toEqual(['lily58/rev1', 0])
    // The same chip pin numbers mean other pads on an RP2040.
    expect(names(keys)).toEqual([])
  })
})

describe('matchKnown on a Glove80', () => {
  const glove80 = byId('moergo/glove80')

  it('finds it from its keys on its own nRF52840', () => {
    expect(names(pressed(glove80), 'Nrf52840')).toEqual([['moergo/glove80', 0]])
    // The same chip pin numbers mean other pins on an RP2040.
    expect(names(pressed(glove80))).toEqual([])
  })

  it('finds it from the first key pressed', () => {
    const [left] = pressed(glove80)
    expect(names([[left[0]], []], 'Nrf52840')).toEqual([['moergo/glove80', 79]])
  })

  it('tells which half is which', () => {
    const [left, right] = pressed(glove80)
    expect(matchKnown([right, left], 'Nrf52840')[0]).toMatchObject({ keyboard: { id: 'moergo/glove80' }, halves: [1, 0], missing: 0 })
  })
})

describe('matchKnown on other controllers of a Pro Micro’s shape', () => {
  // A KB2040 has other chip pins at four pads than an Elite-Pi (QMK's promicro_to_kb2040).
  const kb2040 = controller('kb2040')
  const onKb2040 = (keyboard: KnownKeyboard) => pressedOn(keyboard, kb2040)

  it('finds a keyboard whatever controller is in its socket', () => {
    const corne = byId('crkbd/rev1:split_3x6_3')
    expect(kb2040.R9).not.toBe(ELITE_PI.R9)
    expect(names(onKb2040(corne))[0]).toEqual(['crkbd/rev1:split_3x6_3', 0])
  })

  it('is not settled while the keys pressed fit controllers that put the others on other pins', () => {
    // The first four keys of a Corne's top row are on pads where a KB2040 and an Elite-Pi have the same pins; the fifth is on R9 (QMK's B1).
    const all = onKb2040(byId('crkbd/rev1:split_3x6_3'))
    expect(matchKnown([all[0].slice(0, 4), []], 'Rp2040')[0]).toMatchObject({ keyboard: { id: 'crkbd/rev1:split_3x6_3' }, settled: false })
    expect(matchKnown([all[0].slice(0, 5), []], 'Rp2040')[0]).toMatchObject({ keyboard: { id: 'crkbd/rev1:split_3x6_3' }, settled: true })
  })

  it('finds a keyboard with another controller in each half, and fills in each half on its own pins', () => {
    const corne = byId('crkbd/rev1:split_3x6_3')
    const [left] = pressedOn(corne, ELITE_PI)
    const [, right] = onKb2040(corne)
    expect(names([left, right])[0]).toEqual(['crkbd/rev1:split_3x6_3', 0])
    // Five keys settle the left half's controller, as with a KB2040 on both; the right half is pressed whole.
    const some = [left.slice(0, 5), right]
    const match = matchKnown(some, 'Rp2040').find((each) => each.keyboard.id === 'crkbd/rev1:split_3x6_3')!
    expect(match.settled).toBe(true)
    expect(knownKeys(match, some)).toEqual([left, right])
  })

  it('finds a keyboard with another chip in each half', () => {
    const corne = byId('crkbd/rev1:split_3x6_3')
    const [left] = pressedOn(corne, ELITE_PI)
    const [, right] = pressedOn(corne, boardPins('nice-nano'))
    expect(matchKnown([left, right], ['Rp2040', 'Nrf52840']).map((match) => match.keyboard.id)).toContain('crkbd/rev1:split_3x6_3')
    // One chip for both, as the halves are not: the nRF52840's pins are other pads on an RP2040.
    expect(names([left, right]).map(([id]) => id)).not.toContain('crkbd/rev1:split_3x6_3')
  })

  it('gives the keys not pressed on the pins of the controller found', () => {
    const all = onKb2040(byId('crkbd/rev1:split_3x6_3'))
    const some = [all[0].slice(0, 5), []]
    const [match] = matchKnown(some, 'Rp2040')
    expect(knownKeys(match, some)).toEqual(all)
  })
})

describe('matchKnown while keys are being pressed', () => {
  it('guesses from the first few keys of the first half', () => {
    const [left] = pressed(byId('ferris/sweep'))
    expect(names([left.slice(0, 1), []])[0]).toEqual(['ferris/sweep', 33])
  })

  it('guesses with only one half plugged in', () => {
    const [left] = pressed(byId('silakka54'))
    expect(names([left.slice(0, 3)])[0]).toEqual(['silakka54', 51])
  })

  it('tells a 5-column Corne from a 6-column Corne on the first key', () => {
    // A Corne with five columns: its first key is the six-column build's second, so only the five-column build matches.
    const [left] = pressed(byId('crkbd/rev1:split_3x5_3'))
    expect(among(['crkbd/rev1:split_3x5_3', 'crkbd/rev1:split_3x6_3'], names([left.slice(0, 2), []]))).toEqual([['crkbd/rev1:split_3x5_3', 34]])
  })

  it('does not match when keys are pressed out of order or starting in the middle', () => {
    const [left] = pressed(byId('silakka54'))
    expect(names([[left[10]], []])).toEqual([])
    expect(names([[left[2], left[0], left[1]], []])).toEqual([])
  })

  it('is not settled when both halves match the same pressed prefix identically', () => {
    // Sofle Keyhive has identical rows 0–3 on both halves, so side cannot be told until row 4 (key 25).
    const [left] = pressed(byId('sofle/keyhive'))
    const early = matchKnown([left.slice(0, 6), []], 'Rp2040').find((m) => m.keyboard.id === 'sofle/keyhive')
    expect(early?.settled).toBe(false)
    const later = matchKnown([left.slice(0, 25), []], 'Rp2040').find((m) => m.keyboard.id === 'sofle/keyhive')
    expect(later?.settled).toBe(true)
  })
})

describe('knownKeys', () => {
  it('gives every key of each half in the keyboard’s order, from a few pressed', () => {
    const all = pressed(byId('silakka54'))
    const some = [all[0].slice(0, 3), []]
    const [match] = matchKnown(some, 'Rp2040')
    expect(knownKeys(match, some)).toEqual(all)
  })

  it('uses each keyboard’s configured diode direction, including Row2Col and differently-wired halves', () => {
    for (const id of ['keebio/iris/rev8', 'splitkb/aurora/corne/rev1', 'splitkb/aurora/lily58/rev1', 'splitkb/aurora/sweep/rev1', 'splitkb/kyria/rev3']) {
      const all = pressed(byId(id))
      const some = [all[0].slice(0, 5), []]
      const [match] = matchKnown(some, 'Rp2040')
      expect(match.keyboard.id, id).toBe(id)
      expect(knownKeys(match, some), id).toEqual(all)
    }
  })

  it('gives each half its own pins where the halves are wired differently', () => {
    const all = pressed(byId('moergo/glove80'))
    const some = [all[0].slice(0, 1), all[1].slice(0, 1)]
    const [match] = matchKnown(some, 'Nrf52840')
    expect(knownKeys(match, some)).toEqual(all)
  })

  it('gives only the halves there are', () => {
    const all = pressed(byId('moergo/glove80'))
    const [match] = matchKnown([all[0].slice(0, 2)], 'Nrf52840')
    expect(knownKeys(match, [all[0].slice(0, 2)])).toEqual([all[0]])
  })
})

describe('the usual shapes', () => {
  it('has the rows of the keyboard drawn as it', () => {
    for (const keyboard of KNOWN.filter((each) => each.shape)) {
      const shape = shapeOf(keyboard)
      expect(shape?.halves.map((half) => half.rows.join()), keyboard.id).toEqual(keyboard.halves.map((half) => half.rows.map((row) => row.length).join()))
    }
    expect(typeof byId('moergo/glove80').shape).toBe('object')
  })
})

describe('knownPicture', () => {
  it('draws the keyboard as the shape it is given, half after half, the keys pressed lit', () => {
    const keys = pressed(byId('silakka54'))
    const [match] = matchKnown([keys[0].slice(0, 2), []], 'Rp2040')
    const shape = Array.from({ length: 54 }, (_, n) => ({ x: n, y: 0, w: 1, h: 1, r: 0 }))
    expect(knownPicture(match, [keys[0].slice(0, 2), []], shape)).toEqual({ layout: shape, lit: [0, 1] })
  })

  it('lights the keys of a half in the place of that half', () => {
    const keys = pressed(byId('moergo/glove80'))
    const [left, right] = keys
    const [match] = matchKnown([right.slice(0, 2), left.slice(0, 1)], 'Nrf52840')
    const shape = Array.from({ length: 80 }, (_, n) => ({ x: n, y: 0, w: 1, h: 1, r: 0 }))
    expect(knownPicture(match, [right.slice(0, 2), left.slice(0, 1)], shape)?.lit).toEqual([40, 41, 0])
  })

  it('has nothing to draw with a shape of another number of keys', () => {
    const keys = pressed(byId('silakka54'))
    const [match] = matchKnown(keys, 'Rp2040')
    expect(knownPicture(match, keys, [{ x: 0, y: 0, w: 1, h: 1, r: 0 }])).toBeUndefined()
  })
})

describe('applyKnownMatch and swapConfirmedMatch', () => {
  it('puts the left half first when the right half of a split is pressed first', () => {
    const [left, right] = pressed(byId('silakka54'))
    const [match] = matchKnown([right.slice(0, 3), left.slice(0, 1)], 'Rp2040')
    expect(match.halves).toEqual([1, 0])

    const applied = applyKnownMatch(match, [
      { id: 'half-right', keys: right.slice(0, 3) },
      { id: 'half-left', keys: left.slice(0, 1) },
    ])
    expect(applied?.order).toEqual(['half-left', 'half-right'])
    expect(applied?.match.halves).toEqual([0, 1])
    expect(applied?.keysByHalf.get('half-left')).toEqual(left)
    expect(applied?.keysByHalf.get('half-right')).toEqual(right)
  })

  it('keeps half order when the left half is pressed first', () => {
    const [left, right] = pressed(byId('silakka54'))
    const [match] = matchKnown([left.slice(0, 3), right.slice(0, 1)], 'Rp2040')

    const applied = applyKnownMatch(match, [
      { id: 'half-left', keys: left.slice(0, 3) },
      { id: 'half-right', keys: right.slice(0, 1) },
    ])
    expect(applied?.order).toEqual(['half-left', 'half-right'])
    expect(applied?.match.halves).toEqual([0, 1])
    expect(applied?.keysByHalf.get('half-left')).toEqual(left)
    expect(applied?.keysByHalf.get('half-right')).toEqual(right)
  })

  it('refuses an unsettled match or a split keyboard when only one half is connected', () => {
    const [sofleLeft, sofleRight] = pressed(byId('sofle/rev1'))
    const matches = matchKnown([sofleRight.slice(0, 5), []], 'Rp2040')
    const keyhive = matches.find((m) => m.keyboard.id === 'sofle/keyhive')!
    expect(keyhive.settled).toBe(false)
    expect(
      applyKnownMatch(keyhive, [
        { id: 'a', keys: sofleRight.slice(0, 5) },
        { id: 'b', keys: [] },
      ]),
    ).toBeUndefined()

    const sofle = matches.find((m) => m.keyboard.id === 'sofle/rev1')!
    expect(applyKnownMatch(sofle, [{ id: 'only', keys: sofleRight.slice(0, 5) }])).toBeUndefined()
    // Both halves there, but nothing pressed on the second: its wiring is not seen yet.
    expect(applyKnownMatch(sofle, [{ id: 'a', keys: sofleRight.slice(0, 5) }, { id: 'b', keys: [] }])).toBeUndefined()
    const both = [sofleRight.slice(0, 5), sofleLeft]
    const applied = applyKnownMatch(matchKnown(both, 'Rp2040').find((m) => m.keyboard.id === 'sofle/rev1')!, [
      { id: 'a', keys: both[0] },
      { id: 'b', keys: both[1] },
    ])
    expect(applied?.order).toEqual(['b', 'a'])
    expect(applied?.keysByHalf.get('b')).toEqual(sofleLeft)
    expect(applied?.keysByHalf.get('a')).toEqual(sofleRight)
  })

  it('confirms a one-piece keyboard and flips only split halves on swapConfirmedMatch', () => {
    const [cheapino] = pressed(byId('cheapino2'))
    const [single] = matchKnown([cheapino.slice(0, 2)], 'Rp2040')
    const applied = applyKnownMatch(single, [{ id: 'board', keys: cheapino.slice(0, 2) }])
    expect(applied?.order).toEqual(['board'])
    expect(applied?.keysByHalf.get('board')).toEqual(cheapino)
    expect(swapConfirmedMatch(applied!.match).halves).toEqual([0])

    const [silakkaLeft] = pressed(byId('silakka54'))
    const [split] = matchKnown([silakkaLeft.slice(0, 2), []], 'Rp2040')
    expect(swapConfirmedMatch(split).halves).toEqual([1, 0])
  })
})
