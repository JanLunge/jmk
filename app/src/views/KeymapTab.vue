<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import ActionPicker from '../components/ActionPicker.vue'
import BottomSheet from '../components/BottomSheet.vue'
import KeyboardView from '../components/KeyboardView.vue'
import KeymapOverview from '../components/KeymapOverview.vue'
import LayoutEditor from '../components/LayoutEditor.vue'
import LetterRows from '../components/LetterRows.vue'
import StarterKeymaps from '../components/StarterKeymaps.vue'
import { useLayerOptions } from '../composables/useLayerOptions'
import { useLetters } from '../composables/useLetters'
import { useMarquee } from '../composables/useMarquee'
import { useTypeToAssign } from '../composables/useTypeToAssign'
import { attempt, partnerOf, toast } from '../lib/app'
import { localPositions } from '../lib/definition'
import { dropped, landOn } from '../lib/drag'
import { knobsAt } from '../lib/keymap'
import { heldOn, LAYER_COLORS, layerColor, layerColorNumber, layerLegend, topLayer as topLayerOf } from '../lib/layers'
import { hasKey } from '../lib/layout'
import type { Action } from '../lib/protocol'
import { ALPHAS } from '../lib/starter'
import { canColorLayers, canJoinLayers, canKeepLetterRows, knobPositions, positionCount, setAction, setLayerCount, type Session } from '../lib/session'

const props = defineProps<{ session: Session }>()

const layer = ref(0)
/** Editing one layer's keys, arranging the picture of the keyboard, or looking at all layers. */
const view = ref<'edit' | 'layout' | 'all'>('edit')
/** The layout tools while they are open. The keyboard is then drawn from their draft, and a press on a key goes to them. */
const arranger = ref<InstanceType<typeof LayoutEditor>>()
const VIEWS = [
  { id: 'edit', name: 'Keys', test: 'view-keys', title: 'Choose what each key does', icon: 'M6 5h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM9 15l3-6 3 6M10 13h4' },
  { id: 'layout', name: 'Layout', test: 'edit-layout', title: 'Move, size and turn the keys so the picture matches your keyboard', icon: 'M12 3v18M3 12h18M12 3 9.5 5.5M12 3l2.5 2.5M12 21l-2.5-2.5M12 21l2.5-2.5M3 12l2.5-2.5M3 12l2.5 2.5M21 12l-2.5-2.5M21 12l-2.5 2.5' },
  { id: 'all', name: 'All layers', test: 'all-layers', title: 'See every layer side by side', icon: 'm12 4 9 4.5-9 4.5-9-4.5ZM3 13l9 4.5 9-4.5M3 17l9 4.5' },
] as const
/** The keys being edited. What is picked goes on all of them; the last one is the one shown. */
// Nothing is selected at first: the keyboard has the page, and the sheet comes up with the first key picked.
const selection = ref<number[]>([])
const selected = computed<number | undefined>({
  get: () => selection.value[selection.value.length - 1],
  set: (pos) => (selection.value = pos === undefined ? [] : [pos]),
})
watch(() => props.session.layers.length, (count) => (layer.value = Math.min(layer.value, count - 1)))

const actions = computed(() => props.session.layers[layer.value] ?? [])
const keyLegend = (pos: number) => layerLegend(props.session, layer.value, pos)
/** While arranging, every key also says which position of the keymap it is. */
const boardLegend = (pos: number) => {
  const drawn = keyLegend(pos)
  return arranger.value && drawn ? { ...drawn, sub: String(pos) } : drawn
}

// A held key lights up fully only if the keyboard is doing what is drawn on
// it here. Held keys that used another layer, or that the keyboard has not
// acted on (an undecided hold-tap, part of a combo), are marked faintly.
/**
 * The keys held, on this half and, with both halves open, on the other: the
 * half that does not type reports only its own keys, so its page would miss
 * the other half's.
 */
const held = computed(() => {
  const mine = heldOn(props.session, layer.value)
  const other = partnerOf(props.session)
  if (!other || other.closed) return mine
  const theirs = heldOn(other, layer.value)
  const here = new Set([...mine.here, ...theirs.here])
  return { here, elsewhere: new Set([...mine.elsewhere, ...theirs.elsewhere].filter((pos) => !here.has(pos))) }
})
/** The layer new presses are looked up on first. */
const topLayer = computed(() => topLayerOf(props.session))
const layerActive = (index: number) => props.session.layerAware && (props.session.activeLayers & (1 << index)) !== 0

