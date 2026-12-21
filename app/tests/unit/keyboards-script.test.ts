import { describe, expect, it } from 'vitest'
import { buildReportRows, formatReportMarkdown, type ReportCatalog } from '../../scripts/keyboards/report'
import { formatKeyboardsJson, parseCliArgs, sortedKeys, wiringToEntries, type Entry } from '../../scripts/keyboards/import'
import {
  assertListedSocket,
  assertQmkKeyboardJson,
  controllersFromConverters,
  deepMerge,
  matrixSize,
  parseConverterPads,
  socketPlaceByChipPin,
  wiringFromQmk,
  type QmkKeyboardJson,
} from '../../scripts/keyboards/sources/qmk'
import type { Keyboard } from '../../scripts/keyboards/sources/keyboard'
import { renamePins } from '../../scripts/keyboards/sources/wiring'
import { halfBoardNames, wiringFromZmk, ZmkSource } from '../../scripts/keyboards/sources/zmk'
import { BOARDS } from '../../src/lib/boards'
import { matchKnown } from '../../src/lib/known'
import data from '../../src/lib/keyboards.json'

/** A split keyboard of two rows and three columns a half, its right half wired the other way round. */
const split: QmkKeyboardJson = {
  keyboard_name: 'Tiny',
  development_board: 'promicro',
  diode_direction: 'COL2ROW',
  matrix_pins: { rows: ['D4', 'C6'], cols: ['F4', 'F5', 'F6'] },
  encoder: { rotary: [{ pin_a: 'B4', pin_b: 'B5' }] },
  split: { enabled: true, matrix_pins: { right: { rows: ['D4', 'C6'], cols: ['F6', 'F5', 'F4'] } } },
  layouts: {
    LAYOUT: {
      layout: [
        // Out of order on purpose: keys are read left to right whatever order QMK lists them in.
        { matrix: [0, 1], x: 1, y: 0 },
        { matrix: [0, 0], x: 0, y: 0 },
        { matrix: [0, 2], x: 2, y: 0 },
        { matrix: [1, 1], x: 1, y: 1 },
        { matrix: [2, 2], x: 5, y: 0 },
        { matrix: [2, 1], x: 6, y: 0 },
        { matrix: [2, 0], x: 7, y: 0 },
        { matrix: [3, 1], x: 6, y: 1 },
      ],
    },
  },
}

describe('deepMerge', () => {
  it('merges objects key by key, the later winning', () => {
    expect(deepMerge({ a: 1, b: { c: 2, d: 3 } }, { b: { c: 4 }, e: 5 })).toEqual({ a: 1, b: { c: 4, d: 3 }, e: 5 })
  })
  it('replaces lists whole', () => {
    expect(deepMerge({ rows: ['A', 'B'] }, { rows: ['C'] })).toEqual({ rows: ['C'] })
  })
})

/** QMK's names as they are, for checking what is read where. */
const same = (pin: string) => pin

/** The split above, listed to be read from QMK. */
const tiny: Keyboard = { source: 'qmk', folder: 'tiny', socket: 'promicro' }

/** The entries of a keyboard listed to be read from QMK, its data as given. */
const qmkEntries = (keyboard: Keyboard, qmk: QmkKeyboardJson, rename: (pin: string) => string) =>
  wiringToEntries(keyboard, renamePins(wiringFromQmk(keyboard.folder, qmk), rename))

