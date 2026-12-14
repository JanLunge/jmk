// Keyboards brought over from QMK and from POG v1 (KMK).
import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { readKeyboardFiles } from '../../src/lib/import'
import { parseKey } from '../../src/lib/import/keys'
import type { Action, HostEvent } from '../../src/lib/protocol'
import { applyDefinition, openSession } from '../../src/lib/session'
import { advanceVirtualTime, VirtualTransport } from '../../src/lib/transport'
import { loadBridge } from '../../src/lib/wasm'

beforeAll(async () => {
  await loadBridge(readFileSync(new URL('../../src/wasm/jmk.wasm', import.meta.url)))
})

const file = (name: string, data: unknown) => ({ name, text: typeof data === 'string' ? data : JSON.stringify(data) })
const key = (usage: number): Action => ({ Basic: { Key: usage } })

// --- QMK ---------------------------------------------------------------------------

/** A split, two rows of three keys a half, the right half's rows after the left's, a knob on the left. */
const qmkSplit = {
  keyboard_name: 'Tiny split',
  processor: 'RP2040',
  diode_direction: 'COL2ROW',
  matrix_pins: { rows: ['GP4', 'GP5'], cols: ['GP6', 'GP7', 'GP8'] },
  encoder: { rotary: [{ pin_a: 'GP10', pin_b: 'GP11' }] },
  split: { enabled: true, serial: { driver: 'vendor' }, encoder: { right: { rotary: [] } } },
  ws2812: { pin: 'GP16' },
  rgblight: { led_count: 6 },
  layouts: {
    LAYOUT: {
      layout: [
        { matrix: [0, 0], x: 0, y: 0 }, { matrix: [0, 1], x: 1, y: 0 }, { matrix: [0, 2], x: 2, y: 0 },
        { matrix: [2, 2], x: 4, y: 0 }, { matrix: [2, 1], x: 5, y: 0 }, { matrix: [2, 0], x: 6, y: 0 },
        { matrix: [1, 0], x: 0, y: 1 }, { matrix: [1, 1], x: 1, y: 1 }, { matrix: [1, 2], x: 2, y: 1, w: 1.5, r: 15, rx: 2, ry: 1 },
        { matrix: [3, 2], x: 4, y: 1 }, { matrix: [3, 1], x: 5, y: 1 }, { matrix: [3, 0], x: 6, y: 1 },
      ],
    },
  },
}

const configH = `
#pragma once
#define SERIAL_USART_FULL_DUPLEX
#define SERIAL_USART_TX_PIN GP0
#define SERIAL_USART_RX_PIN GP1
`

const keymapC = `
#include QMK_KEYBOARD_H
enum layers { _BASE, _NAV };
#define HOME_A LGUI_T(KC_A) // a home-row modifier
#define NAV MO(_NAV)
/* a comment with LAYOUT( in it */
const uint16_t PROGMEM keymaps[][MATRIX_ROWS][MATRIX_COLS] = {
    [_BASE] = LAYOUT(
        KC_Q,    KC_W,  LT(_NAV, KC_E),        KC_I, KC_O, KC_P,
        HOME_A,  NAV,   S(KC_1),               MT(MOD_LCTL | MOD_LSFT, KC_SPC), OSM(MOD_LSFT), RGB_TOG
    ),
    [_NAV] = LAYOUT(
        _______, KC_UP, KC_EXLM,               KC_VOLU, KC_BTN1, TT(_NAV),
        XXXXXXX, TG(_NAV), LCTL(LSFT(KC_TAB)), KC_LEFT, KC_RGHT, QK_BOOT
    )
};
const uint16_t PROGMEM encoder_map[][NUM_ENCODERS][NUM_DIRECTIONS] = {
    [_BASE] = { ENCODER_CCW_CW(KC_VOLD, KC_VOLU) },
    [_NAV]  = { ENCODER_CCW_CW(_______, _______) },
};
const uint16_t PROGMEM qw_combo[] = {KC_Q, KC_W, COMBO_END};
combo_t key_combos[] = {
    COMBO(qw_combo, KC_ESC),
};
`

