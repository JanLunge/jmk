// Key shapes for drawing the keyboard, and ways to produce them.

import { keyCount } from './definition'
import type { KeyGeometry, KeyRect, MatrixConfig } from './protocol'

export const UNIT = 100
export const NO_KEY: KeyGeometry = { x: 0, y: 0, w: 0, h: 0, r: 0 }

export const hasKey = (key: KeyGeometry | undefined): key is KeyGeometry => !!key && key.w > 0

/**
 * A plain grid, used until the user arranges the keys. `populated` lists the
 * positions that have a switch. A board with several groups of switches gets
 * one grid under the other.
 */
export function gridLayout(wiring: MatrixConfig | MatrixConfig[], populated?: number[]): KeyGeometry[] {
  const present = populated ? new Set(populated) : undefined
  const layout: KeyGeometry[] = []
  let top = 0
  for (const part of Array.isArray(wiring) ? wiring : [wiring]) {
    const count = keyCount(part)
    const perRow = part !== 'None' && 'Matrix' in part ? part.Matrix.cols.length : Math.min(count, Math.max(1, Math.ceil(Math.sqrt(count * 2))))
    const base = layout.length
    let rows = 0
    for (let index = 0; index < count; index++) {
      if (present && !present.has(base + index)) {
        layout.push({ ...NO_KEY })
        continue
      }
      const row = Math.floor(index / perRow)
      rows = Math.max(rows, row + 1)
      layout.push({ x: (index % perRow) * UNIT, y: (top + row) * UNIT, w: UNIT, h: UNIT, r: 0 })
    }
    top += rows
  }
  return layout
}

export interface Bounds {
  x: number
  y: number
  w: number
  h: number
}

/** The switch a knob sits on in the picture: pressing the knob. -1 when it stands alone. */
export function knobKey(layout: KeyGeometry[], knobs: number[], knob: number): number {
  const at = layout[knob]
  if (!hasKey(at)) return -1
  return layout.findIndex((key, pos) => !knobs.includes(pos) && (['x', 'y', 'w', 'h', 'r'] as const).every((f) => key[f] === at[f]))
}

/** The rectangles a key is made of, before its rotation: its own, then its second one if it has one. */
export function parts(key: KeyGeometry): KeyRect[] {
  const own = { x: key.x, y: key.y, w: key.w, h: key.h }
  const second = key.second
  if (!second || second.w <= 0 || second.h <= 0) return [own]
  return [own, { x: key.x + second.x, y: key.y + second.y, w: second.w, h: second.h }]
}

/** Turns layout points around a key's centre (the centre of its first rectangle) by its angle. */
function turner(key: KeyGeometry, sign = 1): (x: number, y: number) => [number, number] {
  const cx = key.x + key.w / 2
  const cy = key.y + key.h / 2
  const angle = sign * (key.r / 10) * (Math.PI / 180)
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  return (x, y) => [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos]
}

/** Corners of a key's rectangles after rotation around its centre: four, or eight for a key made of two. */
export function corners(key: KeyGeometry): [number, number][] {
  const turn = turner(key)
  return parts(key).flatMap((part) =>
    [[part.x, part.y], [part.x + part.w, part.y], [part.x + part.w, part.y + part.h], [part.x, part.y + part.h]].map(([x, y]) => turn(x, y)),
  )
}

/** Whether a point of the layout lies on the key, either of its rectangles, as drawn turned. */
export function contains(key: KeyGeometry, x: number, y: number): boolean {
  if (!hasKey(key)) return false
  const [px, py] = turner(key, -1)(x, y)
  return parts(key).some((part) => px >= part.x && px <= part.x + part.w && py >= part.y && py <= part.y + part.h)
}

/** Whether a rectangle of the layout touches the key: the box around one of its turned rectangles reaches into it. */
export function touches(key: KeyGeometry, box: Bounds): boolean {
  const points = corners(key)
  return parts(key).some((_, index) => {
    const own = points.slice(index * 4, index * 4 + 4)
    const xs = own.map((p) => p[0])
    const ys = own.map((p) => p[1])
    return !(Math.max(...xs) < box.x || Math.min(...xs) > box.x + box.w || Math.max(...ys) < box.y || Math.min(...ys) > box.y + box.h)
  })
}

/**
 * A stepped key, like a stepped Caps Lock: its first rectangle, the raised
 * top, lies inside its second, the base, which shows beside it as a lower step.
 */
