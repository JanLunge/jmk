<script setup lang="ts">
// Arranging the keys the way they sit on the desk, in the sheet under the
// keymap's keyboard. The keymap draws the keyboard from `draft` while this is
// open and hands over what is pressed on it. Every change goes to the keyboard
// when the gesture ends; the editor's undo takes it back.
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { attempt, toast } from '../lib/app'
import { bounds, gridLayout, hasKey, knobKey, NO_KEY, normalised, parseKle, SHAPES, tidySecond, UNIT } from '../lib/layout'
import type { KeyGeometry, KeyRect, KnobConfig } from '../lib/protocol'
import { knobPositions, knobSpot, setKnobs, setLayout, splitOffset, type Session } from '../lib/session'
import { fitKeyboard } from '../lib/suggest'
import BottomSheet from './BottomSheet.vue'

const props = defineProps<{ session: Session }>()
/** The keymap's selection: what is selected there is selected here. */
const selection = defineModel<number[]>('selection', { required: true })
const minimized = defineModel<boolean>('minimized', { required: true })

const SNAP = UNIT / 4
const FIELDS = { x: 'Left', y: 'Top', w: 'Width', h: 'Height', r: 'Angle °' } as const
type Field = keyof typeof FIELDS
const copy = (layout: KeyGeometry[]): KeyGeometry[] => layout.map((key) => (key.second ? { ...key, second: { ...key.second } } : { ...key }))

const draft = ref(copy(props.session.layout))
/** The part of the picture shown. It only changes between gestures, so keys do not slide away mid-drag. */
const frame = ref(bounds(draft.value))
const followPresses = ref(true)
const kleText = ref('')

/** Knobs have a place in the picture too; it lives at the first of their two positions. */
const knobs = computed(() => knobPositions(props.session))
const isKnob = (pos: number) => knobs.value.includes(pos)
/** Knobs whose signals are ordinary switches of the matrix. */
const matrixKnobs = computed(() => props.session.hardware.knobs ?? [])

/** Adding a knob by doing each action once. A click switch is optional. */
const KNOB_FIELDS = [
  { key: 'click', label: 'Click it (optional)' },
  { key: 'cw', label: 'Turn clockwise' },
  { key: 'ccw', label: 'Turn counterclockwise' },
] as const
type KnobField = (typeof KNOB_FIELDS)[number]['key']
const knobOpen = ref(false)
const capturing = ref<KnobField | undefined>()
const knobKeys = reactive<{ click?: number; cw?: number; ccw?: number }>({ click: undefined, cw: undefined, ccw: undefined })
/** The click switch is left out: a knob may have none. */
const noClick = ref(false)
/** Keys pressed since the turn being learned began, in this board's positions. */
const turning = ref<number[]>([])
/** Knobs that sit on a switch, which is then their press: knob position to key position. */
const carried = reactive(new Map<number, number>())
function findCarried() {
  carried.clear()
  knobs.value.forEach((knob) => {
    const key = knobKey(draft.value, knobs.value, knob)
    if (key >= 0) carried.set(knob, key)
  })
}
findCarried()
const knobOn = (pos: number) => [...carried].find(([, key]) => key === pos)?.[0]
/** A knob on a key goes where its key goes. */
const carry = () => carried.forEach((key, knob) => (draft.value[knob] = { ...draft.value[key] }))
const missingKnobs = computed(() => knobs.value.filter((pos) => !hasKey(draft.value[pos])))
const switches = computed(() => draft.value.flatMap((key, pos) => (hasKey(key) && !isKnob(pos) ? [pos] : [])))

/** What a position is in the picture: either turn of a knob is the knob, and a knob on a key is that key. */
function place(pos: number): number {
  const knob = knobs.value.find((at) => at === pos || at + 1 === pos)
  return knob === undefined ? pos : (carried.get(knob) ?? knob)
}
/** The selected places, each once. */
const picked = computed(() => [...new Set(selection.value.map(place))].filter((pos) => hasKey(draft.value[pos])))
const chosen = computed(() => picked.value.map((pos) => draft.value[pos]))
const only = computed(() => (picked.value.length === 1 ? picked.value[0] : undefined))
const heading = computed(() => (only.value === undefined ? (picked.value.length ? `${picked.value.length} keys` : 'No key selected') : isKnob(only.value) ? 'Knob' : `Key ${only.value}`))

