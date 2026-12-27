<script setup lang="ts">
// Every layer at once, as a picture that can be saved for printing or sharing.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { attempt, partnerOf, toast } from '../lib/app'
import { topLayer } from '../lib/layers'
import { bestColumns, keymapPoster, posterPng, saveBlob, type LiveKeys, type PosterSource } from '../lib/poster'
import { knobPositions, type Session } from '../lib/session'

const props = defineProps<{ session: Session }>()

const MODE_KEY = 'jmk.overview.mode'
const PAPER_KEY = 'jmk.overview.paper'
const COLUMNS_KEY = 'jmk.overview.columns'
/** Larger than this the picture is not drawn, so a small pad does not turn into giant keys. */
const MAX_ZOOM = 2
/** Smaller than this the picture keeps the view's width and scrolls instead of shrinking further. */
const MIN_FIT = 0.6
const mode = ref<'grid' | 'stacked'>(localStorage.getItem(MODE_KEY) === 'stacked' ? 'stacked' : 'grid')
const dark = ref(localStorage.getItem(PAPER_KEY) === 'dark')
/** Layers per row side by side: 0 picks the count that fills the view best. */
const columnsChoice = ref(Number(localStorage.getItem(COLUMNS_KEY)) || 0)
watch(mode, (now) => localStorage.setItem(MODE_KEY, now))
watch(dark, (now) => localStorage.setItem(PAPER_KEY, now ? 'dark' : 'light'))
watch(columnsChoice, (now) => localStorage.setItem(COLUMNS_KEY, String(now)))

// The room the picture has, inside the paper's padding.
const paper = ref<HTMLElement>()
const room = ref({ width: 0, height: 0 })
let observer: ResizeObserver | undefined
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    room.value = { width: entry.contentRect.width, height: entry.contentRect.height }
  })
  if (paper.value) observer.observe(paper.value)
})
onBeforeUnmount(() => observer?.disconnect())

const source = computed((): PosterSource => ({
  name: props.session.settings.meta.name,
  layout: props.session.settings.layout,
  layers: props.session.settings.layers,
  layerColors: props.session.settings.layerColors,
  layersWith: props.session.settings.layersWith,
  knobs: knobPositions(props.session),
  combos: props.session.settings.combos,
}))
const layerCount = computed(() => props.session.settings.layers.length)
const columns = computed(() => {
  if (mode.value !== 'grid') return undefined
  if (columnsChoice.value) return Math.min(columnsChoice.value, layerCount.value)
  const { width, height } = room.value
  return width && height ? bestColumns(source.value, { mode: mode.value, dark: dark.value }, width, height).columns : undefined
})
/** The picture to save: without what the keyboard is doing right now. */
const poster = computed(() => keymapPoster(source.value, { mode: mode.value, dark: dark.value, columns: columns.value }))

// --- What the keyboard is doing, shown on the picture on screen ----------------------------
/** How long a key stays lit after it is let go, so a quick tap can be seen. */
const AFTERGLOW_MS = 450
/** Keys held now on this half and, with both open, the other, each with the layer that typed it. */
const heldNow = computed(() => {
  const halves = [props.session, partnerOf(props.session)].filter((half) => half && !half.closed) as Session[]
  const top = topLayer(props.session) ?? 0
  return halves.flatMap((half) => [...half.pressed].map((pos) => ({ pos, layer: half.usedLayer.get(pos) ?? top })))
})
const glow = ref<{ pos: number; layer: number; id: number }[]>([])
let glowId = 0
watch(heldNow, (now, before) => {
  for (const key of before ?? []) {
    if (now.some((held) => held.pos === key.pos)) continue
    const id = ++glowId
    glow.value = [...glow.value.filter((lit) => lit.pos !== key.pos), { ...key, id }]
    setTimeout(() => (glow.value = glow.value.filter((lit) => lit.id !== id)), AFTERGLOW_MS)
  }
})
const live = computed((): LiveKeys => ({
  active: props.session.layerAware ? props.session.activeLayers : 1,
  keys: [
    ...heldNow.value.map((key) => ({ ...key, fresh: true })),
    ...glow.value.filter((lit) => !heldNow.value.some((held) => held.pos === lit.pos)).map(({ pos, layer }) => ({ pos, layer, fresh: false })),
  ],
}))
const onScreen = computed(() => keymapPoster(source.value, { mode: mode.value, dark: dark.value, columns: columns.value, live: live.value }))
/** The picture's size on screen: as large as fits, or the view's width and scrolling when that would be too small. */
const shown = computed(() => {
  const { width, height } = room.value
  if (!width || !height) return { width: '100%', height: 'auto' }
  const scale = Math.min(width / onScreen.value.width, height / onScreen.value.height, MAX_ZOOM)
  if (scale < MIN_FIT) return { width: '100%', height: 'auto' }
  return { width: `${Math.floor(onScreen.value.width * scale)}px`, height: `${Math.floor(onScreen.value.height * scale)}px` }
})
const fileName = computed(() => (props.session.settings.meta.name || 'keyboard').replace(/[^a-z0-9]+/gi, '-').toLowerCase() + '-keymap')

