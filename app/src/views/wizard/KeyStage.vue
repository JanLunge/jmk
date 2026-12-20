<script setup lang="ts">
// The keyboard as it comes together, on one stage for the whole of the
// setup's middle: every key lands here when it is pressed, the keys sit in
// their rows, and at the end they move into the shape of the keyboard and
// get their letters. The same keycaps stay on screen throughout, so each
// step is seen to build on the one before.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useReorder } from '../../composables/useReorder'
import { legend, type Legend } from '../../lib/keycodes'
import { hasKey } from '../../lib/layout'
import type { KeyRect } from '../../lib/protocol'
import { splitRows } from '../../lib/starter'
import { useWizard, type Bank } from './useWizard'

const { session, isSplit, oneControllerSplit, banks, bankKeys, bankCount, bankLast, removeKey, shown, sideName, firstId, keyTotal, bump, view, endsOf, likelyEnds, isGuessedEnd, toggleRowEnd, morphId, moveKey, setupOf, drafted, suggestLayer, celebrating, letterRows, rowTexts, stroke, paintFrom } =
  useWizard()

/** What the stage shows: keys as they are pressed, their rows, the finished keyboard, or the keyboard to place letters on. */
const mode = computed(() => {
  if (view.value === 'suggest' && drafted.value?.suggested) return 'shape'
  if (view.value === 'letters' && drafted.value) return 'letters'
  return view.value === 'rows' ? 'rows' : 'keys'
})
/** The keys are drawn as the keyboard, not as a list in rows. */
const drawn = computed(() => mode.value === 'shape' || mode.value === 'letters')

interface Cap {
  id: string
  bank: Bank
  /** Which side, counted from the left. */
  side: number
  /** The key's place in the order it was pressed in, on its side. */
  n: number
  /** In key units. */
  x: number
  y: number
  w: number
  h: number
  r: number
  second?: KeyRect
  /** The key's position on the keyboard, once there is a keymap to show. */
  pos?: number
}
interface Area {
  bank: Bank
  x: number
  y: number
  w: number
  h: number
  rows: number
}

/** A key of the faint keyboard shown before any key is pressed. */
interface Ghost {
  x: number
  y: number
  /** The one that shows a press: where the first key will land. */
  first: boolean
}
const GHOST_ROWS = 3
/** A half of a split is at least this wide, so the stage does not jump while its first row is pressed. */
const HALF_WIDTH = 5
/** The space between the halves, in keys. */
const BETWEEN = 1.6
/** Rows that are not known yet are broken after this many keys, to fit the page. */
const LONGEST_ROW = 16

/** The keys in rows: as guessed while they are pressed, as set on the rows screen. */
function inRows() {
  const caps: Cap[] = []
  const areas: Area[] = []
  const ghosts: Ghost[] = []
  const two = isSplit.value || oneControllerSplit.value
  let left = 0
  banks.value.forEach((bank, side) => {
    const count = bankCount(bank)
    const ends = mode.value === 'rows' ? endsOf(bank) : likelyEnds(bank)
    const rows = splitRows(count, ends).flatMap((row) => (ends.length ? [row] : [...Array(Math.ceil(row.length / LONGEST_ROW)).keys()].map((at) => row.slice(at * LONGEST_ROW, (at + 1) * LONGEST_ROW))))
    const width = Math.max(two ? HALF_WIDTH : count ? 1 : 2 * HALF_WIDTH, ...rows.map((row) => row.length))
    // The left half of a split keeps its short rows at the inner edge, where its thumb keys are. Not while
    // the keys are still being pressed: a row is pressed from the left, and fills from the left.
    const inner = two && side === 0 && mode.value === 'rows'
    rows.forEach((row, line) =>
      row.forEach((n, column) => {
        const id = morphId(bank, n)
        if (id) caps.push({ id, bank, side, n, x: left + (inner ? width - row.length + column : column), y: line, w: 1, h: 1, r: 0 })
      }),
    )
    areas.push({ bank, x: left, y: 0, w: width, h: Math.max(1, rows.length), rows: rows.length })
    // Nothing pressed yet: a faint keyboard where the keys will come, as large as they will be.
    if (!count) for (let at = 0; at < GHOST_ROWS * width; at++) ghosts.push({ x: left + (at % width), y: Math.floor(at / width), first: at === 0 })
    left += width + BETWEEN
  })
  const height = Math.max(isSplit.value || oneControllerSplit.value || ghosts.length ? GHOST_ROWS : 1, ...areas.map((area) => area.h))
  return { caps, ghosts, areas: areas.map((area) => ({ ...area, h: height })), width: Math.max(1, left - BETWEEN), height }
}