// The layout on the keyboard can change underneath (an undo, the other half added).
watch(
  () => props.session.layout,
  (layout) => {
    if (dragging) return
    draft.value = copy(layout)
    findCarried()
    frame.value = bounds(draft.value)
  },
)

/** Give the keyboard the picture as it is drawn now. */
function commit() {
  carry()
  const tidy = normalised(draft.value.map(tidySecond))
  draft.value = copy(tidy)
  frame.value = bounds(tidy)
  if (JSON.stringify(tidy) !== JSON.stringify(props.session.layout)) attempt(() => setLayout(props.session, tidy))
}

/** Put a knob on the selected key, or take the one there off again. */
function setKnob(pos: number, knob: number | undefined) {
  for (const [other, key] of [...carried]) {
    if (key !== pos && other !== knob) continue
    carried.delete(other)
    draft.value[other] = { ...NO_KEY }
    if (other !== knob) draft.value[other] = knobSpot(draft.value)
  }
  if (knob !== undefined) {
    while (draft.value.length <= knob + 1) draft.value.push({ ...NO_KEY })
    carried.set(knob, pos)
  }
  commit()
}

function placeKnob(pos: number) {
  while (draft.value.length <= pos + 1) draft.value.push({ ...NO_KEY })
  draft.value[pos] = knobSpot(draft.value)
  selection.value = [pos]
  commit()
}

function openKnob() {
  knobOpen.value = true
  capturing.value = undefined
  knobKeys.click = undefined
  knobKeys.cw = undefined
  knobKeys.ccw = undefined
  noClick.value = false
  turning.value = []
}

function capture(field: KnobField) {
  capturing.value = capturing.value === field ? undefined : field
  turning.value = []
  if (field === 'click') noClick.value = false
}

function skipClick(on: boolean) {
  noClick.value = on
  if (on) {
    knobKeys.click = undefined
    if (capturing.value === 'click') capturing.value = undefined
  }
}

async function addKnob() {
  const { click, cw, ccw } = knobKeys
  const press = noClick.value ? undefined : click
  if (cw === undefined || ccw === undefined) {
    toast('Show both turns first.', 'error')
    return
  }
  if (cw === ccw || (press !== undefined && (press === cw || press === ccw))) {
    toast('Each action must be a different key.', 'error')
    return
  }
  const offset = splitOffset(props.session.hardware)
  const a_pos = cw - offset
  const b_pos = ccw - offset
  const click_pos = press === undefined ? undefined : press - offset
  if ([a_pos, b_pos, click_pos].some((pos) => pos !== undefined && pos < 0)) {
    toast('Those keys are not on this half.', 'error')
    return
  }
  const knob: KnobConfig = { a_pos, b_pos, click_pos }
  const target = [a_pos, b_pos, click_pos].filter((pos): pos is number => pos !== undefined).sort((a, b) => a - b)
  const existing = matrixKnobs.value.findIndex((old) => {
    const had = [old.a_pos, old.b_pos, old.click_pos].filter((pos): pos is number => pos !== undefined).sort((a, b) => a - b)
    return had.length === target.length && had.every((pos, index) => pos === target[index])
  })
  const next = existing < 0 ? [...matrixKnobs.value, knob] : matrixKnobs.value.map((old, index) => (index === existing ? knob : old))
  const done = await attempt(() => setKnobs(props.session, next).then(() => true))
  if (done) {
    knobOpen.value = false
    toast(`Knob added. Give its ${click_pos === undefined ? 'two' : 'three'} keys their actions in the keymap.`)
  }
}

async function forgetKnob(index: number) {
  await attempt(() => setKnobs(props.session, matrixKnobs.value.filter((_, at) => at !== index)))
}

const shownPos = (pos: number) => pos + splitOffset(props.session.hardware)

// --- Dragging ----------------------------------------------------------------
let dragging: { move: (event: PointerEvent) => void } | undefined