/** Knob directions live after this half's switches in the keymap. */
const knobs = computed(() => knobsAt(localPositions(props.session.hardware), props.session.hardware.encoders.length))
/** Knobs without a place in the picture get buttons under it. */
const looseKnobs = computed(() => knobs.value.filter((knob) => !hasKey(props.session.layout[knob.ccw])))

async function change(action: Action) {
  const keys = [...selection.value]
  await attempt(async () => {
    for (const pos of keys) await setAction(props.session, layer.value, pos, action)
  })
}

// --- Layer colours -------------------------------------------------------------
/** A key that leads to a layer wears that layer's colour. */
const keyTint = (pos: number) => {
  const target = keyLegend(pos)?.layer
  return target === undefined ? undefined : layerColor(props.session, target)
}
/** The open layer's options, floating under its button. */
const pop = ref<HTMLElement>()
const { coloring, pickColor, joined, toggleJoined, popAt, openLayer } = useLayerOptions({ session: () => props.session, layer, view, pop })

// --- Dragging ------------------------------------------------------------------
/** Something from the picker landed on a key. */
async function onDrop(pos: number, event: DragEvent) {
  const dragged = dropped(event)
  if (!dragged) return
  // Dropped on one of several selected keys, it goes on all of them.
  if (!selection.value.includes(pos) || selection.value.length < 2) selected.value = pos
  const keys = [...selection.value]
  await attempt(async () => {
    for (const key of keys) await setAction(props.session, layer.value, key, landOn(actions.value[key], dragged))
  })
}

/** A key being dragged onto another to swap the two. */
const moving = ref<{ from: number; x: number; y: number; far: boolean }>()
function onDown(pos: number, event: PointerEvent) {
  coloring.value = false
  if (arranger.value) return arranger.value.down(pos, event)
  // With Shift, Cmd or Ctrl a key joins or leaves the selection.
  if (event.shiftKey || event.metaKey || event.ctrlKey) {
    selection.value = selection.value.includes(pos) ? selection.value.filter((key) => key !== pos) : [...selection.value, pos]
    return
  }
  selected.value = pos
  moving.value = { from: pos, x: event.clientX, y: event.clientY, far: false }
  const start = { x: event.clientX, y: event.clientY }
  const move = (now: PointerEvent) => {
    if (!moving.value) return
    moving.value.x = now.clientX
    moving.value.y = now.clientY
    if (Math.hypot(now.clientX - start.x, now.clientY - start.y) > 8) moving.value.far = true
  }
  window.addEventListener('pointermove', move)
  window.addEventListener(
    'pointerup',
    () => {
      window.removeEventListener('pointermove', move)
      // After the key under the pointer has had its say.
      setTimeout(() => (moving.value = undefined))
    },
    { once: true },
  )
}
async function onUp(pos: number) {
  const drag = moving.value
  moving.value = undefined
  if (!drag?.far || drag.from === pos) return
  const [a, b] = [actions.value[drag.from], actions.value[pos]]
  if (a === undefined || b === undefined) return
  selected.value = pos
  const done = await attempt(async () => {
    await setAction(props.session, layer.value, drag.from, b)
    await setAction(props.session, layer.value, pos, a)
    return true
  })
  if (done) toast('Swapped the two keys')
}

// --- Typing on the computer's own keyboard fills in the keymap ---------------
/**
 * The sheet under the keyboard, folded down to one bar. By itself it is
 * folded while no key is selected, so the keyboard has the room, and comes up
 * with a key. Folded or opened by hand, it stays that way until keys are
 * selected again or let go of.
 */
// --- Selecting several keys by dragging across them -----------------------------
const board = ref<HTMLElement>()
const { marquee, bandDown } = useMarquee({ board, selection })

const foldedByHand = ref<boolean>()
const wantsFolded = computed(() => foldedByHand.value ?? (view.value === 'edit' && selection.value.length === 0))
/** As it is drawn now: it follows `wantsFolded` in one movement, the keyboard growing or shrinking with it. */
const folded = ref(wantsFolded.value)
/**
 * Not while a key is dragged or keys are dragged across: the keyboard would
 * change its size under the pointer, and other keys would be under it than
 * the ones meant. The sheet follows when the pointer lets go.
 */
