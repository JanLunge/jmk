<script setup lang="ts">
// Draws a keyboard from key shapes. Used everywhere a keyboard is shown:
// the keymap, the layout editor, the tester and the virtual boards.
import { computed, ref } from 'vue'
import { carriesKey } from '../lib/drag'
import type { Legend } from '../lib/keycodes'
import { bounds, hasKey, isStepped, knobKey, labelBox, outline, parts, UNIT, type Bounds } from '../lib/layout'
import type { KeyGeometry } from '../lib/protocol'

const props = withDefaults(
  defineProps<{
    layout: KeyGeometry[]
    /** What to print on the key at a position. */
    legend?: (pos: number) => Legend | undefined
    pressed?: Set<number>
    /** Held keys whose action on the keyboard is not the one drawn here. */
    pressedElsewhere?: Set<number>
    selected?: number[]
    /** Positions drawn faded (e.g. keys not yet found). */
    dim?: number[]
    interactive?: boolean
    /** Things dragged from the picker can be dropped on the keys. */
    droppable?: boolean
    /** A colour per position, for keys that lead to a coloured layer. */
    tint?: (pos: number) => string | undefined
    /**
     * Positions drawn as a knob instead of a key. Each is the first of a
     * knob's two positions: turning left, then (at the next position) right.
     */
    knobs?: number[]
    /** RGB lights to draw, in layout units. `under` lights sit beneath the keys and glow out. */
    lights?: { x: number; y: number; color: string; under: boolean; marked?: boolean }[]
    /** The lights can be clicked and dragged: onto a key, or anywhere else. */
    movableLights?: boolean
    /** Largest key size in pixels; the drawing shrinks to fit its box. */
    maxUnit?: number
    /** The part of the picture to show, when it must hold still while keys are moved. Otherwise what the keys cover. */
    frame?: Bounds
    /** Draw the keys on a grid of key units, for arranging them. It thins out a couple of units past the keys, beyond the edge of the picture. */
    grid?: boolean
    /**
     * The keys as in the setup: one rounded face with a lip under it and a
     * shadow, and a soft light on the desk under each cluster of keys.
     */
    stage?: boolean
  }>(),
  { maxUnit: 62 },
)

const emit = defineEmits<{
  down: [pos: number, event: PointerEvent]
  up: [pos: number, event: PointerEvent]
  drop: [pos: number, event: DragEvent]
  /** A light was clicked without being moved. */
  light: [index: number]
  /** A light was dragged and let go: over the key at `pos`, if any, at `x`, `y` in layout units. */
  moveLight: [index: number, to: { pos?: number; x: number; y: number }]
}>()

// --- Dragging lights ---------------------------------------------------------------
const svg = ref<SVGSVGElement>()
/** The light being dragged, where it is now and the key under it. */
const dragging = ref<{ index: number; x: number; y: number; moved: boolean; over?: number; startX: number; startY: number }>()
function toLayout(event: PointerEvent): { x: number; y: number } {
  const matrix = svg.value?.getScreenCTM()?.inverse()
  if (!matrix) return { x: 0, y: 0 }
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix)
  return { x: point.x, y: point.y }
}
/** The key under the pointer, not counting the light being dragged. */
function keyAt(event: PointerEvent): number | undefined {
  for (const element of document.elementsFromPoint(event.clientX, event.clientY)) {
    const key = element.closest('[data-pos]')
    if (key && svg.value?.contains(key)) return Number(key.getAttribute('data-pos'))
  }
  return undefined
}
function grabLight(index: number, event: PointerEvent) {
  if (!props.movableLights) return
  event.preventDefault()
  ;(event.target as Element).setPointerCapture?.(event.pointerId)
  const at = toLayout(event)
  dragging.value = { index, ...at, startX: event.clientX, startY: event.clientY, moved: false }
}
function dragLight(event: PointerEvent) {
  const drag = dragging.value
  if (!drag) return
  const moved = drag.moved || Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 4
  dragging.value = { ...drag, ...toLayout(event), moved, over: moved ? keyAt(event) : undefined }
}
function dropLight(event: PointerEvent) {
  const drag = dragging.value
  if (!drag) return
  dragging.value = undefined
  if (!drag.moved) return emit('light', drag.index)
  emit('moveLight', drag.index, { pos: keyAt(event), ...toLayout(event) })
}
/** The lights as drawn: the dragged one follows the pointer. */
const shownLights = computed(() =>
  (props.lights ?? []).map((light, index) => (dragging.value?.index === index && dragging.value.moved ? { ...light, x: dragging.value.x, y: dragging.value.y, marked: true } : light)),
)