describe('wiringToEntries, from QMK', () => {
  it('gives each half its keys row by row, left to right, with their pins', () => {
    const [entry] = qmkEntries(tiny, split, same)
    expect(entry).toMatchObject({ source: 'qmk', folder: 'tiny', socket: 'promicro', id: 'tiny', name: 'Tiny', layout: 'LAYOUT' })
    expect(entry.halves.map((half) => half.diodes)).toEqual(['Col2Row', 'Col2Row'])
    expect(entry.halves[0].rows).toEqual([
      [['D4', 'F4'], ['D4', 'F5'], ['D4', 'F6']],
      [['C6', 'F5']],
    ])
    // The right half's rows come after the left's in the matrix, and use its own pins.
    expect(entry.halves[1].rows).toEqual([
      [['D4', 'F4'], ['D4', 'F5'], ['D4', 'F6']],
      [['C6', 'F5']],
    ])
  })

  it('records ROW2COL diode direction and refuses matrix keyboards without diode_direction', () => {
    const [entry] = qmkEntries(tiny, { ...split, diode_direction: 'ROW2COL' }, same)
    expect(entry.halves.map((half) => half.diodes)).toEqual(['Row2Col', 'Row2Col'])
    expect(() => qmkEntries(tiny, { ...split, diode_direction: undefined }, same)).toThrow(/diode_direction/)
  })

  it('gives the right half the left half’s knobs when it has none of its own', () => {
    const [entry] = qmkEntries(tiny, split, same)
    expect(entry.halves.map((half) => half.knobs)).toEqual([[['B4', 'B5']], [['B4', 'B5']]])
  })

  it('names the pins of keys and knobs as it is told', () => {
    const [entry] = qmkEntries(tiny, split, (pin) => `<${pin}>`)
    expect(entry.halves[0].rows[0][0]).toEqual(['<D4>', '<F4>'])
    expect(entry.halves[0].knobs).toEqual([['<B4>', '<B5>']])
  })

  it('names one entry per layout when there are several', () => {
    const two: QmkKeyboardJson = { ...split, layouts: { LAYOUT_big: split.layouts.LAYOUT, LAYOUT_small: { layout: split.layouts.LAYOUT.layout.slice(0, 3) } } }
    expect(qmkEntries(tiny, two, same).map((entry) => entry.id)).toEqual(['tiny:big', 'tiny:small'])
  })

  it('reads keys with a pin of their own', () => {
    const direct: QmkKeyboardJson = {
      keyboard_name: 'Pads',
      processor: 'RP2040',
      matrix_pins: { direct: [['GP1', 'GP2', null]] },
      layouts: { LAYOUT: { layout: [{ matrix: [0, 1], x: 1, y: 0 }, { matrix: [0, 0], x: 0, y: 0 }] } },
    }
    const [entry] = qmkEntries({ source: 'qmk', folder: 'pads', socket: 'onboard' }, direct, same)
    expect(entry.halves).toEqual([{ rows: [[['GP1'], ['GP2']]] }])
  })

  it('refuses a key on a crossing without a pin', () => {
    const broken: QmkKeyboardJson = { ...split, matrix_pins: { direct: [[null]] }, split: undefined, layouts: { LAYOUT: { layout: [{ matrix: [0, 0], x: 0, y: 0 }] } } }
    expect(() => qmkEntries(tiny, broken, same)).toThrow(/no pin/)
  })

  it('makes one entry of layouts with the same keys', () => {
    const { layout } = split.layouts.LAYOUT
    // The same keys listed in another order are the same build of the keyboard.
    const three: QmkKeyboardJson = { ...split, layouts: { LAYOUT_big: { layout }, LAYOUT_also_big: { layout: [...layout].reverse() }, LAYOUT_small: { layout: layout.slice(0, 3) } } }
    expect(qmkEntries(tiny, three, same).map((entry) => entry.layout)).toEqual(['LAYOUT_big', 'LAYOUT_small'])
  })

  it('names a keyboard by its folder where QMK gives it no name, and leaves it to be reviewed', () => {
    const [entry] = qmkEntries({ ...tiny, folder: 'vendor/tiny' }, { ...split, keyboard_name: '' }, same)
    expect(entry).toMatchObject({ name: 'tiny', reviewed: false })
  })
})

describe('assertListedSocket', () => {
  it('passes a socket QMK agrees with, or does not name', () => {
    expect(() => assertListedSocket(tiny, split)).not.toThrow()
    expect(() => assertListedSocket({ ...tiny, socket: 'zero' }, { ...split, development_board: undefined })).not.toThrow()
  })
  it('refuses a socket QMK puts it in another of, and a chip on its own board that is not an RP2040', () => {
    expect(() => assertListedSocket({ ...tiny, socket: 'elite_c' }, split)).toThrow(/QMK puts it in a promicro socket, not elite_c/)
    expect(() => assertListedSocket({ ...tiny, socket: 'onboard' }, { ...split, development_board: undefined, processor: 'STM32F401' })).toThrow(/STM32F401/)
    expect(() => assertListedSocket({ ...tiny, socket: 'onboard' }, { ...split, development_board: undefined, processor: 'RP2040' })).not.toThrow()
  })
})