export function isStepped(key: KeyGeometry): boolean {
  const [top, base] = parts(key)
  if (!base) return false
  const inside = top.x >= base.x && top.y >= base.y && top.x + top.w <= base.x + base.w && top.y + top.h <= base.y + base.h
  return inside && (top.w < base.w || top.h < base.h)
}

/**
 * Where a key's legend goes: the larger of its two rectangles, so an ISO
 * Enter is labelled in its tall part; on a stepped key, its raised part.
 * Before rotation, like the key.
 */
export function labelBox(key: KeyGeometry): KeyRect {
  if (isStepped(key)) return parts(key)[0]
  return parts(key).reduce((best, part) => (part.w * part.h > best.w * best.h ? part : best))
}

/** How far an outline is drawn inside the key on each side. */
export type Inset = number | { top: number; right: number; bottom: number; left: number }

/**
 * The outline of a key as an SVG path, before its rotation: the edge around
 * both its rectangles together, drawn `inset` inside it with corners
 * rounded by `radius`. A plain key comes out as a rounded rectangle.
 */
export function outline(key: KeyRect & { second?: KeyRect }, inset: Inset = 0, radius = 0): string {
  const by = typeof inset === 'number' ? { top: inset, right: inset, bottom: inset, left: inset } : inset
  const rects = parts({ r: 0, ...key }).filter((part) => part.w > 0 && part.h > 0)
  return unionLoops(rects)
    .map((loop) => rounded(shrunk(loop, by), radius))
    .join(' ')
}

type Point = [number, number]
const sign = (value: number) => Math.sign(Math.round(value * 1000))

/** The edges around rectangles that may overlap, as loops of corners running clockwise on screen. */
function unionLoops(rects: KeyRect[]): Point[][] {
  const xs = [...new Set(rects.flatMap((part) => [part.x, part.x + part.w]))].sort((a, b) => a - b)
  const ys = [...new Set(rects.flatMap((part) => [part.y, part.y + part.h]))].sort((a, b) => a - b)
  const filled = (i: number, j: number) =>
    i >= 0 && j >= 0 && i < xs.length - 1 && j < ys.length - 1 &&
    rects.some((part) => part.x <= xs[i] && xs[i + 1] <= part.x + part.w && part.y <= ys[j] && ys[j + 1] <= part.y + part.h)
  // Every side of a filled cell with an empty one beyond it, the inside on its right.
  const edges = new Map<string, Point[]>()
  const add = (from: Point, to: Point) => {
    const at = from.join()
    edges.set(at, [...(edges.get(at) ?? []), to])
  }
  for (let i = 0; i < xs.length - 1; i++) {
    for (let j = 0; j < ys.length - 1; j++) {
      if (!filled(i, j)) continue
      const [l, r, t, b] = [xs[i], xs[i + 1], ys[j], ys[j + 1]]
      if (!filled(i, j - 1)) add([l, t], [r, t])
      if (!filled(i + 1, j)) add([r, t], [r, b])
      if (!filled(i, j + 1)) add([r, b], [l, b])
      if (!filled(i - 1, j)) add([l, b], [l, t])
    }
  }
  const loops: Point[][] = []
  for (const start of edges.keys()) {
    while (edges.get(start)?.length) {
      const loop: Point[] = []
      let at = start.split(',').map(Number) as Point
      for (;;) {
        const next = edges.get(at.join())?.pop()
        if (!next) break
        loop.push(at)
        at = next
      }
      // Corners in the middle of a straight edge are no corners.
      const corners = loop.filter((point, k) => {
        const before = loop[(k + loop.length - 1) % loop.length]
        const after = loop[(k + 1) % loop.length]
        return (point[0] - before[0]) * (after[1] - point[1]) !== (point[1] - before[1]) * (after[0] - point[0])
      })
      if (corners.length >= 4) loops.push(corners)
    }
  }
  return loops
}

/** A loop with each of its edges moved inwards: the top ones by `top`, and so on. */
function shrunk(loop: Point[], by: { top: number; right: number; bottom: number; left: number }): Point[] {
  // Running clockwise on screen, the inside of an edge going (dx, dy) lies towards (-dy, dx).
  const inward = (from: Point, to: Point): Point => [-sign(to[1] - from[1]), sign(to[0] - from[0])]
  const amount = ([nx, ny]: Point) => (ny > 0 ? by.top : ny < 0 ? by.bottom : nx > 0 ? by.left : by.right)
  return loop.map((point, k) => {
    const before = loop[(k + loop.length - 1) % loop.length]
    const after = loop[(k + 1) % loop.length]
    const a = inward(before, point)
    const b = inward(point, after)
    return [point[0] + a[0] * amount(a) + b[0] * amount(b), point[1] + a[1] * amount(a) + b[1] * amount(b)]
  })
}