/** The key something dragged is hovering over. */
const dropAt = ref<number>()
function over(pos: number, event: DragEvent) {
  if (!props.droppable || !carriesKey(event)) return
  event.preventDefault()
  dropAt.value = pos
}
function land(pos: number, event: DragEvent) {
  if (!props.droppable) return
  event.preventDefault()
  dropAt.value = undefined
  emit('drop', pos, event)
}

const PAD = 14
const box = computed(() => props.frame ?? bounds(props.layout))
const viewBox = computed(() => `${box.value.x - PAD} ${box.value.y - PAD} ${box.value.w + 2 * PAD} ${box.value.h + 2 * PAD}`)
const maxWidth = computed(() => ((box.value.w + 2 * PAD) / UNIT) * props.maxUnit)

/** Room for the grid, far past any keyboard. */
const FIELD = { x: -60 * UNIT, y: -60 * UNIT, width: 160 * UNIT, height: 160 * UNIT }
/** How far past the keys the grid is whole, and where it has gone. */
const GRID_WHOLE = UNIT / 2
const GRID_GONE = UNIT * 2.5
const fades = computed(() => {
  const { x, y, w, h } = box.value
  const edge = (size: number) => (GRID_GONE - GRID_WHOLE) / (size + 2 * GRID_GONE)
  return [
    { id: 'x', x1: x - GRID_GONE, x2: x + w + GRID_GONE, y1: 0, y2: 0, edge: edge(w) },
    { id: 'y', x1: 0, x2: 0, y1: y - GRID_GONE, y2: y + h + GRID_GONE, edge: edge(h) },
  ]
})

const isKnob = (pos: number) => !!props.knobs?.includes(pos)
/** Per knob in the picture, the switch it sits on (-1: none). */
const presses = computed(() => new Map((props.knobs ?? []).map((pos) => [pos, knobKey(props.layout, props.knobs!, pos)])))
const underKnob = computed(() => new Set(presses.value.values()))

/** How far a cap's top face sits inside its edge, and a stepped key's lower step. */
const TOP = { top: 6, right: 9, bottom: 14, left: 9 }
const STEP = { top: 12, right: 7, bottom: 8, left: 7 }

const FACE_RADIUS = 19
/** How far the edge of a cap shows under its face. */
const LIP = 5

/**
 * Where the light on the desk goes: one pool under each cluster of keys.
 * Keys belong to one cluster when they nearly touch, so the halves of a
 * split and a thumb cluster set apart each get their own, and a few keys
 * on their own get none.
 */
const pools = computed(() => {
  if (!props.stage) return []
  const all = props.layout.filter(hasKey)
  const NEAR = UNIT * 0.45
  const touch = (a: KeyGeometry, b: KeyGeometry) => a.x < b.x + b.w + NEAR && b.x < a.x + a.w + NEAR && a.y < b.y + b.h + NEAR && b.y < a.y + a.h + NEAR
  const left = new Set(all)
  const clusters: KeyGeometry[][] = []
  while (left.size) {
    const [seed] = left
    left.delete(seed)
    const cluster = [seed]
    for (const key of cluster) {
      for (const other of left) {
        if (!touch(key, other)) continue
        left.delete(other)
        cluster.push(other)
      }
    }
    clusters.push(cluster)
  }
  return clusters
    .filter((cluster) => cluster.length >= 4)
    .map((cluster) => {
      const area = bounds(cluster)
      // Around where most of its keys are, not the middle of its outline: a row sticking out pulls it only a little.
      const cx = cluster.reduce((sum, key) => sum + key.x + key.w / 2, 0) / cluster.length
      const cy = cluster.reduce((sum, key) => sum + key.y + key.h / 2, 0) / cluster.length
      return { cx, cy, rx: area.w * 0.72 + UNIT * 0.6, ry: area.h * 0.72 + UNIT * 0.6 }
    })
})