const dragging = computed(() => moving.value !== undefined || marquee.value !== undefined)
watch([wantsFolded, dragging], ([now, busy]) => {
  if (busy || now === folded.value) return
  const change = async () => {
    folded.value = now
    await nextTick()
  }
  const still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
  if (!document.startViewTransition || still) void change()
  else document.startViewTransition(change)
})
const minimized = computed({
  get: () => folded.value,
  set: (to: boolean) => (foldedByHand.value = to),
})
watch(
  () => selection.value.length > 0,
  () => (foldedByHand.value = undefined),
)
// The letters are placed in a dialog; typing waits while it is open.
const { lettersOpen, letterRowsDraft, alphasDraft, openLetters, applyLetters, wantsLetters } = useLetters({ session: () => props.session, layer })
const { typing } = useTypeToAssign({ session: () => props.session, layer, selection, selected, view, lettersOpen, knobs })

const maxLayers = props.session.info.max_layers
/** One layer change at a time: each builds on the count the last one left. */
const countingLayers = ref(false)
async function changeLayers(by: number) {
  if (countingLayers.value) return
  countingLayers.value = true
  await attempt(() => setLayerCount(props.session, props.session.layers.length + by))
  countingLayers.value = false
  if (by > 0) layer.value = props.session.layers.length - 1
  view.value = 'edit'
}
/** The dialog of whole keymaps usual for this keyboard's shape. */
const starterOpen = ref(false)
const addLayer = () => changeLayers(1)
const removeLayer = () => changeLayers(-1)
const layerElsewhere = computed(() => held.value.elsewhere.size > 0 && topLayer.value !== undefined && topLayer.value !== layer.value)
const selectedAction = computed(() => (selected.value === undefined ? undefined : actions.value[selected.value]))
const mixed = computed(() => new Set(selection.value.map((pos) => JSON.stringify(actions.value[pos]))).size > 1)

const missingRemote = computed(() => props.session.layout.length > positionCount(props.session))
</script>