/** A key of the keyboard picture was pressed: select it, and move what is selected along with the pointer. */
function down(pos: number, event: PointerEvent) {
  if (event.button !== 0) return
  const at = place(pos)
  const current = picked.value
  const alreadyPicked = current.includes(at)
  const additive = event.shiftKey || event.metaKey || event.ctrlKey
  if (additive && alreadyPicked) {
    selection.value = current.filter((each) => each !== at)
    return
  }
  // The parent passes the updated selection back on the next render. Start
  // the drag with the positions we just chose, even before that happens.
  const positions = alreadyPicked ? current : additive ? [...current, at] : [at]
  if (positions !== current) selection.value = positions
  // Where the pointer is, in the picture's own units.
  const svg = (event.target as SVGElement).ownerSVGElement!
  const world = (now: PointerEvent) => new DOMPoint(now.clientX, now.clientY).matrixTransform(svg.getScreenCTM()!.inverse())
  const start = world(event)
  const origin = positions.map((each) => ({ key: draft.value[each], x: draft.value[each].x, y: draft.value[each].y }))
  const snap = (value: number) => Math.round(value / SNAP) * SNAP
  const move = (now: PointerEvent) => {
    const to = world(now)
    for (const { key, x, y } of origin) {
      key.x = x + snap(to.x - start.x)
      key.y = y + snap(to.y - start.y)
    }
    carry()
  }
  dragging = { move }
  window.addEventListener('pointermove', move)
  window.addEventListener(
    'pointerup',
    () => {
      window.removeEventListener('pointermove', move)
      dragging = undefined
      commit()
    },
    { once: true },
  )
}

// --- Keyboard shortcuts ------------------------------------------------------
function onKeydown(event: KeyboardEvent) {
  if ((event.target as HTMLElement).closest('input, textarea, select')) return
  if (event.metaKey || event.ctrlKey) {
    if (event.key.toLowerCase() !== 'a') return
    selection.value = draft.value.flatMap((key, pos) => (hasKey(key) && !carried.has(pos) ? [pos] : []))
    event.preventDefault()
    return
  }
  if (!picked.value.length) return
  if (event.key === 'Escape') {
    selection.value = []
    return
  }
  const step = event.shiftKey ? 5 : SNAP
  const moves: Record<string, [number, number]> = {
    ArrowLeft: [-step, 0],
    ArrowRight: [step, 0],
    ArrowUp: [0, -step],
    ArrowDown: [0, step],
  }
  const delta = moves[event.key]
  if (delta) {
    chosen.value.forEach((key) => ((key.x += delta[0]), (key.y += delta[1])))
    commit()
    event.preventDefault()
  } else if (event.key === 'r' || event.key === 'R') {
    rotate(event.shiftKey ? -150 : 150)
  }
}
onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  if (dragging) window.removeEventListener('pointermove', dragging.move)
})

// Pressing a key on the real keyboard selects it here, or answers a knob field.
watch(
  () => [...props.session.pressed],
  (now, before) => {
    const fresh = now.filter((pos) => !before.includes(pos) && hasKey(draft.value[pos]))
    const gone = before.filter((pos) => !now.includes(pos) && hasKey(draft.value[pos]))
    if (capturing.value === 'click') {
      if (!fresh.length) return
      const used = [knobKeys.cw, knobKeys.ccw, noClick.value ? undefined : knobKeys.click].filter((pos): pos is number => pos !== undefined)
      const pos = fresh.find((each) => !used.includes(each)) ?? fresh[0]
      knobKeys.click = pos
      capturing.value = undefined
      selection.value = [pos]
      return
    }
    if (capturing.value) {
      turning.value = [...new Set([...turning.value, ...fresh])]
      // The scanner makes a step from the switch that lets go first while the
      // other is still held; learn that one, not the one pressed first.
      const released = gone.find((pos) => turning.value.includes(pos))
      const held = now.filter((pos) => turning.value.includes(pos))
      if (released !== undefined && held.length) {
        knobKeys[capturing.value] = released
        capturing.value = undefined
        turning.value = []
        selection.value = [released]
      } else if (!held.length) {
        // Both let go without overlapping: no step there, try the turn again.
        turning.value = []
      }
      return
    }
    if (!fresh.length) return
    if (!followPresses.value) return
    selection.value = [fresh[0]]
  },
)

// --- Tools -------------------------------------------------------------------
function rotate(tenths: number) {
  chosen.value.forEach((key) => (key.r = ((key.r + tenths + 1800) % 3600) - 1800))
  commit()
}