const keys = computed(() =>
  props.layout
    .map((key, pos) => ({ key, pos }))
    .filter(({ key, pos }) => hasKey(key) && !isKnob(pos) && !underKnob.value.has(pos))
    .map(({ key, pos }) => {
      const legend = props.legend?.(pos)
      // The legend sits in the larger part of a key made of two, like an ISO Enter.
      const label = labelBox(key)
      const stepped = isStepped(key)
      return {
        pos,
        legend,
        tint: props.tint?.(pos),
        transform: `rotate(${key.r / 10} ${key.x + key.w / 2} ${key.y + key.h / 2})`,
        fontSize: fontSize(legend?.main ?? '', label.w),
        // The cap's edge and its top face, each one outline around both parts of the key.
        // A stepped key's top face is its raised part only; the rest is a lower step.
        base: outline(key, 3, props.stage ? FACE_RADIUS : 13),
        // On the stage the face covers the whole key, and its edge shows under it as a lip.
        top: props.stage ? outline(stepped ? parts(key)[0] : key, 3, FACE_RADIUS) : outline(stepped ? parts(key)[0] : key, TOP, 9),
        // Around the whole key, its lip included: what marks it as selected.
        ring: props.stage ? outline(key, { top: 1, right: 1, bottom: 1 - LIP, left: 1 }, FACE_RADIUS + 2) : undefined,
        step: stepped ? (props.stage ? outline(parts(key)[1], 3, FACE_RADIUS) : outline(parts(key)[1], STEP, 9)) : undefined,
        label: { x: label.x + label.w / 2, y: label.y + label.h / 2 },
      }
    }),
)

const dials = computed(() =>
  (props.knobs ?? [])
    .filter((pos) => hasKey(props.layout[pos]))
    .map((pos) => {
      const key = props.layout[pos]
      const cx = key.x + key.w / 2
      const cy = key.y + key.h / 2
      const r = Math.min(key.w, key.h) / 2 - 5
      const press = presses.value.get(pos)!
      const open = [pos, pos + 1, press].some((part) => props.selected?.includes(part))
      // Grown, each is three quarters of a key high and as wide as one.
      const [tw, th, top] = open ? [100, 75, cy - r - 66] : [r + 2, 24, cy - r - 4]
      return {
        pos,
        cx,
        cy,
        r,
        transform: `rotate(${key.r / 10} ${cx} ${cy})`,
        // Left turns one way, right the other. A knob on a switch is that key, round, with the two turns as tabs
        // on its top edge; they grow while one of the three is selected, to be easy to hit.
        halves: (press < 0
          ? [
              { pos, d: `M ${cx} ${cy - r} A ${r} ${r} 0 0 0 ${cx} ${cy + r} Z`, x: cx - r / 2, y: cy + 6, arrow: '⟲', tab: '', room: r - 8, most: 18 },
              { pos: pos + 1, d: `M ${cx} ${cy - r} A ${r} ${r} 0 0 1 ${cx} ${cy + r} Z`, x: cx + r / 2, y: cy + 6, arrow: '⟳', tab: '', room: r - 8, most: 18 },
            ]
          : [
              { pos: press, d: `M ${cx - r} ${cy} a ${r} ${r} 0 1 0 ${2 * r} 0 a ${r} ${r} 0 1 0 ${-2 * r} 0 Z`, x: cx, y: cy, arrow: '', tab: '', room: 1.6 * r, most: 34 },
              ...[
                { pos, x: cx - tw - 1, tab: '⟲ ' },
                { pos: pos + 1, x: cx + 1, tab: '⟳ ' },
              ].map((turn) => ({ ...turn, d: tabShape(turn.x, top, tw, th), x: turn.x + tw / 2, y: top + th / 2, arrow: '', room: tw - 14, most: open ? 30 : 13 })),
            ]
        ).map((half) => ({ ...half, text: half.tab + (props.legend?.(half.pos)?.main ?? '') })),
        open,
      }
    })
    // The one with its tabs grown goes on top.
    .sort((a, b) => Number(a.open) - Number(b.open)),
)