describe('assertQmkKeyboardJson', () => {
  it('passes QMK data as this script reads it, a pin left out as null', () => {
    const pins = { rows: ['D4', 'C6'], cols: ['F4', 'F5', null] }
    expect(() => assertQmkKeyboardJson('tiny', { ...split, matrix_pins: pins })).not.toThrow()
  })

  it('names the folder and where in its data the first field it cannot read is', () => {
    const layout = [{ matrix: [0, 0], x: 0 }]
    expect(() => assertQmkKeyboardJson('tiny', { ...split, layouts: { LAYOUT: { layout } } })).toThrow(/^tiny: QMK's layouts\.LAYOUT\.layout\[0\] /)
    expect(() => assertQmkKeyboardJson('tiny', { ...split, diode_direction: 'COL2ROW_ish' })).toThrow(/diode_direction/)
    expect(() => assertQmkKeyboardJson('tiny', { ...split, matrix_pins: undefined })).toThrow(/matrix_pins/)
  })
})

describe('matrixSize', () => {
  it('counts both halves of a split', () => {
    expect(matrixSize(split)).toEqual({ rows: 4, cols: 3 })
  })
})

describe('sortedKeys', () => {
  it('sorts the keys of every object, however deep, and leaves lists in their order', () => {
    const sorted = sortedKeys({ b: 1, a: [{ d: 2, c: 3 }, 0] })
    expect(JSON.stringify(sorted)).toBe('{"a":[{"c":3,"d":2},0],"b":1}')
  })
})

describe('formatKeyboardsJson', () => {
  const entry = qmkEntries(tiny, split, same)[0]
  const text = formatKeyboardsJson({ keyboards: [entry] })
  it('reads back as the same data', () => {
    expect(JSON.parse(text)).toEqual({ keyboards: [entry] })
  })
  it('puts each row on a line, and short lists on one line whole', () => {
    expect(text).toContain('\n            [["D4", "F4"], ["D4", "F5"], ["D4", "F6"]],\n')
    expect(text).toContain('"knobs": [["B4", "B5"]]')
  })
  it('keeps the keys in the order they come in', () => {
    expect(formatKeyboardsJson({ b: 1, a: 2 })).toBe('{\n  "b": 1,\n  "a": 2\n}')
  })
})

describe('parseConverterPads', () => {
  it('puts each pad in its place down an edge, pads without a pin counted, and nothing else', () => {
    const defs = '// Left side (front)\n#define D3 0U\n//      GND\n#define D1 2U\n\n// Right side (front)\n//      RAW\n#define F4 29U\n\n// Bottom row\n#define B7 12U\n\n// LEDs\n#define D5 17U\n'
    expect(parseConverterPads(defs)).toEqual([
      { name: 'D3', place: 'L1', pin: 0 },
      { name: 'GND', place: 'L2' },
      { name: 'D1', place: 'L3', pin: 2 },
      { name: 'RAW', place: 'R1' },
      { name: 'F4', place: 'R2', pin: 29 },
      { name: 'B7', place: 'B1', pin: 12 },
    ])
  })
})

describe('controllersFromConverters', () => {
  const defs = (r1: number) => `// Left side (front)\n#define D3 0U\n// Right side (front)\n#define F4 ${r1}U\n// LEDs\n#define D5 12U\n`
  it('makes one entry of the converters with the same pins in the same places, with the names of those standing for them', () => {
    const controllers = controllersFromConverters([
      { folder: 'promicro_to_rp2040_ce', mk: 'MCU := RP2040', defs: defs(29) },
      { folder: 'promicro_to_other_led', mk: 'MCU := RP2040', defs: defs(29).replace('12U', '13U') },
      { folder: 'promicro_to_kb2040', mk: 'MCU := RP2040', defs: defs(18) },
      { folder: 'promicro_to_elite_pi', pre: 'CONVERTER:=platforms/chibios/converters/promicro_to_rp2040_ce\nACTIVE_CONVERTER:=rp2040_ce' },
      { folder: 'elite_c_to_rp2040_ce', mk: 'MCU := RP2040', defs: defs(29) },
      { folder: 'promicro_to_proton_c', mk: 'MCU = STM32F303', defs: '#define B1 PAL_LINE(GPIOB, 13)' },
    ])
    expect(controllers).toEqual([
      { socket: 'promicro', names: ['elite_pi', 'other_led', 'rp2040_ce'], pins: { L1: 0, R1: 29 } },
      { socket: 'promicro', names: ['kb2040'], pins: { L1: 0, R1: 18 } },
      { socket: 'elite_c', names: ['rp2040_ce'], pins: { L1: 0, R1: 29 } },
    ])
  })
})

describe('socketPlaceByChipPin', () => {
  it('puts each pin of a board of the app’s in its place', () => {
    const zero = socketPlaceByChipPin(BOARDS.find((board) => board.id === 'rp2040-zero')!)
    // Its left edge starts with 5V, GND and 3V3; GP29 is the fourth pad. GP13 is the first along the bottom.
    expect([zero.get(29), zero.get(0), zero.get(13)]).toEqual(['L4', 'R1', 'B1'])
  })
})

describe('wiringToEntries, from ZMK', () => {
  // A split of two keys a half and one turned thumb key each, as ZMK's board files have it.
  const shared = `
    matrix_transform0: keymap_transform_0 {
        compatible = "zmk,matrix-transform";
        map = <
            RC(0,0) RC(0,1)          RC(0,3) RC(0,4)
                    RC(1,2)  RC(1,5)
        >;
    };
    keys
        = <&key_physical_attrs 100 100    0    0       0     0     0>
        , <&key_physical_attrs 100 100  100    0       0     0     0>
        , <&key_physical_attrs 100 100  400    0       0     0     0>
        , <&key_physical_attrs 100 100  500    0       0     0     0>
        , <&key_physical_attrs 100 100  200  100    3000   250   150>
        , <&key_physical_attrs 100 100  300  100 (-3000)   250   150>
        ;`
  const half = (cols: string, offset = '', diodes = 'col2row') => `${offset}
    &kscan0 {
        diode-direction = "${diodes}";
        row-gpios
            = <&gpio0 26 (GPIO_ACTIVE_HIGH | GPIO_PULL_DOWN)> // ROW1
            , <&gpio1 9 (GPIO_ACTIVE_HIGH | GPIO_PULL_DOWN)> // ROW2
            ;
        col-gpios = ${cols};
    };`
  const left = half('<&gpio1 8 GPIO_ACTIVE_HIGH>, <&gpio1 4 GPIO_ACTIVE_HIGH>, <&gpio0 2 GPIO_ACTIVE_HIGH>')
  const right = half('<&gpio0 2 GPIO_ACTIVE_HIGH>, <&gpio1 4 GPIO_ACTIVE_HIGH>, <&gpio1 8 GPIO_ACTIVE_HIGH>', '&matrix_transform0 { col-offset = <3>; };', 'row2col')

  it('gives each half its keys with nRF52840 pin names, diode direction, and the turned ones in a row after the rest', () => {
    const keyboard: Keyboard = { source: 'zmk', folder: 'tiny/split', socket: 'onboard' }
    const [entry] = wiringToEntries(keyboard, wiringFromZmk('Tiny', shared, [left, right]))
    expect(entry).toMatchObject({ source: 'zmk', folder: 'tiny/split', id: 'tiny/split', name: 'Tiny', layout: 'matrix_transform0' })
    expect(entry.halves.map((h) => h.diodes)).toEqual(['Col2Row', 'Row2Col'])
    expect(entry.halves[0].rows).toEqual([[['P0.26', 'P1.08'], ['P0.26', 'P1.04']], [['P1.09', 'P0.02']]])
    // The right half's columns start at its col-offset.
    expect(entry.halves[1].rows).toEqual([[['P0.26', 'P0.02'], ['P0.26', 'P1.04']], [['P1.09', 'P1.08']]])
  })

  it('refuses a keyboard in a socket: a shield, not read yet', () => {
    const shield: Keyboard = { source: 'zmk', folder: 'tiny/split', socket: 'promicro' }
    expect(() => new ZmkSource('/no/zmk').read(shield)).toThrow(/shield/)
  })
})

describe('halfBoardNames', () => {
  it('reads the boards of the halves from the siblings, else the board is the keyboard', () => {
    expect(halfBoardNames('glove80', 'name: Glove80\nsiblings:\n  - glove80_lh\n  - glove80_rh\nboards:\n  - x\n')).toEqual(['glove80_lh', 'glove80_rh'])
    expect(halfBoardNames('blok', 'name: Blok\nfeatures:\n  - keys\n')).toEqual(['blok'])
  })
})

describe('keyboards.json', () => {
  const { keyboards } = data as unknown as { keyboards: Entry[] }
  it('names every pin as its socket does', () => {
    // Onboard, as the chip names them: an RP2040's or an nRF52840's.
    const named: Record<string, RegExp> = {
      promicro: /^[LR]\d+$/,
      elite_c: /^[LRB]\d+$/,
      zero: /^[LRB]\d+$/,
      pico: /^[LR]\d+$/,
      xiao: /^[LR]\d+$/,
      onboard: /^(GP\d+|P[01]\.\d\d)$/,
    }
    for (const keyboard of keyboards) {
      const pins = keyboard.halves.flatMap((half) => [...half.rows.flat(2), ...(half.knobs ?? []).flat()])
      expect(pins.filter((pin) => !named[keyboard.socket].test(pin)), keyboard.id).toEqual([])
    }
  })

  it('has each key once a half, with one pin or two, and diodes on every matrix half', () => {
    for (const keyboard of keyboards) {
      for (const half of keyboard.halves) {
        const keys = half.rows.flat()
        expect(keys.every((pins) => pins.length === 1 || pins.length === 2), keyboard.id).toBe(true)
        expect(new Set(keys.map((pins) => pins.join())).size, keyboard.id).toBe(keys.length)
        const hasMatrix = keys.some((pins) => pins.length === 2)
        if (hasMatrix) expect(['Col2Row', 'Row2Col', 'Both'], keyboard.id).toContain(half.diodes)
        else expect(half.diodes, keyboard.id).toBeUndefined()
      }
    }
  })
})

describe('keyboard-report', () => {
  it('computes left, right, total, keys, and percentage for every keyboard and formats an aligned Markdown table', () => {
    const catalog = data as unknown as ReportCatalog
    const rows = buildReportRows(catalog, BOARDS, matchKnown)
    expect(rows).toHaveLength(catalog.keyboards.length)
    const silakka = rows.find((row) => row.id === 'silakka54')!
    // One key on each half: the setup asks for one on the second half before it skips the rest.
    expect(silakka).toMatchObject({ left: 1, right: 1, total: 2, keys: 54 })
    expect(silakka.percent).toBeCloseTo((2 / 54) * 100, 5)
    const cheapino = rows.find((row) => row.id === 'cheapino2')!
    expect(cheapino).toMatchObject({ left: 1, right: undefined, total: 1, keys: 36 })
    const markdown = formatReportMarkdown(rows)
    const tableLines = markdown.split('\n').filter((line) => line.startsWith('|'))
    expect(tableLines).toHaveLength(rows.length + 2)
    // Every table line has the same aligned width.
    expect(new Set(tableLines.map((line) => line.length)).size).toBe(1)
  })
})

describe('parseCliArgs', () => {
  it('requires at least one of --qmk or --zmk and rejects positional arguments', () => {
    expect(() => parseCliArgs([])).toThrow(/Missing required source path/)
    expect(() => parseCliArgs(['/tmp/qmk'])).toThrow()
  })

  it('accepts --qmk, --zmk, both, or --help', () => {
    expect(parseCliArgs(['--qmk', '/tmp/qmk'])).toEqual({ qmk: '/tmp/qmk', vial: undefined, zmk: undefined })
    expect(parseCliArgs(['--zmk', '/tmp/zmk'])).toEqual({ qmk: undefined, vial: undefined, zmk: '/tmp/zmk' })
    expect(parseCliArgs(['--qmk', '/tmp/qmk', '--zmk', '/tmp/zmk'])).toEqual({ qmk: '/tmp/qmk', vial: undefined, zmk: '/tmp/zmk' })
    expect(parseCliArgs(['--vial', '/tmp/vial'])).toEqual({ qmk: undefined, vial: '/tmp/vial', zmk: undefined })
    expect(parseCliArgs(['--help'])).toEqual({ help: true })
  })
})