<template>
  <div class="keymap" :class="{ all: view === 'all', minimized }">
    <div class="stage col" :class="{ gridded: arranger }">
      <div class="layers row" data-test="layers">
        <TransitionGroup name="pop">
          <button
            v-for="(_, index) in session.layers"
            :key="index"
            class="layer"
            :class="{ on: view !== 'all' && layer === index, live: index > 0 && layerActive(index) }"
            :style="{ '--tint': layerColor(session, index) ?? 'var(--muted)' }"
            :data-test="'layer-' + index"
            :title="view === 'edit' && layer === index ? 'Click again to change its colour or what turns it on' : ''"
            :aria-expanded="view === 'edit' && layer === index ? coloring : undefined"
            @click="openLayer(index, $event)"
          >
            <span class="swatch" :data-test="'layer-swatch-' + index" />
            Layer {{ index }}
            <span v-if="index === 0" class="muted small">base</span>
            <span v-if="index > 0 && layerActive(index)" class="live-dot" title="Active on the keyboard right now" data-test="layer-live" />
            <!-- Says that the open layer has more to it: its options hang from here. -->
            <svg v-if="view === 'edit' && layer === index" class="more" :class="{ open: coloring }" viewBox="0 0 12 12" aria-hidden="true"><path d="m2.5 4.5 3.5 3.5 3.5-3.5" /></svg>
          </button>
        </TransitionGroup>
        <button class="btn small ghost" title="Add a layer" :disabled="countingLayers || session.layers.length >= maxLayers" data-test="add-layer" @click="addLayer">+</button>
        <button v-if="session.layers.length > 1" class="btn small ghost" title="Remove the last layer" :disabled="countingLayers" data-test="remove-layer" @click="removeLayer">−</button>
        <span class="grow" />
        <!-- Helpers for filling in the keys; they only make sense while doing that. -->
        <template v-if="view === 'edit'">
          <button class="tool" title="Put QWERTY, Colemak or Dvorak on this layer in one go" data-test="letters-open" @click="openLetters">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="12" rx="3" /><path d="M7.5 10h.01M12 10h.01M16.5 10h.01M8 14h8" /></svg>
            Place letters
          </button>
          <button class="tool" title="Whole keymaps that are usual for a keyboard shaped like this one" data-test="starter-open" @click="starterOpen = true">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="6" rx="2" /><rect x="3" y="14" width="18" height="6" rx="2" /><path d="M7 7h.01M11 7h.01M7 17h6" /></svg>
            Ready-made keymaps
          </button>
          <!-- Let go of the switch once flipped: the next key press is meant for the keymap, not for the switch. -->
          <button
            class="tool"
            :class="{ on: typing }"
            role="switch"
            :aria-checked="typing"
            title="Press a key on your computer's keyboard to put it on the selected key, and move on to the next"
            data-test="typing"
            @click="((typing = !typing), ($event.currentTarget as HTMLElement).blur())"
          >
            <span class="track" aria-hidden="true" />
            Type to assign
          </button>
        </template>
        <!-- What the keyboard below is for right now. Always in the same place, so it is also the way back. -->
        <div class="views" role="tablist" aria-label="What to do with the keyboard">
          <button v-for="each in VIEWS" :key="each.id" class="view" :class="{ on: view === each.id }" role="tab" :aria-selected="view === each.id" :title="each.title" :data-test="each.test" @click="((view = each.id), (coloring = false))">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="each.icon" /></svg>
            {{ each.name }}
          </button>
        </div>

        <!-- Floats over the keyboard: nothing below moves when it opens. -->
        <Transition name="rise">
          <div
            v-if="coloring && view === 'edit'"
            ref="pop"
            class="layer-pop card col"
            :style="{ left: popAt.left + 'px', top: popAt.top + 'px', '--tint': layerColor(session, layer) ?? 'var(--muted)' }"
            role="dialog"
            :aria-label="'Layer ' + layer"
            data-test="layer-colors"
          >
            <div class="row pop-head">
              <span class="swatch" />
              <strong>Layer {{ layer }}</strong>
              <span v-if="layer === 0" class="muted small">base</span>
            </div>
            <div class="col part">
              <span class="muted small">Colour</span>
              <div class="row swatches">
                <button
                  v-for="(color, index) in LAYER_COLORS"
                  :key="color.name"
                  class="color"
                  :class="{ on: layerColorNumber(session.layerColors, layer) === index + 1 }"
                  :style="{ background: color.hex }"
                  :title="color.name"
                  :data-test="'color-' + (index + 1)"
                  @click="pickColor(index + 1)"
                />
              </div>
              <span v-if="!canColorLayers(session)" class="muted small">Update the firmware under Hardware for the keyboard to remember it.</span>
            </div>
            <div v-if="layer > 0 && session.layers.length > 3 && canJoinLayers(session)" class="col part">
              <span class="muted small">Also on while these are on together</span>
              <div class="row swatches">
                <template v-for="(_, other) in session.layers" :key="other">
                  <button v-if="other > 0 && other !== layer" class="btn small" :class="{ primary: joined & (1 << other) }" :data-test="'join-' + other" @click="toggleJoined(other)">
                    Layer {{ other }}
                  </button>
                </template>
              </div>
              <span class="muted small">For a third layer reached with two layer keys.</span>
            </div>
          </div>
        </Transition>
      </div>

      <KeymapOverview v-if="view === 'all'" :session="session" />

      <template v-else>
        <!-- One keyboard for both: arranging it puts it on a grid, and nothing moves. -->
        <div ref="board" class="board" :class="{ gridded: arranger }" :title="arranger ? '' : 'Drag a key onto another to swap them. Shift-click or drag across keys to change several at once.'" @pointerdown="bandDown">
          <KeyboardView
            :layout="arranger?.draft ?? session.layout"
            :frame="arranger?.frame"
            :grid="!!arranger"
            :legend="boardLegend"
            :tint="keyTint"
            :pressed="held.here"
            :pressed-elsewhere="held.elsewhere"
            :selected="arranger?.selected ?? selection"
            :knobs="knobPositions(session)"
            :max-unit="minimized ? 120 : 80"
            interactive
            :droppable="!arranger"
            data-test="keymap-board"
            data-morph-board
            @down="onDown"
            @up="onUp"
            @drop="onDrop"
          />
          <div v-if="looseKnobs.length" class="knobs row" :class="{ away: arranger }">
            <div v-for="knob in looseKnobs" :key="knob.index" class="knob row">
              <button class="turn" :class="{ on: selected === knob.ccw }" :data-test="'knob-' + knob.index + '-ccw'" @click="selected = knob.ccw">
                ⟲ <strong>{{ keyLegend(knob.ccw)?.main || '·' }}</strong>
              </button>
              <span class="dial" />
              <button class="turn" :class="{ on: selected === knob.cw }" :data-test="'knob-' + knob.index + '-cw'" @click="selected = knob.cw">
                <strong>{{ keyLegend(knob.cw)?.main || '·' }}</strong> ⟳
              </button>
            </div>
          </div>
        </div>
        <!-- These lie over the bottom edge of the picture's room and take none of it: the keyboard has it all. -->
        <div class="small hints">
          <span v-if="view !== 'layout' && wantsLetters" class="nudge" data-test="letters-nudge">
            No letters on this keyboard yet.
            <button class="btn small primary" data-test="letters-nudge-open" @click="openLetters">Place the letters</button>
            <span class="muted">QWERTY, Colemak or Dvorak in one go</span>
          </span>
          <span v-if="view === 'edit' && (layerElsewhere || missingRemote)" class="muted" data-test="keymap-hint">
            <template v-if="layerElsewhere">Layer {{ topLayer }} is active on the keyboard, so the faintly marked keys are doing what that layer says.</template>
            <template v-if="missingRemote"> The other half is not connected right now; its keys can still be edited.</template>
          </span>
        </div>
      </template>
    </div>

    <LayoutEditor v-if="view === 'layout'" ref="arranger" v-model:selection="selection" v-model:minimized="minimized" :session="session" />
    <BottomSheet v-else-if="view === 'edit'" v-model:minimized="minimized" data-test="picker">
      <ActionPicker
        :action="selectedAction"
        :layer-count="session.layers.length"
        :current-layer="layer"
        :session="session"
        :layer-colors="session.layerColors"
        :count="selection.length"
        :mixed="mixed"
        :minimized="minimized"
        @change="change"
        @minimize="minimized = $event"
      />
    </BottomSheet>

    <div v-if="marquee" class="marquee" :style="{ left: marquee.x + 'px', top: marquee.y + 'px', width: marquee.w + 'px', height: marquee.h + 'px' }" data-test="keymap-marquee" />
    <div v-if="moving?.far" class="carried" :style="{ left: moving.x + 'px', top: moving.y + 'px' }">
      {{ keyLegend(moving.from)?.main || '·' }}
    </div>
    <Transition name="fade">
      <div v-if="starterOpen" class="overlay" @click.self="starterOpen = false">
        <StarterKeymaps :session="session" @close="starterOpen = false" />
      </div>
    </Transition>
    <Transition name="fade">
      <div v-if="lettersOpen" class="overlay" @click.self="lettersOpen = false">
        <div class="card col letters-dialog" data-test="letters-dialog">
          <div>
            <h2>Letters on layer {{ layer }}</h2>
            <p class="muted small">
              Only the letter keys change; what a key does when held stays.
              <template v-if="!canKeepLetterRows(session)">This keyboard's firmware does not remember the rows yet: update it under Hardware.</template>
            </p>
          </div>
          <LetterRows v-model:rows="letterRowsDraft" v-model:alphas="alphasDraft" :layout="session.layout" :knobs="knobPositions(session)" />
          <div class="row">
            <span class="grow" />
            <button class="btn ghost" @click="lettersOpen = false">Cancel</button>
            <button class="btn primary" :disabled="!letterRowsDraft.some((row) => row.length)" data-test="letters-apply" @click="applyLetters">
              Put {{ ALPHAS.find((a) => a.id === alphasDraft)?.name }} on layer {{ layer }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.keymap {
  display: grid;
  /* As wide as the page, however much the sheet holds. */
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(150px, 1fr) minmax(230px, min(48%, 400px));
  gap: 14px;
  height: 100%;
  min-height: 0;
  padding: 14px 24px 16px;
}

.keymap.all {
  grid-template-rows: minmax(0, 1fr);
}

.keymap.minimized:not(.all) {
  grid-template-rows: minmax(150px, 1fr) auto;
}

.stage {
  position: relative;
  min-height: 0;
  gap: 10px;
}

.layers {
  flex-wrap: wrap;
  position: relative;
}

.more {
  width: 11px;
  height: 11px;
  margin-right: -4px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
  opacity: 0.6;
  transition: transform 0.2s var(--ease);
}

.more.open {
  transform: rotate(180deg);
}

.layer-pop {
  position: absolute;
  z-index: 30;
  gap: 14px;
  width: max-content;
  max-width: min(340px, 100%);
  padding: 14px 16px;
  border-color: color-mix(in srgb, var(--tint) 55%, var(--line));
  box-shadow: var(--shadow);
}

/* A small tip pointing at the layer it belongs to. */
.layer-pop::before {
  content: '';
  position: absolute;
  top: -6px;
  left: 22px;
  width: 10px;
  height: 10px;
  transform: rotate(45deg);
  background: var(--panel);
  border-left: 1px solid color-mix(in srgb, var(--tint) 55%, var(--line));
  border-top: 1px solid color-mix(in srgb, var(--tint) 55%, var(--line));
}

.pop-head {
  gap: 8px;
}

.part {
  gap: 7px;
}

.swatches {
  gap: 7px;
  flex-wrap: wrap;
}

.layer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 14px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--panel);
  cursor: pointer;
  transition:
    border-color 0.15s,
    background 0.15s,
    transform 0.15s var(--ease);
}

