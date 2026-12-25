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
    expect(left.encoders).toEqual([{ a: { Ground: 10 }, b: { Ground: 11 }, steps_per_detent: 4 }])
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
    // rgblight's strip, split between the halves, in a ring around each; QMK starts it as a solid colour.
    expect(definition.lighting).toMatchObject({ pin: 16, keys: { effect: 'Solid' }, underglow: { effect: 'Solid' } })
    expect(definition.lighting?.leds).toHaveLength(3)
    expect(definition.halves[1].lighting?.leds).toHaveLength(3)
    expect(definition.lighting!.leds.every((led) => led.key === 255)).toBe(true)
    const leftmost = (leds: { x: number }[]) => Math.min(...leds.map((led) => led.x))
    expect(leftmost(definition.halves[1].lighting!.leds)).toBeGreaterThan(leftmost(definition.lighting!.leds))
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

  it('keeps every rgb_matrix light in its place, with the effect, colour and brightness it starts with', () => {
    const lit = {
      ...qmkSplit,
      rgblight: undefined,
      rgb_matrix: {
        split_count: [3, 2],
        max_brightness: 150,
        default: { animation: 'solid_reactive_simple', hue: 85, sat: 255, val: 200, speed: 64 },
        layout: [
          { matrix: [0, 0], x: 0, y: 0, flags: 4 },
          { matrix: [1, 2], x: 60, y: 32, flags: 4 },
          { x: 30, y: 64, flags: 2 },
          { matrix: [2, 0], x: 224, y: 0, flags: 4 },
          { x: 190, y: 64, flags: 2 },
        ],
      },
    }
    const { definition: fromMatrix, notes } = readKeyboardFiles([file('keyboard.json', lit), file('config.h', configH)])
    const [first, second] = [fromMatrix.lighting!, fromMatrix.halves[1].lighting!]
    expect(first.leds.map((led) => led.key)).toEqual([0, 5, 255])
    expect(second.leds.map((led) => led.key)).toEqual([rightStart, 255])
    expect(first).toMatchObject({ pin: 16, limit: 150, keys: { effect: 'Reactive', hue: 85, sat: 255, val: 200, speed: 64 } })
    // The underglow light at the bottom edge, a seventh of the way across.
    expect(first.leds[2].y).toBeGreaterThan(first.leds[0].y)
    expect(notes.join(' ')).not.toMatch(/light/i)
  })

  it('takes the lights’ start from config.h when the keyboard file does not say', () => {
    const plain = { ...qmkSplit, rgblight: { led_count: 4 } }
    const lights = `${configH}
#define RGBLIGHT_DEFAULT_MODE RGBLIGHT_MODE_BREATHING
#define RGBLIGHT_DEFAULT_HUE 20
#define RGBLIGHT_LIMIT_VAL 120`
    const { definition: fromConfig } = readKeyboardFiles([file('keyboard.json', plain), file('config.h', lights)])
    expect(fromConfig.lighting).toMatchObject({ limit: 120, underglow: { effect: 'Breathing', hue: 20 } })
  })

  it('turns custom keycodes that type into macros: SEND_STRING, its SS_ helpers and tap_code', () => {
    const withMacros = `${keymapC.replace('KC_Q,    KC_W', 'EMAIL,   COPY').replace('KC_LEFT, KC_RGHT', 'ARROW, LOCKOUT')}
enum custom_keycodes { EMAIL = SAFE_RANGE, COPY, ARROW, LOCKOUT };
bool process_record_user(uint16_t keycode, keyrecord_t *record) {
    switch (keycode) {
        case EMAIL:
            if (record->event.pressed) {
                SEND_STRING("hi@x.y\n");
            }
            return false;
        case COPY:
            if (record->event.pressed) {
                SEND_STRING(SS_LCTL("c") SS_DELAY(50) SS_TAP(X_ENTER));
            } else {
                SEND_STRING("ignored on release");
            }
            break;
        case ARROW:
            if (record->event.pressed) {
                register_code(KC_LSFT);
                tap_code16(KC_DOT);
                unregister_code(KC_LSFT);
                wait_ms(10);
            }
            break;
        case LOCKOUT:
            if (record->event.pressed) layer_move(0);
            break;
    }
    return true;
}`
    const opened = readKeyboardFiles([file('keyboard.json', qmkSplit), file('keymap.c', withMacros), file('config.h', configH)])
    const [base, nav] = opened.definition.keymap.layers
    const { macros, macroNames } = opened.definition.keymap
    expect(base[0]).toEqual({ Basic: { Macro: macroNames!.indexOf('EMAIL') } })
    expect(macros[macroNames!.indexOf('EMAIL')]).toEqual([
      { Tap: 0x0b }, { Tap: 0x0c }, { Press: 0xe1 }, { Tap: 0x1f }, { Release: 0xe1 }, { Tap: 0x1b }, { Tap: 0x37 }, { Tap: 0x1c }, { Tap: 0x28 },
    ])
    expect(base[1]).toEqual({ Basic: { Macro: macroNames!.indexOf('COPY') } })
    expect(macros[macroNames!.indexOf('COPY')]).toEqual([
      { Press: 0xe0 }, { Tap: 0x06 }, { Release: 0xe0 }, { DelayMs: 50 }, { Press: 0x28 }, { Release: 0x28 },
    ])
    expect(macros[macroNames!.indexOf('ARROW')]).toEqual([{ Press: 0xe1 }, { Press: 0x37 }, { Release: 0x37 }, { Release: 0xe1 }, { DelayMs: 10 }])
    expect(nav[rightStart + 5]).toEqual({ Basic: { Macro: macroNames!.indexOf('ARROW') } })
    // A custom keycode that does something other than type stays empty and is named.
    expect(macroNames).not.toContain('LOCKOUT')
    expect(opened.notes.join(' ')).toContain('LOCKOUT')
  })

  it('keeps the tap dances QMK makes from two keys, or a key and a layer', () => {
    const withDances = keymapC
      .replace('enum layers { _BASE, _NAV };', 'enum layers { _BASE, _NAV };\nenum dances { TD_ESC_CAPS, TD_Q_NAV, TD_OWN };')
      .replace('KC_Q,    KC_W,  LT(_NAV, KC_E),', 'TD(TD_ESC_CAPS), TD(TD_Q_NAV), TD(TD_OWN),')
      .concat(`
tap_dance_action_t tap_dance_actions[] = {
    [TD_ESC_CAPS] = ACTION_TAP_DANCE_DOUBLE(KC_ESC, KC_CAPS),
    [TD_Q_NAV] = ACTION_TAP_DANCE_LAYER_MOVE(KC_Q, _NAV),
    [TD_OWN] = ACTION_TAP_DANCE_FN(dance_own),
};`)
    const opened = readKeyboardFiles([file('keyboard.json', qmkSplit), file('keymap.c', withDances), file('config.h', configH)])
    const [base] = opened.definition.keymap.layers
    expect(base.slice(0, 3)).toEqual([{ TapDance: 0 }, { TapDance: 1 }, { Basic: 'None' }])
    expect(opened.definition.keymap.tapDances).toEqual([
      { taps: [{ Key: 0x29 }, { Key: 0x39 }, 'None', 'None'], holds: ['None', 'None', 'None', 'None'], tapping_term_ms: 200 },
      { taps: [{ Key: 0x14 }, { ToLayer: 1 }, 'None', 'None'], holds: ['None', 'None', 'None', 'None'], tapping_term_ms: 200 },
    ])
    // One with code of its own cannot come along, and says so.
    expect(opened.notes.join(' ')).toMatch(/Left empty.*TD\(/)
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

// --- Vial --------------------------------------------------------------------------

/** What Vial's app saves: the same tiny split by matrix row and column, as Vial's own words have it. */
const vil = {
  version: 1,
  uid: 1234567890,
  layout: [
    [
      ['KC_Q', 'KC_W', 'LT1(KC_E)'],
      ['TD(0)', 'MO(1)', 'M0'],
      ['KC_P', 'KC_O', 'KC_I'],
      ['TD(1)', 0x7c16, -1],
    ],
    [
      ['KC_UP', 'M5', 'KC_TRNS'],
      ['KC_TRNS', 'KC_TRNS', 'M3'],
      ['KC_TRNS', 'KC_TRNS', 'KC_TRNS'],
      ['KC_TRNS', 'KC_TRNS', -1],
    ],
    // Vial keeps room for more layers; empty ones at the end are no layers.
    ...Array.from({ length: 14 }, () => Array.from({ length: 4 }, () => ['KC_TRNS', 'KC_NO', 'KC_TRNS'])),
  ],
  encoder_layout: [[['KC_VOLD', 'KC_VOLU']], [['KC_TRNS', 'KC_TRNS']], ...Array.from({ length: 14 }, () => [['KC_TRNS', 'KC_TRNS']])],
  layout_options: -1,
  macro: [
    [['text', 'hi'], ['delay', 50], ['tap', 'KC_A', 'KC_B'], ['down', 'KC_LSHIFT'], ['tap', 'KC_C'], ['up', 'KC_LSHIFT']],
    [],
    [],
    [],
    [['text', 'x']],
    [['text', 'x']],
  ],
  vial_protocol: 6,
  via_protocol: 9,
  tap_dance: [
    ['KC_A', 'KC_LCTRL', 'KC_NO', 'KC_NO', 180],
    ['KC_SPACE', 'MO(1)', 'KC_ENTER', 'KC_NO', 200],
    ['KC_NO', 'KC_NO', 'KC_NO', 'KC_NO', 200],
  ],
  combo: [
    ['KC_Q', 'KC_W', 'KC_NO', 'KC_NO', 'KC_ESCAPE'],
    ['KC_NO', 'KC_NO', 'KC_NO', 'KC_NO', 'KC_NO'],
  ],
  key_override: [
    { trigger: 'KC_BSPACE', replacement: 'KC_DELETE', layers: 65535, trigger_mods: 2, negative_mod_mask: 0, suppressed_mods: 2, options: 7 },
    { trigger: 'KC_NO', replacement: 'KC_NO', layers: 65535, trigger_mods: 0, negative_mod_mask: 0, suppressed_mods: 0, options: 0 },
  ],
  settings: { '7': 200 },
}

/** The keyboard's vial.json: Vial's picture of the keys, in KLE's words, without pins. */
const vialJson = {
  name: 'Tiny split (Vial)',
  vendorId: '0xFEED',
  productId: '0x0000',
  matrix: { rows: 4, cols: 3 },
  layouts: { keymap: [['0,0', '0,1', '0,2', { x: 1 }, '2,2', '2,1', '2,0'], ['1,0', '1,1', '1,2', { x: 1 }, '3,2', '3,1', '3,0']] },
}

describe('a layout saved by Vial', () => {
  const { keyboard_name: _, ...unnamed } = qmkSplit
  const opened = readKeyboardFiles([file('vial.json', vialJson), file('keyboard.json', unnamed), file('tiny.vil', vil), file('config.h', configH)])
  const { definition } = opened
  const rightStart = 8
  const [base, nav] = definition.keymap.layers

  it('puts each key by its matrix row and column, in Vial’s words', () => {
    expect(opened.source).toBe('Vial')
    expect(definition.name).toBe('Tiny split (Vial)')
    expect(base[0]).toEqual(key(0x14)) // Q
    expect(base[2]).toEqual({ HoldTap: { hold: { MomentaryLayer: 1 }, tap: { Key: 0x08 }, profile: 0 } }) // LT1(KC_E)
    expect(base[4]).toEqual({ Basic: { MomentaryLayer: 1 } })
    expect(base[rightStart]).toEqual(key(0x13)) // P at [2, 0]
    expect(base[rightStart + 2]).toEqual(key(0x0c)) // I at [2, 2]
    expect(base[rightStart + 4]).toEqual({ Basic: 'None' }) // a code Vial had no name for
    expect(base[6]).toEqual({ Basic: { Consumer: 0xea } })
    expect(base[7]).toEqual({ Basic: { Consumer: 0xe9 } })
    expect(nav[0]).toEqual(key(0x52))
    expect(nav[3]).toBe('Transparent')
    expect(definition.keymap.layers).toHaveLength(2)
    expect(opened.notes.join(' ')).not.toMatch(/layers/)
  })

  it('keeps a tap dance that only taps and holds as a hold-tap, with its own timing', () => {
    // TD(0): A, Ctrl when held, after 180 ms.
    expect(base[3]).toEqual({ HoldTap: { hold: { Mods: 0x01 }, tap: { Key: 0x04 }, profile: 1 } })
    expect(definition.keymap.profiles.map((profile) => profile.tapping_term_ms)).toEqual([200, 180])
  })

  it('keeps a tap dance with a double tap as a tap dance', () => {
    // TD(1): space, Enter on a double tap, layer 1 when held.
    expect(base[rightStart + 3]).toEqual({ TapDance: 0 })
    expect(definition.keymap.tapDances).toEqual([
      { taps: [{ Key: 0x2c }, { Key: 0x28 }, 'None', 'None'], holds: [{ MomentaryLayer: 1 }, 'None', 'None', 'None'], tapping_term_ms: 200 },
    ])
    expect(opened.notes.join(' ')).not.toMatch(/double tap/)
  })

  it('brings its macros along under their own numbers, empty ones left out', () => {
    expect(base[5]).toEqual({ Basic: { Macro: 0 } })
    // M4 and M5 are the same, so one macro serves both; M3 is empty.
    expect(nav[1]).toEqual({ Basic: { Macro: 1 } })
    expect(nav[5]).toEqual({ Basic: 'None' })
    expect(definition.keymap.macros).toHaveLength(2)
    const steps = definition.keymap.macros[0]
    const delay = steps.findIndex((step) => JSON.stringify(step) === '{"DelayMs":50}')
    expect(delay).toBeGreaterThan(0)
    // One key after the other, then C with shift held.
    expect(steps.slice(delay + 1)).toEqual([
      { Press: 0x04 }, { Release: 0x04 }, { Press: 0x05 }, { Release: 0x05 },
      { Press: 0xe1 }, { Press: 0x06 }, { Release: 0x06 }, { Release: 0xe1 },
    ])
  })

  it('brings its combos along and says what did not come', () => {
    expect(definition.keymap.combos).toEqual([{ keys: [0, 1], action: key(0x29), timeout_ms: 50 }])
    const notes = opened.notes.join(' ')
    expect(notes).toMatch(/Key overrides .* one was left out/)
    expect(notes).toMatch(/0x7c16/)
    expect(notes).toMatch(/M3/)
  })

  it('asks for the wiring when only Vial’s files are picked', () => {
    expect(() => readKeyboardFiles([file('tiny.vil', vil)])).toThrow(/keyboard\.json or info\.json from vial-qmk/)
    expect(() => readKeyboardFiles([file('vial.json', vialJson)])).toThrow(/names no pins/)
    expect(() => readKeyboardFiles([file('vial.json', vialJson), file('tiny.vil', vil)])).toThrow(/holds the keys, not the wiring/)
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
  rgbOptions: { animationMode: 3, hueDefault: 170, satDefault: 200, valDefault: 120, animationSpeed: 3, breatheCenter: 1, knightEffectLength: 3 },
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
    // KMK's strip on each half, starting as rgbOptions says.
    expect(definition.lighting?.leds).toHaveLength(4)
    expect(definition.halves[1].lighting?.leds).toHaveLength(4)
    expect(definition.lighting?.underglow).toEqual({ effect: 'Breathing', hue: 170, sat: 200, val: 120, speed: 75 })
    expect(opened.notes.join(' ')).toMatch(/RGB_TOG/)
  })

  it('keeps KMK tap dances, a hold-tap among their keys holding too', () => {
    const keymap = [pog1.keymap[0], pog1.keymap[1].map((key) => (key === 'KC.NO' ? 'KC.TD(KC.ESC, KC.CAPS, KC.HT(KC.F1, KC.LCTL), tap_time=250)' : key))]
    const { definition } = readKeyboardFiles([file('pog.json', { ...pog1, keymap })])
    expect(definition.keymap.layers[1].filter((action) => typeof action === 'object' && 'TapDance' in action)).toEqual([{ TapDance: 0 }])
    expect(definition.keymap.tapDances).toEqual([
      { taps: [{ Key: 0x29 }, { Key: 0x39 }, { Key: 0x3a }, 'None'], holds: ['None', 'None', { Mods: 0x01 }, 'None'], tapping_term_ms: 250 },
    ])
  })

  it('turns down pins it cannot place', () => {
    expect(() => readKeyboardFiles([file('pog.json', { ...pog1, pinPrefix: 'board', rowPins: ['D4', 'D5'] })])).toThrow(/D4/)
  })
})

describe('KMK macros from before its Macros module', () => {
  it('reads send_string and simple_key_sequence', () => {
    const old = { ...pog1, keymap: [['send_string("ok")', 'simple_key_sequence((KC.LCTL(KC.A), KC.MACRO_SLEEP_MS(30), KC.DEL))', 'KC.A', 'KC.A', 'KC.A', 'KC.A', 'KC.A', 'KC.A']] }
    const { definition } = readKeyboardFiles([file('pog.json', old)])
    expect(definition.keymap.layers[0].slice(0, 2)).toEqual([{ Basic: { Macro: 0 } }, { Basic: { Macro: 1 } }])
    expect(definition.keymap.macros[0]).toEqual([{ Tap: 0x12 }, { Tap: 0x0e }])
    expect(definition.keymap.macros[1]).toEqual([{ Press: 0xe0 }, { Tap: 0x04 }, { Release: 0xe0 }, { DelayMs: 30 }, { Tap: 0x4c }])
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