/** The keys in the shape of the suggested keyboard. */
function inShape() {
  const draft = drafted.value!
  const caps: Cap[] = []
  banks.value.forEach((bank, side) => {
    bankKeys(bank).forEach((_, n) => {
      const id = morphId(bank, n)
      const pos = id === undefined ? -1 : draft.ids.indexOf(id)
      const key = draft.layout[pos]
      if (id && hasKey(key)) caps.push({ id, bank, side, n, pos, x: key.x / 100, y: key.y / 100, w: key.w / 100, h: key.h / 100, r: key.r, second: key.second && { x: key.second.x / 100, y: key.second.y / 100, w: key.second.w / 100, h: key.second.h / 100 } })
    })
  })
  // A turned key reaches a little past its own square.
  const reach = (cap: Cap) => (cap.r ? 0.2 : 0)
  const minX = Math.min(...caps.map((cap) => cap.x + Math.min(0, cap.second?.x ?? 0) - reach(cap)))
  const minY = Math.min(...caps.map((cap) => cap.y - reach(cap)))
  for (const cap of caps) {
    cap.x -= minX
    cap.y -= minY
  }
  const width = Math.max(...caps.map((cap) => cap.x + Math.max(cap.w, (cap.second?.x ?? 0) + (cap.second?.w ?? 0)) + reach(cap)))
  const height = Math.max(...caps.map((cap) => cap.y + cap.h + reach(cap)))
  const areas = banks.value.map((bank, side) => {
    const own = caps.filter((cap) => cap.side === side)
    const x = Math.min(...own.map((cap) => cap.x))
    return { bank, x, y: 0, w: Math.max(...own.map((cap) => cap.x + cap.w)) - x, h: height, rows: 0 }
  })
  return { caps, ghosts: [] as Ghost[], areas, width, height }
}

const scene = computed(() => {
  void bump.value
  return drawn.value ? inShape() : inRows()
})

// --- Size: as large as the page allows -------------------------------------------
const root = ref<HTMLElement>()
const room = ref({ w: 900, h: 360 })
let observer: ResizeObserver | undefined
onMounted(() => {
  // As wide as the page, and as high as it leaves once the words above and the controls below have their room.
  observer = new ResizeObserver(([entry]) => (room.value = { w: entry.contentRect.width, h: Math.max(170, Math.min(460, entry.contentRect.height - 250)) }))
  if (root.value?.parentElement) observer.observe(root.value.parentElement)
})
onBeforeUnmount(() => observer?.disconnect())
/** A key unit in pixels. */
const unit = computed(() => {
  const { width, height } = scene.value
  // Room for a few rows more than there are, so a row added does not shrink everything at once.
  return Math.max(26, Math.min(72, room.value.w / Math.max(width, 6), room.value.h / Math.max(height, 4)))
})
const px = (units: number) => `${Math.round(units * unit.value * 10) / 10}px`
/** The gap around a keycap, of its unit. */
const GAP = 0.05
const capStyle = (cap: Cap, index: number) => ({
  left: px(cap.x + GAP),
  top: px(cap.y + GAP),
  width: px(cap.w - 2 * GAP),
  height: px(cap.h - 2 * GAP),
  transform: cap.r ? `rotate(${cap.r}deg)` : undefined,
  '--i': index,
  // The letters come on as a wave from the left.
  '--wave': `${Math.round((cap.x / Math.max(1, scene.value.width)) * 420)}ms`,
})
const secondStyle = (cap: Cap) => cap.second && { left: px(cap.second.x), top: px(cap.second.y), width: px(cap.second.w - 2 * GAP), height: px(cap.second.h - 2 * GAP) }

// --- Moving between the steps: the keys set off one after the other ----------------
const travelling = ref(false)
let settle: ReturnType<typeof setTimeout> | undefined
watch(mode, () => {
  travelling.value = true
  clearTimeout(settle)
  settle = setTimeout(() => (travelling.value = false), 1100)
})
onBeforeUnmount(() => clearTimeout(settle))