function setField(field: Field, event: Event) {
  const value = Number((event.target as HTMLInputElement).value)
  if (Number.isNaN(value)) return
  const scaled = field === 'r' ? Math.round(value * 10) : Math.round(value * UNIT)
  if ((field === 'x' || field === 'y') && chosen.value.length > 1) {
    // Several keys: move them together so the group's edge lands there.
    const delta = scaled - Math.min(...chosen.value.map((key) => key[field]))
    chosen.value.forEach((key) => (key[field] += delta))
  } else if (field === 'w') {
    reflowWidths(Math.max(SNAP, scaled))
  } else {
    chosen.value.forEach((key) => (key[field] = field === 'h' ? Math.max(SNAP, scaled) : scaled))
  }
  commit()
}

/**
 * Give every selected key this width and let its row follow:
 * - a wider key first grows into the free space on its right; a key it
 *   would run into is pushed, just far enough;
 * - a key that sat directly against its left neighbour stays against it,
 *   so it is pulled along when that neighbour gets narrower.
 * Keys beyond a gap that is not used up stay where they are.
 */
function reflowWidths(width: number) {
  const all = draft.value.filter(hasKey)
  const before = new Map(all.map((key) => [key, { x: key.x, right: key.x + key.w }]))
  const middle = (key: KeyGeometry) => key.y + key.h / 2
  const sameRow = (a: KeyGeometry, b: KeyGeometry) => Math.abs(middle(a) - middle(b)) < Math.min(a.h, b.h) / 2
  chosen.value.forEach((key) => (key.w = width))
  // Left to right, so every key to the left already has its final place.
  const ordered = [...all].sort((a, b) => before.get(a)!.x - before.get(b)!.x)
  for (const [index, key] of ordered.entries()) {
    const was = before.get(key)!
    const lefts = ordered.slice(0, index).filter((left) => sameRow(left, key))
    const attached = lefts.filter((left) => Math.abs(before.get(left)!.right - was.x) <= 1)
    if (attached.length) key.x = Math.max(...attached.map((left) => left.x + left.w))
    for (const left of lefts) {
      // Keys that overlapped already may keep overlapping by as much.
      const overlapBefore = Math.max(0, before.get(left)!.right - was.x)
      key.x = Math.max(key.x, left.x + left.w - overlapBefore)
    }
  }
}

const shown = (field: Field) => {
  if ((field === 'x' || field === 'y') && chosen.value.length > 1) return Math.min(...chosen.value.map((key) => key[field])) / UNIT
  const values = new Set(chosen.value.map((key) => key[field]))
  if (values.size !== 1) return ''
  const [value] = values
  return field === 'r' ? value / 10 : value / UNIT
}

// --- Keys made of two rectangles ------------------------------------------------
type ShapeName = keyof typeof SHAPES
const SHAPE_NAMES = Object.keys(SHAPES) as ShapeName[]
const SECOND_FIELDS = { x: 'Left', y: 'Top', w: 'Width', h: 'Height' } as const

/** What the selected keys are shaped like: one of the shapes offered, 'plain', 'custom', or '' when they differ. */
const shape = computed(() => {
  const named = new Set(
    chosen.value.map((key) => {
      if (!key.second) return 'plain'
      const same = (a: KeyRect, b: KeyRect) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
      return SHAPE_NAMES.find((name) => key.w === SHAPES[name].w && key.h === SHAPES[name].h && same(key.second!, SHAPES[name].second)) ?? 'custom'
    }),
  )
  return named.size === 1 ? [...named][0] : ''
})

function setShape(name: string) {
  chosen.value.forEach((key) => {
    if (name === 'plain') delete key.second
    else if (name === 'custom') key.second ??= { x: 0, y: 0, w: key.w + UNIT / 2, h: Math.min(key.h, UNIT) }
    else {
      const preset = SHAPES[name as ShapeName]
      Object.assign(key, { w: preset.w, h: preset.h, second: { ...preset.second } })
    }
  })
  commit()
}

/** The second part's place and size, from the key's top-left corner, if every selected key has the same. */
const shownSecond = (field: keyof KeyRect) => {
  const values = new Set(chosen.value.map((key) => key.second?.[field]))
  if (values.size !== 1) return ''
  const [value] = values
  return value === undefined ? '' : value / UNIT
}

