// Generates a Markdown report (docs/keyboards-report.md) showing how many keys
// each keyboard in src/lib/keyboards.json needs before matchKnown uniquely
// identifies it (the only match, controller pins and side settled):
//   - pressing keys in order on the left half only
//   - pressing keys in order on the right half only (split keyboards)
//   - as the wizard asks for them before it offers to skip the rest: keys on
//     the left half until it is settled, then on the right half until that is
//   - total keys and percentage of total keys needed
//
// Run directly:
//   node scripts/keyboards/report.ts [out.md]
//
// Also called automatically by scripts/keyboards/import.ts after updating keyboards.json.
/// <reference types="node" />
import { readFileSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Board } from '../../src/lib/boards'
import type { KeySignature } from '../../src/lib/infer'
import type { Controller, KnownKeyboard, Match } from '../../src/lib/known'
import type { Mcu } from '../../src/lib/protocol'

export interface ReportRow {
  id: string
  name: string
  socket: string
  /** Keys needed pressing only the left half (or the only half on a one-piece keyboard). */
  left: number | null
  /** Keys needed pressing only the right half; undefined for one-piece keyboards, null if never uniquely identified. */
  right: number | null | undefined
  /** Keys needed pressing in normal wizard order (left half, then right half). */
  total: number | null
  /** Total number of keys on the keyboard. */
  keys: number
  /** Percentage of total keys needed (`total / keys * 100`), or null if never uniquely identified. */
  percent: number | null
  /** Brief reason when a side or the whole keyboard does not uniquely identify. */
  note: string
}

export interface ReportCatalog {
  keyboards: KnownKeyboard[]
  controllers: Controller[]
}

type MatchFn = (pressed: KeySignature[][], mcu: Mcu, catalog?: ReportCatalog) => Match[]

/** Default location of the generated report in the repository. */
export const DEFAULT_REPORT_PATH = fileURLToPath(new URL('../../../docs/keyboards-report.md', import.meta.url))
const KEYBOARDS_JSON_PATH = fileURLToPath(new URL('../../src/lib/keyboards.json', import.meta.url))

function chipPinByPlace(boards: Board[], id: string): Record<string, number> {
  const board = boards.find((each) => each.id === id)
  if (!board) throw new Error(`missing board ${id}`)
  const pins: Record<string, number> = {}
  for (const [edge, pads] of [
    ['L', board.left],
    ['R', board.right],
    ['B', board.bottom ?? []],
  ] as const) {
    pads.forEach((pad, at) => {
      if (pad.pin !== undefined) pins[`${edge}${at + 1}`] = pad.pin
    })
  }
  return pins
}

function mcuFromPinNames(keyboard: KnownKeyboard): 'Rp2040' | 'Nrf52840' {
  return keyboard.halves[0].rows[0][0][0].startsWith('P') ? 'Nrf52840' : 'Rp2040'
}

/**
 * Simulates pressing every key of a keyboard in order on the default reference
 * controller for its socket (Elite-Pi / rp2040_ce for Pro Micro & Elite-C,
 * RP2040-Zero, Pico, XIAO RP2040, or native chip pins).
 */
function simulatePressingEveryKey(keyboard: KnownKeyboard, controllers: Controller[], boards: Board[]): KeySignature[][] {
  const socketPins: Record<string, Record<string, number>> = {
    promicro: controllers.find((c) => c.socket === 'promicro' && c.names.includes('rp2040_ce'))?.pins ?? {},
    elite_c: controllers.find((c) => c.socket === 'elite_c' && c.names.includes('rp2040_ce'))?.pins ?? {},
    zero: chipPinByPlace(boards, 'rp2040-zero'),
    pico: chipPinByPlace(boards, 'pico'),
    xiao: chipPinByPlace(boards, 'xiao-rp2040'),
  }
  const chipPin = (name: string): number => {
    if (keyboard.socket !== 'onboard') {
      const pin = socketPins[keyboard.socket]?.[name]
      if (pin === undefined) throw new Error(`${keyboard.id}: no pin for ${name} on ${keyboard.socket}`)
      return pin
    }
    const nrf = /^P(\d)\.(\d+)$/.exec(name)
    return nrf ? Number(nrf[1]) * 32 + Number(nrf[2]) : Number(name.replace('GP', ''))
  }
  return keyboard.halves.map((half) => {
    const rowsDriven = half.diodes !== 'Row2Col'
    return half.rows.flat().map((pins): KeySignature => {
      const [a, b] = pins.map(chipPin)
      return b === undefined ? { kind: 'ground', pin: a } : { kind: 'link', driven: rowsDriven ? a : b, sensed: rowsDriven ? b : a, diode: true }
    })
  })
}