/**
 * A closed path through the corners, each rounded by up to `radius`. The
 * curves are cubic, not arcs: browsers measure the box around an arc
 * loosely, and the picture is fitted and hit by that box.
 */
function rounded(loop: Point[], radius: number): string {
  const f = (value: number) => String(Math.round(value * 100) / 100)
  // How far along a corner's edges its control points lie, for a curve close to a quarter circle.
  const pull = 0.5523
  return (
    loop
      .map((point, k) => {
        const before = loop[(k + loop.length - 1) % loop.length]
        const after = loop[(k + 1) % loop.length]
        const back = Math.hypot(before[0] - point[0], before[1] - point[1])
        const ahead = Math.hypot(after[0] - point[0], after[1] - point[1])
        const q = Math.max(0, Math.min(radius, back / 2, ahead / 2))
        const from: Point = [point[0] + ((before[0] - point[0]) / back) * q, point[1] + ((before[1] - point[1]) / back) * q]
        const to: Point = [point[0] + ((after[0] - point[0]) / ahead) * q, point[1] + ((after[1] - point[1]) / ahead) * q]
        const start = `${k ? 'L' : 'M'} ${f(from[0])} ${f(from[1])}`
        if (!q) return start
        const c1 = from.map((value, axis) => value + (point[axis] - value) * pull)
        const c2 = to.map((value, axis) => value + (point[axis] - value) * pull)
        return `${start} C ${f(c1[0])} ${f(c1[1])} ${f(c2[0])} ${f(c2[1])} ${f(to[0])} ${f(to[1])}`
      })
      .join(' ') + ' Z'
  )
}

/** Shapes the layout editor offers for a key made of two rectangles, from keyboard-layout-editor. */
export const SHAPES = {
  'ISO Enter': { w: 125, h: 200, second: { x: -25, y: 0, w: 150, h: 100 } },
  'Big-ass Enter': { w: 150, h: 200, second: { x: -75, y: 100, w: 225, h: 100 } },
  'Stepped Caps Lock': { w: 125, h: 100, second: { x: 0, y: 0, w: 175, h: 100 } },
} satisfies Record<string, Pick<KeyGeometry, 'w' | 'h' | 'second'>>

/** The key's second rectangle, unless it adds nothing to the first: missing, empty or inside it. */
export function tidySecond(key: KeyGeometry): KeyGeometry {
  const second = key.second
  if (!second) return key
  const inside = second.x >= 0 && second.y >= 0 && second.x + second.w <= key.w && second.y + second.h <= key.h
  if (second.w > 0 && second.h > 0 && !inside) return key
  const { second: _, ...plain } = key
  return plain
}

export function bounds(keys: KeyGeometry[]): Bounds {
  const points = keys.filter(hasKey).flatMap(corners)
  if (!points.length) return { x: 0, y: 0, w: UNIT, h: UNIT }
  const xs = points.map((p) => p[0])
  const ys = points.map((p) => p[1])
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
}

/**
 * Read a layout in the format of keyboard-layout-editor.com ("raw data" or
 * downloaded JSON). Only position, size, rotation and a second rectangle
 * (`x2`, `y2`, `w2`, `h2`, as for an ISO Enter) are used.
 */