/** A rounded box. Always the same commands, so that it can grow smoothly. */
const tabShape = (x: number, y: number, w: number, h: number, q = 12) =>
  `M ${x + q} ${y} h ${w - 2 * q} a ${q} ${q} 0 0 1 ${q} ${q} v ${h - 2 * q} a ${q} ${q} 0 0 1 ${-q} ${q} h ${2 * q - w} a ${q} ${q} 0 0 1 ${-q} ${-q} v ${2 * q - h} a ${q} ${q} 0 0 1 ${q} ${-q} Z`

function fontSize(text: string, width: number): number {
  const fit = (width - 22) / Math.max(text.length, 1) / 0.6
  return Math.max(13, Math.min(34, fit))
}
</script>

<template>
  <svg ref="svg" class="keyboard" :class="{ stage }" :viewBox="viewBox" :style="{ maxWidth: maxWidth + 'px' }" role="img">
    <defs>
      <filter id="jmk-glow" x="-150%" y="-150%" width="400%" height="400%">
        <feGaussianBlur stdDeviation="16" />
      </filter>
      <template v-if="stage">
        <radialGradient id="jmk-pool">
          <stop offset="0" class="pool-in" />
          <stop offset="0.55" class="pool-mid" />
          <stop offset="1" class="pool-out" />
        </radialGradient>
        <!-- Light from above on every face: it darkens evenly towards the bottom. -->
        <linearGradient id="jmk-sheen" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#000" stop-opacity="0" />
          <stop offset="1" stop-color="#000" stop-opacity="0.2" />
        </linearGradient>
      </template>
      <template v-if="grid">
        <pattern id="jmk-grid" :width="UNIT" :height="UNIT" patternUnits="userSpaceOnUse">
          <path :d="`M ${UNIT} 0 H 0 V ${UNIT}`" class="grid-line" />
        </pattern>
        <!-- The grid is whole under the keys and thins out around them, once across and once down. -->
        <template v-for="fade in fades" :key="fade.id">
          <linearGradient :id="'jmk-fade-' + fade.id" gradientUnits="userSpaceOnUse" :x1="fade.x1" :y1="fade.y1" :x2="fade.x2" :y2="fade.y2">
            <stop offset="0" stop-color="#fff" stop-opacity="0" />
            <stop :offset="fade.edge" stop-color="#fff" />
            <stop :offset="1 - fade.edge" stop-color="#fff" />
            <stop offset="1" stop-color="#fff" stop-opacity="0" />
          </linearGradient>
          <mask :id="'jmk-mask-' + fade.id" maskUnits="userSpaceOnUse" v-bind="FIELD">
            <rect v-bind="FIELD" :fill="`url(#jmk-fade-${fade.id})`" />
          </mask>
        </template>
      </template>
    </defs>
    <g v-if="grid" class="grid" mask="url(#jmk-mask-x)">
      <rect v-bind="FIELD" fill="url(#jmk-grid)" mask="url(#jmk-mask-y)" />
    </g>
    <g v-if="pools.length" class="pools">
      <ellipse v-for="(pool, index) in pools" :key="index" class="pool" :cx="pool.cx" :cy="pool.cy" :rx="pool.rx" :ry="pool.ry" fill="url(#jmk-pool)" />
    </g>
    <g v-if="lights" class="glows">
      <template v-for="(light, index) in shownLights" :key="index">
        <circle v-if="light.under && light.color !== '#000000'" :cx="light.x" :cy="light.y" r="46" :fill="light.color" filter="url(#jmk-glow)" />
      </template>
    </g>
    <g
      v-for="{ pos, legend, tint, transform, fontSize, base, step, top, ring, label } in keys"
      :key="pos"
      class="key"
      :class="[
        legend ? 'kind-' + legend.kind : 'kind-key',
        {
          pressed: pressed?.has(pos),
          elsewhere: pressedElsewhere?.has(pos),
          selected: selected?.includes(pos),
          dim: dim?.includes(pos),
          interactive,
          tinted: !!tint,
          target: dropAt === pos || (dragging?.moved && dragging.over === pos),
        },
      ]"
      :style="tint ? { '--tint': tint } : undefined"
      :transform="transform"
      :data-pos="pos"
      @dragover="over(pos, $event)"
      @dragleave="dropAt === pos && (dropAt = undefined)"
      @drop="land(pos, $event)"
      @pointerdown="interactive && emit('down', pos, $event)"
      @pointerup="interactive && emit('up', pos, $event)"
    >
      <g class="cap">
        <path class="base" :d="base" />
        <path v-if="step" class="step" :d="step" />
        <path class="top" :d="top" />
        <path v-if="stage" class="sheen" :d="base" fill="url(#jmk-sheen)" />
        <path v-if="ring" class="ring" :d="ring" />
        <text v-if="legend?.main" class="main" :x="label.x" :y="label.y + (legend.sub ? -8 : -3)" :font-size="fontSize">
          {{ legend.main }}
        </text>
        <text v-if="legend?.sub" class="sub" :x="label.x" :y="label.y + 19">{{ legend.sub }}</text>
      </g>
    </g>
    <g v-for="dial in dials" :key="'knob' + dial.pos" class="dial" :class="{ interactive }" :transform="dial.transform" :data-knob="dial.pos">
      <circle class="rim" :cx="dial.cx" :cy="dial.cy" :r="dial.r + 3" />
      <g
        v-for="half in dial.halves"
        :key="half.pos"
        class="half"
        :class="{ selected: selected?.includes(half.pos), pressed: pressed?.has(half.pos), target: dropAt === half.pos }"
        :data-pos="half.pos"
        @dragover="over(half.pos, $event)"
        @dragleave="dropAt === half.pos && (dropAt = undefined)"
        @drop="land(half.pos, $event)"
        @pointerdown="interactive && emit('down', half.pos, $event)"
        @pointerup="interactive && emit('up', half.pos, $event)"
      >
        <path :d="half.d" />
        <text class="arrow" :x="half.x" :y="half.y - dial.r / 2.4 - 6">{{ half.arrow }}</text>
        <text class="main" :style="{ transform: `translate(${half.x}px, ${half.y}px)`, fontSize: Math.max(half.tab ? 9 : 11, Math.min(half.most, half.room / Math.max(half.text.length, 1) / 0.6)) + 'px' }">
          {{ half.text }}
        </text>
      </g>
    </g>
    <g v-if="lights" class="lights" :class="{ movable: movableLights }">
      <g
        v-for="(light, index) in shownLights"
        :key="index"
        class="light"
        :class="{ under: light.under, marked: light.marked, dragged: dragging?.moved && dragging.index === index }"
        :data-light="index"
        @pointerdown="grabLight(index, $event)"
        @pointermove="dragLight"
        @pointerup="dropLight"
        @pointercancel="dragging = undefined"
      >
        <circle :cx="light.x" :cy="light.y" :r="light.marked ? 13 : 8" :fill="light.color" />
        <text v-if="movableLights" class="light-number" :x="light.x" :y="light.y + (light.marked ? 28 : 23)">{{ index + 1 }}</text>
      </g>
    </g>
  </svg>