describe('a QMK keyboard', () => {
  const opened = readKeyboardFiles([file('keyboard.json', qmkSplit), file('keymap.c', keymapC), file('config.h', configH)])
  const { definition } = opened
  const [left, right] = definition.halves.map((half) => half.hardware)
  // Left: 6 switches, then the knob's two turns; the right half starts after them.
  const rightStart = 8

  it('becomes two halves with their own pins, joined by both wires of the cable', () => {
    expect(definition.mcu).toBe('Rp2040')
    expect(left.matrix).toEqual({ Matrix: { rows: [4, 5], cols: [6, 7, 8], diodes: 'Col2Row' } })
    expect(right.matrix).toEqual(left.matrix)
    expect(left.encoders).toEqual([{ a: 10, b: 11, steps_per_detent: 4 }])
    expect(right.encoders).toEqual([])
    expect(left.split).toEqual({ Half: { link: { Uart: { tx: 0, rx: 1 } }, offset: 0 } })
    expect(right.split).toEqual({ Half: { link: { Uart: { tx: 0, rx: 1 } }, offset: rightStart } })
    expect(definition.layout).toHaveLength(rightStart + 6)
  })

  it('puts each key where its row and column put it, with its size and angle', () => {
    expect(definition.layout[0]).toMatchObject({ x: 0, y: 0, w: 100, h: 100, r: 0 })
    // Matrix [1, 2]: the left half's position 5, a turned 1.5u key.
    expect(definition.layout[5]).toMatchObject({ w: 150, r: 150 })
    // Matrix [2, 2] is the right half's first row, third column.
    expect(definition.layout[rightStart + 2]).toMatchObject({ x: 400, y: 0 })
    // The knob has a spot above the keys.
    expect(definition.layout[6].w).toBeGreaterThan(0)
    expect(definition.layout[6].y).toBeLessThan(0)
    expect(definition.lighting).toMatchObject({ pin: 16 })
    expect(definition.lighting?.leds).toHaveLength(6)
  })

  it('reads the keymap: layer names, #defines, hold-taps, modifiers and the knob', () => {
    const [base, nav] = definition.keymap.layers
    expect(base[0]).toEqual(key(0x14)) // Q
    expect(base[2]).toEqual({ HoldTap: { hold: { MomentaryLayer: 1 }, tap: { Key: 0x08 }, profile: 0 } })
    expect(base[3]).toEqual({ HoldTap: { hold: { Mods: 0x08 }, tap: { Key: 0x04 }, profile: 0 } }) // HOME_A
    expect(base[4]).toEqual({ Basic: { MomentaryLayer: 1 } }) // NAV
    expect(base[5]).toEqual({ Basic: { ModKey: { mods: 0x02, key: 0x1e } } }) // S(KC_1)
    expect(base[rightStart + 2]).toEqual(key(0x0c)) // I, on the right half's [2, 2]
    expect(base[rightStart + 5]).toEqual({ HoldTap: { hold: { Mods: 0x03 }, tap: { Key: 0x2c }, profile: 0 } })
    expect(base[rightStart + 4]).toEqual({ Basic: { OneShotMods: 0x02 } })
    expect(base[rightStart + 3]).toEqual({ Basic: 'None' }) // RGB_TOG
    expect(base[6]).toEqual({ Basic: { Consumer: 0xea } })
    expect(base[7]).toEqual({ Basic: { Consumer: 0xe9 } })
    expect(nav[0]).toBe('Transparent')
    expect(nav[2]).toEqual({ Basic: { ModKey: { mods: 0x02, key: 0x1e } } }) // KC_EXLM
    expect(nav[5]).toEqual({ Basic: { ModKey: { mods: 0x03, key: 0x2b } } })
    expect(nav[rightStart + 1]).toEqual({ Basic: { MouseButtons: 1 } })
    expect(nav[rightStart]).toEqual({ HoldTap: { hold: { MomentaryLayer: 1 }, tap: { ToggleLayer: 1 }, profile: 0 } })
    expect(definition.keymap.profiles).toEqual([{ flavor: 'TapPreferred', tapping_term_ms: 200, require_prior_idle_ms: 0 }])
    expect(definition.keymap.combos).toEqual([{ keys: [0, 1], action: key(0x29), timeout_ms: 50 }])
  })

  it('says which keys it could not bring over', () => {
    expect(opened.source).toBe('QMK')
    expect(opened.notes.join(' ')).toMatch(/RGB_TOG.*QK_BOOT|QK_BOOT.*RGB_TOG/)
  })

  it('takes a keymap.json with its macros, and the layout it names', () => {
    const keymapJson = {
      keyboard: 'tiny',
      layout: 'LAYOUT',
      layers: [['KC_A', 'QK_MACRO_0', 'MACRO_1', 'KC_NO', 'KC_NO', 'KC_NO', 'KC_NO', 'KC_NO', 'KC_NO', 'KC_NO', 'KC_NO', 'KC_NO']],
      macros: [['hi'], [{ action: 'tap', keycodes: ['LCTL', 'C'] }, { action: 'delay', duration: 50 }]],
    }
    const { definition: fromJson } = readKeyboardFiles([file('keymap.json', keymapJson), file('keyboard.json', qmkSplit), file('config.h', configH)])
    expect(fromJson.keymap.layers[0].slice(0, 3)).toEqual([key(4), { Basic: { Macro: 0 } }, { Basic: { Macro: 1 } }])
    expect(fromJson.keymap.macros[0]).toEqual([{ Tap: 0x0b }, { Tap: 0x0c }])
    expect(fromJson.keymap.macros[1]).toEqual([{ Press: 0xe0 }, { Press: 0x06 }, { Release: 0x06 }, { Release: 0xe0 }, { DelayMs: 50 }])
  })

  it('asks for the keyboard file when only a keymap is picked, and for config.h when the cable pins are missing', () => {
    expect(() => readKeyboardFiles([file('keymap.c', keymapC)])).toThrow(/keyboard.json or info.json/)
    expect(() => readKeyboardFiles([file('keyboard.json', qmkSplit)])).toThrow(/config\.h/)
  })

  it('turns down a keyboard on another chip', () => {
    const avr = { ...qmkSplit, processor: 'atmega32u4', matrix_pins: { rows: ['B1', 'B2'], cols: ['D0'] }, split: undefined }
    expect(() => readKeyboardFiles([file('keyboard.json', avr)])).toThrow(/atmega32u4/)
  })
})

