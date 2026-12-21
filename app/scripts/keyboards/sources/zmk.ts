// ZMK's keyboards: a board folder's devicetree files, read as wiring.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Controller, Keyboard, Source } from './keyboard.ts'
import type { Diodes, Wiring } from './wiring.ts'

const fail = (message: string): never => {
  throw new Error(message)
}

/** An nRF52840 pin as ZMK's `&gpio1 8` names it: P1.08. */
const nrfPinName = (port: string, pin: string) => `P${port}.${pin.padStart(2, '0')}`

/** The pins of a kscan list, such as `row-gpios`, in order. */
export function parseGpioList(dts: string, list: string): string[] {
  const found = new RegExp(`${list}\\s*=([^;]*);`).exec(dts)
  if (!found) throw new Error(`no ${list}`)
  return [...found[1].matchAll(/<&gpio(\d)\s+(\d+)/g)].map(([, port, pin]) => nrfPinName(port, pin))
}

/** The matrix transform's key positions, one list per line of its map, as [row, column]. */
export function parseTransformRows(dts: string): [number, number][][] {
  const map = /compatible = "zmk,matrix-transform";[^]*?map = <([^>]*)>/.exec(dts)
  if (!map) throw new Error('no matrix transform')
  return map[1]
    .split('\n')
    .map((line) => [...line.matchAll(/RC\((\d+),\s*(\d+)\)/g)].map(([, row, col]) => [Number(row), Number(col)] as [number, number]))
    .filter((line) => line.length)
}

/** The label of the matrix transform, as a keyboard's config names it: matrix_transform0, default_transform. */
export function parseTransformLabel(dts: string): string {
  const found = /(\w+)\s*:\s*[\w-]+\s*\{\s*compatible = "zmk,matrix-transform";/.exec(dts)
  if (!found) throw new Error('no matrix transform')
  return found[1]
}

/** Each key position's turn in the physical layout, in hundredths of a degree. */
export function parseKeyRotations(dts: string): number[] {
  return [...dts.matchAll(/&key_physical_attrs([^>]*)>/g)].map(([, values]) => Number(values.trim().split(/\s+/)[4].replace(/[()]/g, '')))
}

/** The kscan's diode direction, from the half's .dts or the shared .dtsi. */
export function parseDiodeDirection(dts: string, shared = ''): Diodes {
  const found = /diode-direction\s*=\s*"(col2row|row2col)"/.exec(dts) ?? /diode-direction\s*=\s*"(col2row|row2col)"/.exec(shared)
  if (!found) throw new Error('no diode-direction')
  return found[1] === 'row2col' ? 'Row2Col' : 'Col2Row'
}

/** The boards of a keyboard's halves, left first: its .zmk.yml's siblings, or the keyboard itself where it is one piece. */
export function halfBoardNames(id: string, yml: string): string[] {
  const siblings = /^siblings:\n((?:\s+-\s*\S+\n?)+)/m.exec(yml)?.[1]
  return siblings ? [...siblings.matchAll(/-\s*(\S+)/g)].map(([, board]) => board) : [id]
}

/**
 * A ZMK keyboard's wiring, from its board's files: its name, its .dtsi files
 * together, and each half's .dts, left first. The layout is its first matrix
 * transform. Each half's
 * keys come in the order of the transform's lines, left to right. Turned
 * keys (a thumb cluster) come after the rest, a row for each line they were
 * on, as the wizard has them pressed. In a split, the right half's matrix
 * columns come after its col-offset.
 */
export function wiringFromZmk(name: string, shared: string, halves: string[]): Wiring {
  const lines = parseTransformRows(shared)
  const turns = parseKeyRotations(shared)
  let position = 0
  const keys = lines.map((line) => line.map(([row, col]) => ({ row, col, turned: !!turns[position++] })))
  const wired = halves.map((dts) => {
    const rows = parseGpioList(dts, 'row-gpios')
    const cols = parseGpioList(dts, 'col-gpios')
    const offset = Number(/col-offset = <(\d+)>/.exec(dts)?.[1] ?? 0)
    const mine = keys.map((line) => line.filter(({ col }) => col >= offset && col < offset + cols.length))
    const flat = mine.map((line) => line.filter((key) => !key.turned))
    const turned = mine.map((line) => line.filter((key) => key.turned))
    const ordered = [...flat, ...turned].filter((line) => line.length)
    const cells = ordered.map((line) => line.map(({ row, col }): [number, number] => [row, col - offset]))
    return { half: { pins: { rows, cols }, diodes: parseDiodeDirection(dts, shared), knobs: [] }, cells }
  })
  return {
    name,
    halves: wired.map(({ half }) => half),
    layouts: [{ name: parseTransformLabel(shared), halves: wired.map(({ cells }) => cells) }],
  }
}

/** ZMK's tree: its boards, read as wiring, their pins named as the chip names them. */
export class ZmkSource implements Source {
  /** The tree's folder. */
  readonly dir: string

  constructor(dir: string) {
    this.dir = dir
  }

  /** A keyboard with its chip on its own board, from the files of its board folder. */
  read({ folder, socket }: Keyboard): Wiring {
    if (socket !== 'onboard') fail(`${folder}: a ZMK keyboard in a ${socket} socket is a shield, which is not read yet`)
    const dir = join(this.dir, 'app', 'boards', folder)
    const shared = readdirSync(dir)
      .filter((file) => file.endsWith('.dtsi'))
      .map((file) => readFileSync(join(dir, file), 'utf8'))
      .join('\n')
    const id = folder.split('/').pop() ?? folder
    const yml = readFileSync(join(dir, `${id}.zmk.yml`), 'utf8')
    const name = /^name:\s*(.+)$/m.exec(yml)?.[1].trim() ?? folder
    const halves = halfBoardNames(id, yml).map((half) => readFileSync(join(dir, `${half}.dts`), 'utf8'))
    return wiringFromZmk(name, shared, halves)
  }

  /** None: ZMK has no converters. */
  controllers(): Controller[] {
    return []
  }
}