</template>

<style scoped>
.keyboard {
  display: block;
  /* Underglow shines past the edge of the picture. */
  overflow: visible;
  width: 100%;
  height: auto;
  user-select: none;
  touch-action: none;
}

/* Only to look at: what lies under it stays clickable. */
.grid {
  pointer-events: none;
}

.grid-line {
  fill: none;
  stroke: var(--line);
  stroke-width: 1.5;
  opacity: 0.6;
}

.cap {
  transition: transform 0.09s var(--ease);
  transform-box: fill-box;
  transform-origin: center;
}

.base {
  fill: var(--cap);
  stroke: transparent;
  stroke-width: 3;
  stroke-linejoin: round;
  transition:
    stroke 0.15s,
    fill 0.15s;
}

.top {
  fill: var(--cap-top);
  transition: fill 0.12s;
}

/* The lower part of a stepped key, between its edge and its raised top. */
.step {
  fill: color-mix(in srgb, var(--cap-top) 55%, var(--cap));
}

text {
  fill: var(--cap-text);
  text-anchor: middle;
  dominant-baseline: central;
  pointer-events: none;
  font-weight: 600;
}

.sub {
  font-size: 12px;
  font-weight: 500;
  opacity: 0.6;
}

.interactive {
  cursor: pointer;
}