export function parseKle(text: string): KeyGeometry[] {
  let rows: unknown
  const trimmed = text.trim()
  try {
    rows = JSON.parse(trimmed)
  } catch {
    // The site's raw data omits the outer brackets and quotes around names.
    rows = JSON.parse(`[${trimmed.replace(/([{,])\s*([a-z][a-z0-9]*)\s*:/gi, '$1"$2":')}]`)
  }
  if (!Array.isArray(rows)) throw new Error('This does not look like a keyboard-layout-editor layout.')
  // A single row pasted on its own is a list of keys, not a list of rows.
  if (rows.some((item) => typeof item === 'string')) rows = [rows]
  const keys: KeyGeometry[] = []
  let y = 0
  let rotation = 0
  let originX = 0
  let originY = 0
  for (const row of rows as unknown[]) {
    if (!Array.isArray(row)) continue // the metadata object
    let x = originX
    let w = 1
    let h = 1
    // The second rectangle, as far as it was given: it lasts for one key, like the size.
    let second: { x?: number; y?: number; w?: number; h?: number } = {}
    for (const item of row) {
      if (typeof item === 'string') {
        keys.push(rotated({ x, y, w, h }, rotation, originX, originY, Object.keys(second).length ? second : undefined))
        x += w
        w = 1
        h = 1
        second = {}
        continue
      }
      if (item.r !== undefined) rotation = item.r
      if (item.rx !== undefined) {
        originX = item.rx
        x = originX
        y = originY
      }
      if (item.ry !== undefined) {
        originY = item.ry
        y = originY
      }
      x += item.x ?? 0
      y += item.y ?? 0
      w = item.w ?? w
      h = item.h ?? h
      for (const field of ['x', 'y', 'w', 'h'] as const) if (item[field + '2'] !== undefined) second[field] = item[field + '2']
    }
    y += 1
  }
  if (!keys.length) throw new Error('The layout contains no keys.')
  return keys
}

/**
 * Turn a KLE key (rotated around a shared origin) into ours (rotated around
 * its own centre). Its second rectangle sits where it did relative to the
 * first; both turn together, so that stays true after turning.
 */
export function rotated(
  key: { x: number; y: number; w: number; h: number },
  degrees: number,
  ox: number,
  oy: number,
  second?: { x?: number; y?: number; w?: number; h?: number },
): KeyGeometry {
  const angle = (degrees * Math.PI) / 180
  const cx = key.x + key.w / 2 - ox
  const cy = key.y + key.h / 2 - oy
  const nx = ox + cx * Math.cos(angle) - cy * Math.sin(angle)
  const ny = oy + cx * Math.sin(angle) + cy * Math.cos(angle)
  const shape: KeyGeometry = {
    x: Math.round((nx - key.w / 2) * UNIT),
    y: Math.round((ny - key.h / 2) * UNIT),
    w: Math.round(key.w * UNIT),
    h: Math.round(key.h * UNIT),
    r: Math.round(degrees * 10),
  }
  if (!second) return shape
  // Unset sizes are the key's own, as on keyboard-layout-editor.
  const { x = 0, y = 0, w = key.w, h = key.h } = second
  return tidySecond({ ...shape, second: { x: Math.round(x * UNIT), y: Math.round(y * UNIT), w: Math.round(w * UNIT), h: Math.round(h * UNIT) } })
}

/** Move the layout so its top-left corner sits at the origin. */
export function normalised(keys: KeyGeometry[]): KeyGeometry[] {
  const box = bounds(keys)
  return keys.map((key) => (hasKey(key) ? { ...key, x: Math.round(key.x - box.x), y: Math.round(key.y - box.y) } : key))
}

/**
 * The key after `pos` the way text is read: the nearest one to its right in
 * the same row, else the leftmost key of the row below. `undefined` after the
 * last key. A key counts as in the same row while its middle is within half a
 * key's height, so staggered columns still read as one row.
 */
export function nextInRow(layout: KeyGeometry[], pos: number): number | undefined {
  const here = layout[pos]
  if (!hasKey(here)) return undefined
  const middle = (key: KeyGeometry) => ({ x: key.x + key.w / 2, y: key.y + key.h / 2 })
  const keys = layout.flatMap((key, index) => (hasKey(key) && index !== pos ? [{ index, ...middle(key), h: key.h }] : []))
  const at = middle(here)
  const sameRow = (y: number, row: number, h: number) => Math.abs(y - row) < h / 2
  const leftmost = (list: typeof keys) => list.reduce<(typeof keys)[number] | undefined>((best, key) => (!best || key.x < best.x ? key : best), undefined)
  const right = keys.filter((key) => sameRow(key.y, at.y, here.h) && key.x > at.x)
  const nearest = leftmost(right)
  if (nearest) return nearest.index
  const below = keys.filter((key) => key.y > at.y && !sameRow(key.y, at.y, here.h))
  if (!below.length) return undefined
  const top = below.reduce((best, key) => (key.y < best.y ? key : best))
  return leftmost(below.filter((key) => sameRow(key.y, top.y, top.h)))!.index
}