function setSecondField(field: keyof KeyRect, event: Event) {
  const value = Number((event.target as HTMLInputElement).value)
  if (Number.isNaN(value)) return
  const scaled = Math.round(value * UNIT)
  chosen.value.forEach((key) => {
    if (key.second) key.second = { ...key.second, [field]: field === 'w' || field === 'h' ? Math.max(SNAP, scaled) : scaled }
  })
  commit()
}

function mirror() {
  const targets = chosen.value.length ? chosen.value : draft.value.filter(hasKey)
  const box = bounds(targets)
  targets.forEach((key) => {
    const x = Math.round(box.x + box.w - (key.x - box.x) - key.w)
    // The second part flips round the key's own middle.
    if (key.second) key.second = { ...key.second, x: key.w - key.second.x - key.second.w }
    key.x = x
    key.r = -key.r
  })
  commit()
}

function resetGrid() {
  const populated = switches.value
  const grid = gridLayout({ Direct: { pins: Array(populated.length).fill(0), active_high: false } })
  populated.forEach((pos, index) => (draft.value[pos] = grid[index]))
  knobs.value.filter((pos) => hasKey(draft.value[pos])).forEach((pos) => {
    draft.value[pos] = { ...NO_KEY }
    draft.value[pos] = knobSpot(draft.value)
  })
  commit()
}

function importKle() {
  try {
    const shapes = parseKle(kleText.value)
    const targets = switches.value
    if (shapes.length !== targets.length) {
      throw new Error(`That layout has ${shapes.length} keys, but this keyboard has ${targets.length}.`)
    }
    // Keys are matched in order: first key of the layout to the first position.
    targets.forEach((pos, index) => (draft.value[pos] = shapes[index]))
    kleText.value = ''
    commit()
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), 'error')
  }
}

// --- The shapes keyboards with these keys usually have ----------------------------
/** The ways this keyboard is usually drawn: one per suggestion that fits its keys, and the same keys in plain rows. */
const usual = computed(() => {
  const fits = fitKeyboard(draft.value, switches.value)
  const shapes = fits.map((fit) => ({ id: fit.suggestion.id, name: fit.suggestion.name, known: fit.suggestion.known, layout: fit.layout }))
  // The same keyboard on a plain grid, for each shape that has columns set lower or keys turned.
  for (const fit of fits) if (fit.plain) shapes.push({ id: 'plain-' + fit.suggestion.id, name: fit.suggestion.name + ', no column stagger', known: [], layout: fit.plain })
  // The same picture, wherever on the page it sits: the keyboard keeps its picture with its top left key at the corner.
  const placed = (layout: KeyGeometry[]) => {
    const keys = switches.value.map((pos) => layout[pos])
    const [left, top] = [Math.min(...keys.map((key) => key.x)), Math.min(...keys.map((key) => key.y))]
    return JSON.stringify(keys.map((key) => ({ ...key, x: key.x - left, y: key.y - top })))
  }
  const now = placed(draft.value)
  const same = (layout: KeyGeometry[]) => placed(layout) === now
  return shapes.map((shape) => ({ ...shape, on: same(shape.layout) }))
})
/** Draw the keyboard in one of its usual shapes. */
function useShape(layout: KeyGeometry[]) {
  switches.value.forEach((pos) => (draft.value[pos] = { ...layout[pos] }))
  commit()
}

defineExpose({
  draft,
  frame,
  down,
  /** What to mark as selected in the picture: a knob with both its turns. */
  selected: computed(() => picked.value.flatMap((pos) => (isKnob(pos) ? [pos, pos + 1] : [pos]))),
})
</script>