/** Uniquely identified as the sole matching keyboard with controller and half order settled. */
function isOnlyMatch(matches: Match[], id: string): boolean {
  return matches.length === 1 && matches[0].keyboard.id === id && matches[0].settled
}

function explainNoUniqueMatch(matches: Match[], id: string): string {
  const own = matches.find((each) => each.keyboard.id === id)
  if (!own) return 'no match'
  const notes: string[] = []
  if (!own.settled) notes.push('controller/side unsettled')
  const others = matches.filter((each) => each.keyboard.id !== id).map((each) => each.keyboard.id)
  if (others.length) notes.push(`ties ${others.join(', ')}`)
  return notes.join('; ')
}

/** Computes identification counts for every keyboard in `catalog`, respecting `minKeys` (default 1, matching the wizard). */
export function buildReportRows(catalog: ReportCatalog, boards: Board[], match: MatchFn, minKeys = 1): ReportRow[] {
  return catalog.keyboards.map((keyboard) => {
    const mcu = mcuFromPinNames(keyboard)
    const all = simulatePressingEveryKey(keyboard, catalog.controllers, boards)
    const split = all.length === 2
    const keys = all.reduce((sum, half) => sum + half.length, 0)

    const firstUnique = (max: number, slice: (n: number) => KeySignature[][]): number | null => {
      for (let n = minKeys; n <= max; n++) {
        if (isOnlyMatch(match(slice(n), mcu, catalog), keyboard.id)) return n
      }
      return null
    }

    const left = firstUnique(all[0].length, (n) => (split ? [all[0].slice(0, n), []] : [all[0].slice(0, n)]))
    const right = split ? firstUnique(all[1].length, (n) => [all[1].slice(0, n), []]) : undefined
    // As the setup has it: keys on the left half until it is settled, then
    // keys on the right half until that is too; the rest can then be skipped.
    const then = left !== null && split ? firstUnique(all[1].length, (n) => [all[0].slice(0, left), all[1].slice(0, n)]) : null
    const total = !split ? left : left !== null && then !== null ? left + then : firstUnique(keys, (n) => (n <= all[0].length ? [all[0].slice(0, n), []] : [all[0], all[1].slice(0, n - all[0].length)]))

    const notes: string[] = []
    if (total === null) {
      notes.push(explainNoUniqueMatch(match(all, mcu, catalog), keyboard.id))
    } else {
      if (left === null) notes.push(`left: ${explainNoUniqueMatch(match(split ? [all[0], []] : [all[0]], mcu, catalog), keyboard.id)}`)
      if (split && right === null) notes.push(`right: ${explainNoUniqueMatch(match([all[1], []], mcu, catalog), keyboard.id)}`)
    }

    return {
      id: keyboard.id,
      name: keyboard.name,
      socket: keyboard.socket === 'onboard' ? mcu.toLowerCase() : keyboard.socket,
      left,
      right,
      total,
      keys,
      percent: total === null ? null : (total / keys) * 100,
      note: notes.join('; '),
    }
  })
}