.interactive:hover .base {
  stroke: var(--muted);
}

.selected .base {
  stroke: var(--accent);
}

.pressed .cap {
  transform: translateY(3px) scale(0.97);
}

.pressed .top {
  fill: var(--accent);
}

.pressed text {
  fill: var(--accent-ink);
}

.dim {
  opacity: 0.3;
}

.rim {
  fill: var(--cap);
}

.half path {
  fill: var(--cap-top);
  stroke: var(--cap);
  stroke-width: 2;
  transition: fill 0.12s, d 0.16s;
}

.half .main {
  transition: transform 0.16s, font-size 0.16s;
}

.half .arrow {
  font-size: 15px;
  opacity: 0.55;
}

.dial.interactive .half {
  cursor: pointer;
}

.dial.interactive .half:hover path {
  stroke: var(--muted);
}

.half.selected path {
  stroke: var(--accent);
  stroke-width: 3;
}

.half.pressed path {
  fill: var(--accent);
}

.light circle {
  stroke: color-mix(in srgb, var(--text) 55%, transparent);
  stroke-width: 1.5;
}

.light {
  pointer-events: none;
}

.movable .light {
  pointer-events: auto;
  cursor: grab;
}

.movable .light.dragged {
  cursor: grabbing;
}

.light.under circle {
  stroke-dasharray: 3 3;
}

.light.marked circle {
  stroke: var(--accent);
  stroke-width: 4;
}

.light-number {
  font-size: 13px;
  font-weight: 600;
  text-anchor: middle;
  fill: color-mix(in srgb, var(--text) 60%, transparent);
  pointer-events: none;
}

/* Held, but doing something other than what is printed on it here. */
.elsewhere .cap {
  transform: translateY(1.5px);
}

.elsewhere .base {
  stroke: color-mix(in srgb, var(--accent) 45%, transparent);
  stroke-dasharray: 4 5;
}

.elsewhere .top {
  fill: color-mix(in srgb, var(--accent) 14%, var(--cap-top));
}