// --- What is on a key -------------------------------------------------------------
const actionAt = (cap: Cap) => (cap.pos === undefined ? undefined : drafted.value?.suggested?.layers[suggestLayer.value]?.[cap.pos])
function legendOf(cap: Cap): Legend | undefined {
  if (mode.value === 'letters') {
    // The characters of the rows placed so far.
    const row = letterRows.value.findIndex((keys) => cap.pos !== undefined && keys.includes(cap.pos))
    const char = row < 0 ? undefined : rowTexts.value[row][letterRows.value[row].indexOf(cap.pos!)]
    return char ? { main: char.toUpperCase(), kind: 'key' } : undefined
  }
  const action = actionAt(cap)
  return mode.value !== 'shape' || action === undefined || action === 'Transparent' ? undefined : legend(action)
}
/** Under the drag that chooses a row's keys. */
const inStroke = (cap: Cap) => mode.value === 'letters' && cap.pos !== undefined && stroke.value.includes(cap.pos)
/** A key that does nothing of its own on the layer shown. */
const through = (cap: Cap) => mode.value === 'shape' && suggestLayer.value > 0 && actionAt(cap) === 'Transparent'
const isLast = (cap: Cap) => !drawn.value && shown.value?.id === cap.bank.id && bankLast(cap.bank) === cap.n
const isEnd = (cap: Cap) => mode.value === 'rows' && endsOf(cap.bank).includes(cap.n)