.layer:hover {
  transform: translateY(-1px);
}

.layer.on {
  border-color: var(--tint);
  background: color-mix(in srgb, var(--tint) 16%, var(--panel));
}

.swatch {
  width: 12px;
  height: 12px;
  border-radius: 4px;
  background: var(--tint);
}

.color {
  width: 22px;
  height: 22px;
  border-radius: 7px;
  border: 2px solid transparent;
  cursor: pointer;
  transition: transform 0.1s var(--ease);
}

.color:hover {
  transform: scale(1.12);
}

.color.on {
  border-color: var(--text);
}

.marquee {
  position: fixed;
  z-index: 40;
  border: 1px solid var(--accent);
  border-radius: 4px;
  background: var(--accent-soft);
  pointer-events: none;
}

.carried {
  position: fixed;
  z-index: 50;
  transform: translate(10px, 10px);
  padding: 5px 11px;
  border-radius: 9px;
  background: var(--accent);
  color: var(--accent-ink);
  font-weight: 600;
  pointer-events: none;
  box-shadow: var(--shadow);
}

.tool,
.view {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  font-size: 0.87rem;
  white-space: nowrap;
  cursor: pointer;
  transition:
    border-color 0.15s,
    background 0.15s,
    color 0.15s;
}

/* Only their own icons: the page around this tab is a .view as well. */
.tool > svg,
.views svg {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.tool {
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
}

.tool:hover {
  border-color: var(--muted);
}

.tool.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}