.kind-mod .top {
  fill: color-mix(in srgb, #6ea8ff 28%, var(--cap-top));
}

.kind-layer .top {
  fill: color-mix(in srgb, var(--accent) 34%, var(--cap-top));
}

.tinted .top {
  fill: color-mix(in srgb, var(--tint) 42%, var(--cap-top));
}

.tinted .base {
  fill: color-mix(in srgb, var(--tint) 55%, var(--cap));
}

.kind-media .top {
  fill: color-mix(in srgb, #c58bff 30%, var(--cap-top));
}

.kind-macro .top {
  fill: color-mix(in srgb, var(--ok) 28%, var(--cap-top));
}

.kind-special .top {
  fill: color-mix(in srgb, var(--danger) 24%, var(--cap-top));
}

.kind-through .top,
.kind-empty .top {
  fill: transparent;
}

.kind-through .base,
.kind-empty .base {
  fill: transparent;
  stroke: var(--line);
  stroke-dasharray: 6 6;
}

.kind-through text {
  opacity: 0.35;
}

/* A see-through key has only a dashed outline, so being pointed at or selected has to show on it as well. */
.kind-through.interactive:hover .base,
.kind-empty.interactive:hover .base {
  stroke: var(--muted);
  stroke-dasharray: none;
}

.kind-through.selected .base,
.kind-empty.selected .base {
  stroke: var(--accent);
  stroke-dasharray: none;
  fill: color-mix(in srgb, var(--accent) 14%, transparent);
}

.kind-through.selected text {
  opacity: 0.75;
}
.key.pressed .top {
  fill: var(--accent);
}

.target .base,
.half.target path {
  stroke: var(--accent);
  stroke-dasharray: 5 4;
}

/* --- The keys as in the setup ------------------------------------------------------ */
.pool {
  pointer-events: none;
  transition:
    cx 0.4s var(--ease),
    cy 0.4s var(--ease),
    rx 0.4s var(--ease),
    ry 0.4s var(--ease);
}

.pool-in {
  stop-color: var(--accent);
  stop-opacity: 0.26;
}

.pool-mid {
  stop-color: var(--accent);
  stop-opacity: 0.09;
}

.pool-out {
  stop-color: var(--accent);
  stop-opacity: 0;
}

.sheen {
  pointer-events: none;
}

/* The edge of the cap shows under its face as a lip, and the key casts a shadow on the desk. */
.stage .key:not(.kind-through, .kind-empty) .cap {
  filter: drop-shadow(0 7px 7px rgb(0 0 0 / 0.32));
}

.stage .base {
  transform: translateY(5px);
}

/* The lip is never outlined: hovering lights the face, and the ring marks a key. */
.stage .key:not(.kind-through, .kind-empty) .base {
  stroke: none;
}

.stage .step {
  fill: color-mix(in srgb, var(--cap-top) 70%, var(--cap));
}

/* Pointed at, the face of a key lights up; nothing is drawn around it. */
.stage .top {
  transition:
    fill 0.12s,
    filter 0.12s;
}

.stage .interactive:hover .top {
  filter: brightness(1.22);
}

/* One line around the whole key, lip and all, marks it. */
.ring {
  fill: none;
  stroke: transparent;
  stroke-width: 3;
  stroke-linejoin: round;
  pointer-events: none;
  transition: stroke 0.15s;
}

.stage .selected .ring,
.stage .target .ring {
  stroke: var(--accent);
}

.stage .target .ring {
  stroke-dasharray: 5 4;
}

.stage .elsewhere .ring {
  stroke: color-mix(in srgb, var(--accent) 45%, transparent);
  stroke-dasharray: 4 5;
}

/* A selected key glows, like the key pressed last in the setup. */
.stage .key.selected:not(.kind-through, .kind-empty) .cap {
  filter: drop-shadow(0 0 9px color-mix(in srgb, var(--accent) 70%, transparent)) drop-shadow(0 7px 7px rgb(0 0 0 / 0.32));
}

.stage .pressed .cap {
  transform: translateY(4px) scale(0.97);
}

/* Nothing and see-through stay an outline lying flat on the desk. */
.stage .kind-through .base,
.stage .kind-empty .base {
  transform: none;
  stroke: var(--line);
  stroke-dasharray: 6 6;
}

.stage .kind-through .sheen,
.stage .kind-empty .sheen,
.stage .kind-through .ring,
.stage .kind-empty .ring {
  display: none;
}

.stage .kind-through.interactive:hover .base,
.stage .kind-empty.interactive:hover .base {
  stroke: var(--muted);
  stroke-dasharray: none;
}

.stage .kind-through.selected .base,
.stage .kind-empty.selected .base {
  stroke: var(--accent);
  stroke-dasharray: none;
}
</style>