// --- POG v1 ------------------------------------------------------------------------

/** A split pog.json: two rows of two keys a half, the right half turned over; the keymap in the order of the picture. */
const pog1 = {
  name: 'Old friend',
  controller: 'pi-pico',
  keyboardType: 'splitSerial',
  wiringMethod: 'matrix',
  diodeDirection: 'COL2ROW',
  rows: 2,
  cols: 2,
  rowPins: ['2', '3'],
  colPins: ['4', '5', ''],
  pinPrefix: 'gp',
  splitPinA: '0',
  splitPinB: '1',
  splitFlip: true,
  encoders: [{ pad_a: '10', pad_b: '11' }],
  layouts: [{ name: 'Bottom left', variants: ['1u', '2u'], selected: 1 }],
  keys: [
    { x: 0, y: 0, idx: 0 }, { x: 1, y: 0, idx: 1 }, { x: 3, y: 0, idx: 2 }, { x: 4, y: 0, idx: 3 },
    { x: 0, y: 1, idx: 4, variant: [0, 0] }, { x: 0, y: 1, w: 2, idx: 4, variant: [0, 1] }, { x: 1, y: 1, idx: 5 },
    { x: 3, y: 1, idx: 6 }, { x: 4, y: 1, idx: 7 },
    { x: 2, y: -1, encoderIndex: 0 },
  ],
  // Keymap place → KMK's number: left 0..3, right 4..7.
  coordMap: [['0', '1', 'spc', '4', '5'], ['2', '3', 'spc', '6', '7']],
  keymap: [
    ['KC.A', 'KC.LT(1, KC.B, prefer_hold=False, tap_time=200)', 'KC.HT(KC.C, KC.LCTL)', 'KC.MACRO("hey")', 'KC.LSFT(KC.N1)', 'KC.MO(1)', 'KC.OS(KC.LSFT)', 'KC.RGB_TOG'],
    ['KC.TRNS', 'KC.MB_LMB', 'KC.MW_UP', 'KC.MPLY', 'KC.NO', 'KC.TRNS', 'KC.TO(0)', 'KC.MACRO(Press(KC.LGUI), Tap(KC.SPC), Release(KC.LGUI), Delay(100))'],
  ],
  encoderKeymap: [[['KC.VOLD', 'KC.VOLU']], [['KC.TRNS', 'KC.TRNS']]],
  combos: [{ type: 'chord', keys: ['KC.A', 'KC.MO(1)'], result: 'KC.ESC', timeout: 60 }],
  rgbPin: '16',
  rgbNumLeds: 4,
}