async function savePng() {
  const blob = await attempt(() => posterPng(poster.value))
  if (!blob) return
  saveBlob(blob, fileName.value + '.png')
  toast('Picture saved')
}

function saveSvg() {
  saveBlob(new Blob([poster.value.svg], { type: 'image/svg+xml' }), fileName.value + '.svg')
  toast('Picture saved')
}
</script>

<template>
  <div class="overview col" data-test="overview">
    <div class="tools row">
      <div class="switch row">
        <button :class="{ on: mode === 'grid' }" data-test="overview-grid" @click="mode = 'grid'">Side by side</button>
        <button :class="{ on: mode === 'stacked' }" data-test="overview-stacked" @click="mode = 'stacked'">On one keyboard</button>
      </div>
      <label v-if="mode === 'grid' && layerCount > 1" class="columns row" title="Layers next to each other. Auto fills the view.">
        Columns
        <select v-model.number="columnsChoice" class="input" data-test="overview-columns">
          <option :value="0">Auto{{ !columnsChoice && columns ? ` (${columns})` : '' }}</option>
          <option v-for="count in layerCount" :key="count" :value="count">{{ count }}</option>
        </select>
      </label>
      <div class="switch row">
        <button :class="{ on: !dark }" @click="dark = false">Light</button>
        <button :class="{ on: dark }" data-test="overview-dark" @click="dark = true">Dark</button>
      </div>
      <span class="grow" />
      <button class="btn small primary" data-test="save-png" @click="savePng">Save as image</button>
      <button class="btn small" data-test="save-svg" title="A vector file: stays sharp at any size" @click="saveSvg">Save as SVG</button>
    </div>
    <!-- The picture is self-contained SVG made by poster.ts from the keymap; nothing in it comes from outside the app unescaped. -->
    <div ref="paper" class="paper scroll" :class="{ dark }" :style="{ '--shown-w': shown.width, '--shown-h': shown.height }" data-test="poster" v-html="onScreen.svg" />
    <p class="muted small">
      <template v-if="mode === 'stacked'">The base layer is in the middle of each key; the other layers sit around it in their colours.</template>
      <template v-else>Faint keys are see-through: they do what the base layer says, or a layer theirs is on together with.</template>
      Keys light up on the layer that types them while you press them, and a layer that is on gets a bright edge. The saved picture is what you see here, without those.
    </p>
  </div>
</template>

<style scoped>
.overview {
  min-height: 0;
  height: 100%;
  gap: 12px;
}

.tools {
  flex-wrap: wrap;
  gap: 10px;
}

.switch {
  gap: 0;
  border: 1px solid var(--line);
  border-radius: 9px;
  overflow: hidden;
}

.switch button {
  padding: 6px 12px;
  border: none;
  background: var(--panel-2);
  font-size: 0.86rem;
  cursor: pointer;
}

.switch button + button {
  border-left: 1px solid var(--line);
}

.switch button.on {
  background: var(--accent);
  color: var(--accent-ink);
  font-weight: 600;
}

.paper {
  flex: 1;
  min-height: 0;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: #ffffff;
  padding: 6px;
}

.paper.dark {
  background: #171717;
}

.paper :deep(svg) {
  display: block;
  width: var(--shown-w, 100%);
  height: var(--shown-h, auto);
  max-width: 100%;
  margin: 0 auto;
}

.columns {
  gap: 6px;
  font-size: 0.86rem;
}

.columns select {
  width: auto;
  padding: 4px 8px;
}

.small {
  font-size: 0.82rem;
}
</style>