const reorder = useReorder((id, from, to) => {
  const session = banks.value.find((bank) => bank.session.id === id)?.session
  if (session) moveKey(session, from, to)
})
function down(event: PointerEvent, cap: Cap) {
  if (mode.value === 'letters') {
    if (cap.pos !== undefined) paintFrom(cap.pos)
  } else if (mode.value !== 'shape') reorder.down(event, cap.bank.session.id, cap.bank.from + cap.n)
}
function click(cap: Cap) {
  if (mode.value === 'rows') toggleRowEnd(cap.bank, cap.n)
}
const title = (cap: Cap) => {
  if (mode.value === 'keys') return 'Drag to put it where it belongs'
  if (mode.value !== 'rows') return undefined
  if (isGuessedEnd(cap.bank, cap.n)) return 'A guess: this key probably ends its row. Click if it does not.'
  return isEnd(cap) ? 'Ends its row. Click to take that back. Drag to move it.' : 'Click if this is the last key of its row. Drag to move it.'
}
const capTest = (cap: Cap) => (mode.value === 'keys' ? `found-key-${cap.side + 1}-${cap.n}` : mode.value === 'rows' ? `row-key-${cap.side + 1}-${cap.n}` : undefined)
const sideLabel = (area: Area, side: number) => (firstId.value || oneControllerSplit.value ? sideName(area.bank) : side ? 'the other half' : 'one half')
const keysOn = (bank: Bank) => bankCount(bank)
// A key that is there already dips when it is pressed again: once for each press, whatever else the
// keyboard reports meanwhile. A new key drops in instead, and that is its one movement.
const pressed = computed(() => (bump.value, banks.value.map((bank) => ({ bank, presses: setupOf(bank.session).collector.presses, keys: keysOn(bank), last: bankLast(bank) }))))
watch(pressed, (now, before) => {
  for (const [index, each] of now.entries()) {
    const was = before?.[index]
    if (!was || was.bank.id !== each.bank.id || each.presses <= was.presses || each.keys !== was.keys || each.last === undefined) continue
    const id = morphId(each.bank, each.last)
    const face = id && root.value?.querySelector(`[data-morph="${CSS.escape(id)}"] .face`)
    if (face) face.animate([{ transform: 'none' }, { transform: 'translateY(3px) scale(0.94)', offset: 0.35 }, { transform: 'none' }], { duration: 320, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' })
  }
})
</script>

<template>
  <div
    ref="root"
    class="stage"
    :class="[mode, { travelling, celebrating, split: isSplit || oneControllerSplit }]"
    :style="{ width: px(scene.width), height: px(scene.height) }"
    :data-test="mode === 'shape' ? 'suggested-board' : mode === 'letters' ? 'letters-board' : 'key-stage'"
  >
    <!-- Where each half's keys go; the names tests and screen readers find a half by. -->
    <div
      v-for="(area, side) in scene.areas"
      :key="area.bank.id"
      class="area"
      :class="{ live: (isSplit || oneControllerSplit) && !drawn && keyTotal > 0 && (mode === 'rows' || shown?.id === area.bank.id) }"
      :style="{ left: px(area.x), top: px(area.y), width: px(area.w), height: px(area.h) }"
      :data-test="mode === 'rows' ? 'rows-' + (side + 1) : 'found-' + (side + 1)"
      :data-rows="mode === 'rows' ? area.rows : undefined"
    >
      <div class="area-name" :data-test="mode === 'keys' ? (area.bank.session === session ? 'found' : 'found-other') : undefined">
        <template v-if="(isSplit || oneControllerSplit) && !drawn">
          <span class="side" :class="{ on: shown?.id === area.bank.id && keyTotal > 0 }">{{ sideLabel(area, side) }}</span>
          <span class="muted">
            <template v-if="mode === 'rows'">{{ area.rows }} {{ area.rows === 1 ? 'row' : 'rows' }}</template>
            <template v-else-if="keysOn(area.bank)">{{ keysOn(area.bank) }} keys</template>
            <template v-else>no key pressed on this half yet</template>
          </span>
        </template>
      </div>
    </div>

    <!-- Before the first key: a faint keyboard, and on it a key being pressed, to say what to do. -->
    <TransitionGroup name="ghost" appear>
      <div
        v-for="ghost in scene.ghosts"
        :key="ghost.x + ':' + ghost.y"
        class="ghost"
        :class="{ first: ghost.first }"
        :style="{ left: px(ghost.x + GAP), top: px(ghost.y + GAP), width: px(1 - 2 * GAP), height: px(1 - 2 * GAP), '--at': ghost.x + ghost.y }"
        aria-hidden="true"
      >
        <span v-if="ghost.first" class="finger" />
      </div>
    </TransitionGroup>

    <TransitionGroup name="land">
      <div
        v-for="(cap, index) in scene.caps"
        :key="cap.id"
        class="cap"
        :class="[legendOf(cap)?.kind, { last: isLast(cap), end: isEnd(cap), guessed: isEnd(cap) && isGuessedEnd(cap.bank, cap.n), through: through(cap), stroke: inStroke(cap), blank: mode === 'letters' && !legendOf(cap), 'drag-from': reorder.isDragged(cap.bank.session.id, cap.bank.from + cap.n), movable: !drawn, paintable: mode === 'letters' }]"
        :style="capStyle(cap, index)"
        :title="title(cap)"
        :data-morph="cap.id"
        :data-pos="cap.pos"
        :data-reorder="drawn ? undefined : cap.bank.session.id + ':' + (cap.bank.from + cap.n)"
        :data-test="capTest(cap)"
        @pointerdown="down($event, cap)"
        @click="click(cap)"
      >
        <span v-if="cap.second" class="second" :style="secondStyle(cap)" />
        <span class="face">
          <Transition name="legend">
            <span v-if="legendOf(cap)" :key="suggestLayer + ':' + legendOf(cap)!.main + (legendOf(cap)!.sub ?? '')" class="legend">
              <span class="main" :class="{ long: legendOf(cap)!.main.length > 2 }" data-morph-text>{{ legendOf(cap)!.main }}</span>
              <span v-if="legendOf(cap)!.sub" class="sub">{{ legendOf(cap)!.sub }}</span>
            </span>
          </Transition>
        </span>
        <span v-if="isEnd(cap)" class="end-mark" aria-hidden="true">↵</span>
        <button v-if="mode === 'keys'" class="remove" title="Not a key" data-no-drag @click.stop="removeKey(cap.bank, cap.n)">×</button>
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.stage {
  position: relative;
  flex: none;
  margin: 26px auto 8px;
  transition:
    width 0.5s var(--ease),
    height 0.5s var(--ease);
}

/* --- A half ------------------------------------------------------------------- */
.area {
  position: absolute;
  pointer-events: none;
  transition:
    left 0.5s var(--ease),
    width 0.5s var(--ease),
    height 0.5s var(--ease);
}

/* A soft light under the half being pressed, instead of a box around it. Under both where the rows are marked: a row end is pressed on either. */
.area::before {
  content: '';
  position: absolute;
  inset: -18px -22px;
  border-radius: 28px;
  background: radial-gradient(closest-side, var(--accent-soft), transparent);
  opacity: 0;
  transition: opacity 0.4s var(--ease);
}

.area.live::before {
  opacity: 1;
}

.area-name {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 100%;
  min-height: 1px;
  padding-bottom: 6px;
  display: flex;
  gap: 8px;
  justify-content: center;
  align-items: baseline;
  font-size: 0.8rem;
  white-space: nowrap;
}

.side {
  font-weight: 600;
  color: var(--muted);
  transition: color 0.2s var(--ease);
}

.side.on {
  color: var(--accent);
}

/* --- Before the first key: a faint keyboard with one key being pressed ----------------- */
.ghost {
  position: absolute;
  border-radius: 20%;
  border: 1.5px solid color-mix(in srgb, var(--muted) 45%, transparent);
  background: color-mix(in srgb, var(--cap-top) 38%, transparent);
  opacity: 0.8;
  animation: breathe 3.2s ease-in-out infinite;
  animation-delay: calc(var(--at) * 90ms);
  pointer-events: none;
}

.ghost.first {
  border-color: var(--accent);
  opacity: 1;
  animation: tap 1.9s var(--ease) infinite;
}

/* The finger: a soft dot that comes down on the key. */
.finger {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 46%;
  aspect-ratio: 1;
  margin: -23% 0 0 -23%;
  border-radius: 50%;
  background: var(--accent);
  animation: finger 1.9s var(--ease) infinite;
}

@keyframes breathe {
  50% {
    opacity: 0.45;
  }
}

@keyframes tap {
  0%,
  100% {
    transform: none;
    background: color-mix(in srgb, var(--accent) 8%, transparent);
  }
  42% {
    transform: translateY(4px) scale(0.93);
    background: color-mix(in srgb, var(--accent) 34%, transparent);
    box-shadow: 0 0 1.6em -0.3em var(--accent);
  }
  60% {
    transform: none;
  }
}

@keyframes finger {
  0%,
  100% {
    opacity: 0;
    transform: translateY(-70%) scale(1.5);
  }
  42% {
    opacity: 0.9;
    transform: scale(1);
  }
  75% {
    opacity: 0;
    transform: scale(1.9);
  }
}

/* The faint keyboard comes up large out of the small picture before it, and makes way for the real keys. */
.ghost-enter-active {
  transition:
    opacity 0.5s var(--ease),
    transform 0.6s cubic-bezier(0.3, 1.2, 0.4, 1);
  transition-delay: calc(var(--at) * 22ms);
}

.ghost-enter-from {
  opacity: 0;
  transform: scale(0.4);
}

.ghost-leave-active {
  transition:
    opacity 0.3s,
    transform 0.3s;
  animation: none;
}

.ghost-leave-to {
  opacity: 0;
  transform: scale(0.8);
}

/* --- A keycap ------------------------------------------------------------------- */
.cap {
  position: absolute;
  transition:
    left 0.24s var(--ease),
    top 0.24s var(--ease),
    width 0.24s var(--ease),
    height 0.24s var(--ease),
    transform 0.24s var(--ease),
    opacity 0.2s var(--ease);
  user-select: none;
  touch-action: none;
}

/* From one step to the next the keys take their time, and set off one after the other. */
.travelling .cap {
  transition-duration: 0.62s;
  transition-timing-function: cubic-bezier(0.3, 1.25, 0.4, 1);
  transition-delay: calc(var(--i) * 9ms);
}

.cap.movable {
  cursor: grab;
}

.rows .cap.movable,
.cap.paintable {
  cursor: pointer;
}

/* Placing letters: a key without a character yet is an outline to be filled. */
.blank .face {
  background: color-mix(in srgb, var(--cap-top) 30%, transparent);
  box-shadow: inset 0 0 0 1.5px var(--line);
}

.paintable:hover .face {
  box-shadow: inset 0 0 0 2px var(--muted);
}

.stroke .face {
  background: linear-gradient(180deg, var(--accent), color-mix(in srgb, var(--accent) 80%, #000));
  box-shadow: 0 0 1.2em -0.2em var(--accent);
}

.face,
.second {
  position: absolute;
  border-radius: 20%;
  background: linear-gradient(180deg, var(--cap-top), color-mix(in srgb, var(--cap-top) 82%, var(--cap)));
  box-shadow:
    0 0.14em 0 0.02em var(--cap),
    0 0.5em 0.9em -0.3em rgb(0 0 0 / 0.45),
    inset 0 1px 0 rgb(255 255 255 / 0.07);
}

.face {
  inset: 0;
  display: grid;
  place-items: center;
  color: var(--cap-text);
  font-size: 1rem;
  transition:
    background 0.25s var(--ease),
    box-shadow 0.25s var(--ease);
}

/* The key pressed last. */
.last .face {
  background: linear-gradient(180deg, var(--accent), color-mix(in srgb, var(--accent) 80%, #000));
  box-shadow:
    0 0.14em 0 0.02em color-mix(in srgb, var(--accent) 55%, #000),
    0 0 1.4em -0.2em var(--accent);
}


.through {
  opacity: 0.28;
}

.mod .face,
.layer .face {
  background: linear-gradient(180deg, color-mix(in srgb, var(--cap-top) 78%, var(--accent)), color-mix(in srgb, var(--cap) 80%, var(--accent)));
}

/* A new key drops onto the stage. */
.land-enter-active .face {
  animation: land 0.5s cubic-bezier(0.3, 1.5, 0.5, 1) both;
}

.land-leave-active {
  transition: opacity 0.15s;
}

.land-leave-to {
  opacity: 0;
}

@keyframes land {
  from {
    opacity: 0;
    transform: translateY(-34px) scale(1.3);
  }
  55% {
    opacity: 1;
    transform: translateY(3px) scale(0.95);
  }
}

/* --- Where a row ends -------------------------------------------------------------- */
.end .face {
  box-shadow:
    0 0 0 2px var(--accent),
    0 0.14em 0 0.02em var(--cap);
  background: linear-gradient(180deg, var(--accent), color-mix(in srgb, var(--accent) 80%, #000));
}

/* A guess is an outline; what the user set is filled in. */
.end.guessed .face {
  background: linear-gradient(180deg, var(--cap-top), color-mix(in srgb, var(--cap-top) 82%, var(--cap)));
  box-shadow: 0 0.14em 0 0.02em var(--cap);
  outline: 2px dashed var(--accent);
  outline-offset: -2px;
}

.end-mark {
  position: absolute;
  right: -7px;
  top: -8px;
  width: 19px;
  height: 19px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--bg, var(--panel));
  border: 1.5px solid var(--accent);
  color: var(--accent);
  font-size: 0.68rem;
  animation: mark 0.3s cubic-bezier(0.3, 1.6, 0.5, 1);
}

.guessed .end-mark {
  border-style: dashed;
}

@keyframes mark {
  from {
    transform: scale(0);
  }
}

.rows .cap:not(.end):hover .face {
  box-shadow:
    0 0 0 2px var(--muted),
    0 0.14em 0 0.02em var(--cap);
}

/* --- The letters -------------------------------------------------------------------- */
.legend {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  line-height: 1.05;
}

.main {
  font-weight: 650;
  font-size: 1.12em;
}

.main.long {
  font-size: 0.68em;
}

.sub {
  margin-top: 2px;
  font-size: 0.46em;
  color: var(--muted);
}

.legend-enter-active {
  transition:
    opacity 0.35s var(--ease),
    transform 0.4s cubic-bezier(0.3, 1.5, 0.5, 1);
}

/* Arriving with the shape, the letters wait for the keys, then come on from the left. */
.travelling .legend-enter-active {
  transition-delay: calc(520ms + var(--wave));
}

.legend-leave-active {
  transition: opacity 0.1s;
}

.legend-enter-from {
  opacity: 0;
  transform: translateY(5px) scale(0.7);
}

.legend-leave-to {
  opacity: 0;
}

/* --- Taking a key out again --------------------------------------------------------- */
.remove {
  position: absolute;
  right: -6px;
  top: -6px;
  width: 18px;
  height: 18px;
  padding: 0;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 50%;
  background: var(--muted);
  color: var(--panel);
  font-size: 0.75rem;
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s;
}

.cap:hover .remove {
  opacity: 1;
}

/* --- Done: a wave of light runs over the keyboard ------------------------------------- */
.celebrating .face {
  animation: glow 0.9s var(--ease) both;
  animation-delay: var(--wave);
}

@keyframes glow {
  35% {
    background: linear-gradient(180deg, var(--accent), color-mix(in srgb, var(--accent) 80%, #000));
    box-shadow: 0 0 1.6em -0.1em var(--accent);
    transform: translateY(-4px);
  }
}
</style>