describe('a pog.json from POG v1', () => {
  const opened = readKeyboardFiles([file('pog.json', pog1)])
  const { definition } = opened
  const [left, right] = definition.halves.map((half) => half.hardware)
  // Left: 4 switches and a knob's two turns.
  const rightStart = 6

  it('keeps the wiring, the right half turned over and the cable straight', () => {
    expect(opened.source).toBe('POG v1 (KMK)')
    expect(definition.name).toBe('Old friend')
    expect(definition.controller).toBe('pico')
    expect(left.matrix).toEqual({ Matrix: { rows: [2, 3], cols: [4, 5], diodes: 'Col2Row' } })
    expect(right.matrix).toEqual({ Matrix: { rows: [2, 3], cols: [5, 4], diodes: 'Col2Row' } })
    expect(left.split).toEqual({ Half: { link: { Uart: { tx: 0, rx: 1 } }, offset: 0 } })
    expect(right.split).toEqual({ Half: { link: { Uart: { tx: 1, rx: 0 } }, offset: rightStart } })
    expect(left.encoders).toHaveLength(1)
    expect(definition.layout).toHaveLength(rightStart + 4)
  })

  it('places keys through the coordinate map, with the chosen layout option', () => {
    // Keymap place 4 is KMK key 2: the left half's second row, first column, 2u as chosen.
    expect(definition.layout[2]).toMatchObject({ x: 0, y: 100, w: 200 })
    // Keymap place 2 is KMK key 4: the right half's first key.
    expect(definition.layout[rightStart]).toMatchObject({ x: 300, y: 0 })
  })

  it('reads the KMK keys, their timings, macros, knob and combos', () => {
    const [base, upper] = definition.keymap.layers
    expect(base[0]).toEqual(key(4))
    expect(base[1]).toEqual({ HoldTap: { hold: { MomentaryLayer: 1 }, tap: { Key: 5 }, profile: 1 } })
    expect(base[rightStart]).toEqual({ HoldTap: { hold: { Mods: 0x01 }, tap: { Key: 6 }, profile: 0 } })
    expect(base[rightStart + 1]).toEqual({ Basic: { Macro: 0 } })
    expect(base[2]).toEqual({ Basic: { ModKey: { mods: 0x02, key: 0x1e } } })
    expect(base[rightStart + 3]).toEqual({ Basic: 'None' })
    expect(base[4]).toEqual({ Basic: { Consumer: 0xea } })
    expect(base[5]).toEqual({ Basic: { Consumer: 0xe9 } })
    expect(upper[1]).toEqual({ Basic: { MouseButtons: 1 } })
    expect(upper[rightStart]).toEqual({ Basic: { MouseWheel: 'Up' } })
    expect(upper[rightStart + 2]).toEqual({ Basic: { ToLayer: 0 } })
    expect(upper[rightStart + 3]).toEqual({ Basic: { Macro: 1 } })
    expect(definition.keymap.profiles).toEqual([
      { flavor: 'HoldPreferred', tapping_term_ms: 300, require_prior_idle_ms: 0 },
      { flavor: 'TapPreferred', tapping_term_ms: 200, require_prior_idle_ms: 0 },
    ])
    expect(definition.keymap.macros[0]).toEqual([{ Tap: 0x0b }, { Tap: 0x08 }, { Tap: 0x1c }])
    expect(definition.keymap.macros[1]).toEqual([{ Press: 0xe3 }, { Tap: 0x2c }, { Release: 0xe3 }, { DelayMs: 100 }])
    expect(definition.keymap.combos).toEqual([{ keys: [0, 3], action: key(0x29), timeout_ms: 60 }])
    expect(definition.lighting?.leds).toHaveLength(4)
    expect(opened.notes.join(' ')).toMatch(/RGB_TOG/)
  })

  it('turns down pins it cannot place', () => {
    expect(() => readKeyboardFiles([file('pog.json', { ...pog1, pinPrefix: 'board', rowPins: ['D4', 'D5'] })])).toThrow(/D4/)
  })
})