/* A small switch: off to the left, on to the right. */
.track {
  width: 26px;
  height: 15px;
  padding: 2px;
  border-radius: 999px;
  background: var(--line);
  transition: background 0.15s;
}

.track::after {
  content: '';
  display: block;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: var(--text);
  transition: transform 0.15s var(--ease);
}

.on .track {
  background: var(--accent);
}

.on .track::after {
  transform: translateX(11px);
  background: var(--accent-ink);
}

/* One control with three positions, like the undo and save group above it. */
.views {
  display: flex;
  margin-left: 8px;
  padding: 3px;
  gap: 2px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel);
}

.view {
  height: 28px;
  padding: 0 11px;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--muted);
}

.view:hover {
  color: var(--text);
}

.view.on {
  background: var(--accent);
  color: var(--accent-ink);
  font-weight: 600;
}

.layer.live {
  border-color: var(--signal);
}

.live-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--signal);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--signal) 25%, transparent);
}

.small {
  font-size: 0.82rem;
}

.board {
  user-select: none;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 4px 10px;
}

/* Arranging: the grid under the keys is all that tells it apart. It thins out around the keyboard, behind what is above and below it. */
.stage.gridded {
  overflow: clip;
  overflow-clip-margin: 6px;
}

.stage.gridded .layers {
  position: relative;
  z-index: 1;
}

.board.gridded :deep(.key),
.board.gridded :deep(.half) {
  cursor: grab;
}

/* Knobs with no place in the picture keep their room, so the keyboard stays put. */
.knobs.away {
  visibility: hidden;
}

/* The drawing shrinks to the room there is, in both directions. */
.board > svg {
  /* The same picture in the keymap and under the typing test: it moves from one to the other. */
  view-transition-name: keyboard;
  flex: 1 1 0;
  min-height: 0;
}

.knob {
  gap: 6px;
}

.turn {
  padding: 7px 12px;
  border-radius: 10px;
  border: 2px solid transparent;
  background: var(--cap-top);
  cursor: pointer;
}

.turn.on {
  border-color: var(--accent);
}

.dial {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: conic-gradient(from 20deg, var(--cap), var(--cap-top), var(--cap));
  border: 2px solid var(--line);
}

.hints {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  pointer-events: none;
}

.hints > * {
  pointer-events: auto;
  padding: 3px 12px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--bg, var(--panel)) 82%, transparent);
}

.hints,
.nudge {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 10px;
}

.overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  display: grid;
  place-items: center;
  z-index: 40;
}

.letters-dialog {
  width: min(880px, 94vw);
  max-height: 92vh;
  overflow: auto;
  gap: 14px;
  box-shadow: var(--shadow);
}
</style>