<template>
  <BottomSheet v-model:minimized="minimized" data-test="layout-tools">
    <div class="arrange" :class="{ minimized }">
      <div class="bar row">
        <div class="now">
          <span class="muted small">Layout</span>
          <strong data-test="layout-target">{{ heading }}</strong>
        </div>
        <label v-if="!minimized" class="row check">
          <input v-model="followPresses" type="checkbox" />
          <span>Pressing a key on the keyboard selects it here</span>
        </label>
        <span v-if="!minimized" class="muted small how" data-test="layout-hint">Drag keys to where they sit. Drag across the grid to select several; arrow keys nudge, R turns.</span>
      </div>

      <div v-show="!minimized" class="tools scroll">
        <section v-if="usual.length" class="col usual" data-test="usual-shapes">
          <h3>Usual shapes</h3>
          <p class="muted small">How keyboards with these keys are usually built. Pick one, then move what is different on yours.</p>
          <div class="col shapes">
            <button v-for="shape in usual" :key="shape.id" class="shape col" :class="{ on: shape.on }" :data-test="'usual-' + shape.id" @click="useShape(shape.layout)">
              <span>{{ shape.name }}</span>
              <span v-if="shape.known.length" class="like">like the {{ shape.known.join(', ') }}</span>
            </button>
          </div>
        </section>
        <section class="col">
          <h3>Size and place</h3>
          <div class="fields">
            <label v-for="(name, field) in FIELDS" :key="field" class="field">
              {{ name }}
              <input class="input" type="number" :step="field === 'r' ? 5 : 0.25" :value="shown(field)" :disabled="!chosen.length" :placeholder="chosen.length > 1 ? 'mixed' : ''" :data-test="'field-' + field" @change="setField(field, $event)" />
            </label>
            <div class="row turns">
              <button class="btn small" :disabled="!chosen.length" title="Turn left by 15° (Shift R)" @click="rotate(-150)">⟲ 15°</button>
              <button class="btn small" :disabled="!chosen.length" title="Turn right by 15° (R)" @click="rotate(150)">⟳ 15°</button>
            </div>
          </div>
          <label v-if="knobs.length" class="field">
            Knob on this key (pressing the knob is this key)
            <select class="input" data-test="knob-on-key" :disabled="only === undefined || isKnob(only)" :value="only === undefined ? '' : (knobOn(only) ?? '')" @change="setKnob(only!, ($event.target as HTMLSelectElement).value === '' ? undefined : Number(($event.target as HTMLSelectElement).value))">
              <option value="">none</option>
              <option v-for="(knob, index) in knobs" :key="knob" :value="knob">knob {{ index + 1 }}</option>
            </select>
          </label>
          <label class="field">
            Shape
            <select class="input" data-test="key-shape" :disabled="!chosen.length || picked.some(isKnob)" :value="shape" @change="setShape(($event.target as HTMLSelectElement).value)">
              <option v-if="shape === ''" value="" disabled>{{ chosen.length ? 'mixed' : '' }}</option>
              <option value="plain">One rectangle</option>
              <option v-for="name in SHAPE_NAMES" :key="name" :value="name">{{ name }}</option>
              <option value="custom">Two rectangles, your own</option>
            </select>
          </label>
          <template v-if="chosen.length && chosen.every((key) => key.second)">
            <p class="muted small">The second part, counted from the key's top-left corner:</p>
            <div class="fields second">
              <label v-for="(name, field) in SECOND_FIELDS" :key="field" class="field">
                {{ name }}
                <input class="input" type="number" step="0.25" :value="shownSecond(field)" :placeholder="chosen.length > 1 ? 'mixed' : ''" :data-test="'second-' + field" @change="setSecondField(field, $event)" />
              </label>
            </div>
          </template>
          <p class="muted small">
            <template v-if="chosen.length > 1">Left and Top move the group as one; the rest is set on every selected key. </template>
            A wider key grows into the gap on its right and pushes its neighbours only when it would touch them.
          </p>
        </section>

        <section class="col">
          <h3>Whole keyboard</h3>
          <button v-for="(pos, index) in missingKnobs" :key="pos" class="btn small" :data-test="'place-knob-' + index" @click="placeKnob(pos)">
            Put {{ knobs.length > 1 ? `knob ${knobs.indexOf(pos) + 1}` : 'the knob' }} in the picture
          </button>
          <button class="btn small" data-test="mirror" @click="mirror">Mirror {{ chosen.length ? 'selection' : 'everything' }}</button>
          <button class="btn small" data-test="reset-grid" @click="resetGrid">Reset to a plain grid</button>
        </section>

        <section class="col">
          <h3>Knobs</h3>
          <button v-if="!knobOpen" class="btn small primary" data-test="add-knob" @click="openKnob">Add a knob</button>
          <div v-else class="card col knob-form">
            <div class="row">
              <strong>Add a knob</strong>
              <span class="grow" />
              <button class="link" @click="knobOpen = false">Cancel</button>
            </div>
            <label class="field">
              Type
              <select class="input" disabled>
                <option>Wired into the matrix</option>
              </select>
            </label>
            <p class="muted small">Click a row, then do what it says. The key it uses becomes that action.</p>
            <button
              v-for="field in KNOB_FIELDS"
              :key="field.key"
              class="row knob-step"
              :class="{ on: capturing === field.key }"
              :data-test="'listen-' + field.key"
              @click="capture(field.key)"
            >
              <span class="grow">{{ field.label }}</span>
              <span class="btn small">{{ capturing === field.key ? (field.key === 'click' ? 'Press it…' : 'Turn it…') : field.key === 'click' && noClick ? 'Skipped' : knobKeys[field.key] !== undefined ? 'Key ' + knobKeys[field.key] : 'Show me' }}</span>
            </button>
            <label class="row muted small">
              <input type="checkbox" :checked="noClick" data-test="knob-no-click" @change="skipClick(($event.target as HTMLInputElement).checked)" />
              No click switch
            </label>
            <button
              class="btn small primary"
              :disabled="knobKeys.cw === undefined || knobKeys.ccw === undefined"
              data-test="add-knob-confirm"
              @click="addKnob"
            >
              Add knob
            </button>
            <p class="muted small">If an old knob is listed below, forget it first.</p>
          </div>
          <div v-for="(knob, index) in matrixKnobs" :key="index" class="row knob-row">
            <span class="muted small">
              Knob {{ index + 1 }}: {{ shownPos(knob.a_pos) }} / {{ shownPos(knob.b_pos) }}<template v-if="knob.click_pos !== undefined"> / {{ shownPos(knob.click_pos) }}</template>
            </span>
            <span class="grow" />
            <button class="btn small ghost" :data-test="'forget-knob-' + index" @click="forgetKnob(index)">Forget</button>
          </div>
        </section>

        <section class="col">
          <h3>From keyboard-layout-editor</h3>
          <textarea v-model="kleText" class="input" placeholder='Paste the "Raw data" here' data-test="kle-text" />
          <button class="btn small primary" :disabled="!kleText.trim()" data-test="kle-apply" @click="importKle">Use this layout</button>
        </section>
      </div>
    </div>
  </BottomSheet>