describe('key expressions', () => {
  it('reads calls, keyword arguments, strings and modifier masks', () => {
    expect(parseKey('KC.HT(KC.A, KC.LCTL, prefer_hold=True)')).toEqual({
      kind: 'name',
      name: 'KC.HT',
      args: [{ kind: 'name', name: 'KC.A' }, { kind: 'name', name: 'KC.LCTL' }],
      kwargs: { prefer_hold: { kind: 'name', name: 'True' } },
    })
    expect(parseKey('MT(MOD_LCTL | MOD_LSFT, KC_A)')).toMatchObject({ args: [{ kind: 'or' }, { name: 'KC_A' }] })
    expect(parseKey(String.raw`KC.MACRO('it\'s "so"')`)).toMatchObject({ args: [{ kind: 'str', value: `it's "so"` }] })
  })
})

// --- On a keyboard ------------------------------------------------------------------

describe('an imported keyboard', () => {
  it('sets a board up so it types what the QMK keymap says', { timeout: 20_000 }, async () => {
    const board = {
      keyboard_name: 'Two by three',
      processor: 'RP2040',
      diode_direction: 'COL2ROW',
      matrix_pins: { rows: ['GP2', 'GP3'], cols: ['GP4', 'GP5', 'GP6'] },
      layouts: { LAYOUT: { layout: [0, 1].flatMap((row) => [0, 1, 2].map((col) => ({ matrix: [row, col], x: col, y: row }))) } },
    }
    const keymap = { keyboard: 'two_by_three', layout: 'LAYOUT', layers: [['KC_J', 'KC_M', 'KC_K', 'KC_1', 'KC_2', 'MO(1)'], ['KC_F1', '_______', '_______', '_______', '_______', '_______']] }
    const { definition } = readKeyboardFiles([file('keyboard.json', board), file('keymap.json', keymap)])

    // The same board, wired for real: diodes from column to row, switches in reading order.
    const wiring = { switches: [2, 3].flatMap((row) => [4, 5, 6].map((col) => ({ Diode: { anode: col, cathode: row } }))), encoders: [] as [number, number][] }
    const transport = new VirtualTransport('Two by three', wiring, 230)
    const pump = setInterval(() => advanceVirtualTime(5), 1)
    try {
      const session = await openSession(transport)
      await applyDefinition(session, definition, 0)
      const typed: HostEvent[] = session.typed
      const keys = () => typed.flatMap((e) => ('Keyboard' in e ? [e.Keyboard.keys] : [])).filter((pressed) => pressed.length)
      const tap = async (index: number) => {
        transport.setKey(index, true)
        await new Promise((done) => setTimeout(done, 40))
        transport.setKey(index, false)
        await new Promise((done) => setTimeout(done, 40))
      }
      typed.splice(0)
      await tap(0)
      await tap(4)
      expect(keys()).toEqual([[0x0d], [0x1f]])
      typed.splice(0)
      // The layer key held, the first key types F1.
      transport.setKey(5, true)
      await new Promise((done) => setTimeout(done, 40))
      await tap(0)
      transport.setKey(5, false)
      expect(keys()).toEqual([[0x3a]])
    } finally {
      clearInterval(pump)
    }
  })
})