/** Formats the report as a Markdown document with whitespace-aligned table cells. */
export function formatReportMarkdown(rows: ReportRow[]): string {
  const num = (value: number | null | undefined) => (value === undefined ? '-' : value === null ? 'never' : String(value))
  const pct = (value: number | null) => (value === null ? 'never' : `${value.toFixed(1)}%`)

  const headers = ['Keyboard', 'Name', 'Socket', 'Left', 'Right', 'Total', 'Keys', '% of Keys', 'Notes']
  const alignRight = [false, false, false, true, true, true, true, true, false]
  const body = rows.map((row) => [row.id, row.name, row.socket, num(row.left), num(row.right), num(row.total), String(row.keys), pct(row.percent), row.note])
  const widths = headers.map((header, col) => Math.max(header.length, ...body.map((line) => line[col].length)))
  const pad = (text: string, col: number) => (alignRight[col] ? text.padStart(widths[col]) : text.padEnd(widths[col]))
  const render = (cells: string[]) => `| ${cells.map(pad).join(' | ')} |`
  const divider = `| ${widths.map((w, col) => (alignRight[col] ? `${'-'.repeat(w - 1)}:` : '-'.repeat(w))).join(' | ')} |`

  const identified = rows.filter((row) => row.percent !== null)
  const avgPct = identified.length ? identified.reduce((sum, row) => sum + row.percent!, 0) / identified.length : 0
  const maxKeys = identified.length ? Math.max(...identified.map((row) => row.total!)) : 0

  return [
    '# Keyboard Identification Report',
    '',
    'Generated from `app/src/lib/keyboards.json` by `app/scripts/keyboards/report.ts`.',
    '',
    '- **Left / Right / Total**: minimum keys pressed in row-by-row, left-to-right order until `matchKnown` narrows to a single settled keyboard (`Total` follows one way of pressing them, not the fewest there can be: keys on the left half until it is settled, then keys on the right half until that is too, after which the setup offers to skip the rest; `-` = one-piece keyboard; `never` = does not uniquely settle on that side alone).',
    '- **Reference controllers**: `rp2040_ce` (Elite-Pi / Helios) for `promicro`/`elite_c`, `rp2040-zero` for `zero`, `pico` for `pico`, `xiao-rp2040` for `xiao`, and native chip pins for on-board MCUs.',
    '',
    render(headers),
    divider,
    ...body.map(render),
    '',
    `Summary: ${identified.length}/${rows.length} keyboards uniquely identified in wizard order (avg ${avgPct.toFixed(1)}% of keys, max ${maxKeys} keys).`,
    '',
  ].join('\n')
}

let hooksRegistered = false
/** Allows plain Node to import app/src/lib/*.ts modules with extensionless TS imports and JSON imports. */
function ensureNodeHooks() {
  if (hooksRegistered) return
  hooksRegistered = true
  registerHooks({
    resolve(specifier, context, next) {
      try {
        return next(specifier, context)
      } catch (error) {
        if (specifier.startsWith('.') && !specifier.endsWith('.json')) return next(`${specifier}.ts`, context)
        throw error
      }
    },
    load(url, context, next) {
      if (url.endsWith('.json')) {
        return { format: 'module', source: `export default ${readFileSync(fileURLToPath(url), 'utf8')}`, shortCircuit: true }
      }
      return next(url, context)
    },
  })
}

/** Reads `app/src/lib/keyboards.json` and writes the Markdown report, overwriting any existing file. */
export async function writeReport(outPath = DEFAULT_REPORT_PATH): Promise<ReportRow[]> {
  ensureNodeHooks()
  const [{ BOARDS }, { matchKnown }] = await Promise.all([
    import(new URL('../../src/lib/boards.ts', import.meta.url).href) as Promise<typeof import('../../src/lib/boards')>,
    import(new URL('../../src/lib/known.ts', import.meta.url).href) as Promise<typeof import('../../src/lib/known')>,
  ])
  const catalog = JSON.parse(readFileSync(KEYBOARDS_JSON_PATH, 'utf8')) as ReportCatalog
  const rows = buildReportRows(catalog, BOARDS, matchKnown)
  writeFileSync(outPath, formatReportMarkdown(rows))
  return rows
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reportFile = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_REPORT_PATH
  const rows = await writeReport(reportFile)
  console.log(`Wrote report for ${rows.length} keyboards to ${reportFile}`)
}