</template>

<style scoped>
.arrange {
  display: flex;
  flex-direction: column;
  gap: 10px;
  height: 100%;
  min-height: 0;
}

.small {
  font-size: 0.82rem;
}

.bar {
  gap: 16px;
  min-height: 40px;
  padding-right: var(--fold-room);
}

.now {
  display: flex;
  flex-direction: column;
  min-width: 110px;
  line-height: 1.25;
}

.minimized .bar {
  min-height: 0;
}

.minimized .now {
  flex-direction: row;
  align-items: baseline;
  gap: 8px;
}

.check {
  gap: 7px;
  font-size: 0.9rem;
  cursor: pointer;
}

.check input {
  accent-color: var(--accent);
}

.tools {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(300px, 1.3fr) minmax(190px, 0.8fr) minmax(220px, 1.2fr);
  gap: 24px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}

section {
  gap: 10px;
  align-items: stretch;
  min-height: 0;
}

.fields {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  align-items: end;
}

/* A number box is as wide as its column, not as wide as it likes. */
.fields .input {
  width: 100%;
}

.fields.second {
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.turns {
  gap: 6px;
}

.knob-row {
  gap: 8px;
  align-items: center;
}

.knob-form {
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
}

.knob-step {
  gap: 8px;
  align-items: center;
  padding: 4px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.knob-step.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.turns .btn {
  flex: 1;
  padding: 8px 4px;
}

p {
  margin: 0;
}

textarea {
  flex: 1;
  min-height: 70px;
  resize: none;
  font-family: ui-monospace, Menlo, Consolas, monospace;
  font-size: 0.8rem;
}

/* The usual shapes: one chip each. */
.shapes {
  gap: 6px;
}

.shape {
  gap: 1px;
  padding: 6px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
  color: var(--muted);
  font-size: 0.88rem;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.2s var(--ease),
    color 0.2s var(--ease);
}

.shape:hover {
  color: var(--text);
}

.shape.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.like {
  font-size: 0.74rem;
  opacity: 0.8;
}

/* How to arrange, said once in the bar and not over the keyboard. */
.how {
  margin-left: auto;
  padding-right: var(--fold-room, 34px);
  text-align: right;
}
</style>
