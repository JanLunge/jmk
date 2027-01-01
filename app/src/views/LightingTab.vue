<script setup lang="ts">
// RGB lights: where the chain is wired, where each light sits, what it shows.
import { computed, ref } from 'vue'
import HalfSwitch from '../components/HalfSwitch.vue'
import KeyboardView from '../components/KeyboardView.vue'
import { useIndicators } from '../composables/useIndicators'
import { useLightPlacing } from '../composables/useLightPlacing'
import { attempt, toast, type HalfChoice } from '../lib/app'
import { findBoard, pinLabel, wirablePins } from '../lib/boards'
import { legend } from '../lib/keycodes'
import { percent } from '../lib/indicators'
import { layerColor } from '../lib/layers'
import { bounds } from '../lib/layout'
import { drawnAt, FIRST_BRIGHTNESS, FIRST_SPEED, fromWire, hexToHueSat, keyChanged, knownLights, lightMode, lightTemplates, placedLights, ring, shown, underKeys, zoneHex, zonePreview, zonesOn, type LightMode } from '../lib/lighting'
import { modelOf } from '../lib/model'
import type { Effect, LayerLight, Led, LightingConfig, LightZone, Pin } from '../lib/protocol'
import { LIMITS, PLAIN_LIGHT, UNDERGLOW } from '../lib/protocol'
import { pinsInUse, canIndicate, canLight, canLightKeys, canLightLayers, canPowerLights, followsPins, knobPositions, needsRestart, restart, role, save, setLayerLight, setLighting, setLightPower, setLightsOff, sharesLights, type Session } from '../lib/session'

// `session` is the half whose lights are shown. For a split with both halves
// open, `halves` offers the choice and `main` is the half this editor is for.
const props = defineProps<{ session: Session; main?: Session; halves?: HalfChoice[] }>()
const emit = defineEmits<{ half: [id: string] }>()
/** What the lights show is the same on both halves: it is written to both, so neither overrules the other at the next save. */
const sharing = computed(() => (props.main && props.main !== props.session ? [props.session, props.main] : [props.session]))
const show = (zones: Partial<Pick<LightingConfig, 'keys' | 'underglow'>>) =>
  attempt(async () => {
    for (const each of sharing.value) await setLighting(each, { ...each.settings.lighting, ...zones })
    return true
  })

/** The light whose indicators are being given a new place by clicking its key in the picture, by its place in `groups`. */
const picking = ref<number>()
// Where each light sits. While they are placed one by one the lights are a
// draft, sent to the keyboard once placing ends: see `useLightPlacing`.
const { lighting, change, keyLights, finding, asUnderglow, find, placeAt, selectLight, moveLight } = useLightPlacing({
  session: () => props.session,
  sharing,
  picking,
  keyDown: (pos) => keyDown(pos),
})
const { indicators, indicate, indicatorLights, pickAt, levels, STATES, groups, full, setLight, addLight, addRule, setRule, moveRule, removeRule, removeLight, layerSwatch } = useIndicators({
  session: () => props.session,
  lighting,
  picking,
})
const board = computed(() => findBoard(props.session.settings.meta.controller, props.session.info.mcu, props.session.info.usable_pins))
/** One half of a split whose lights go with the other half's. */
const half = computed(() => role(props.session) !== 'single' && sharesLights(props.session))

// --- The chain ---------------------------------------------------------------
/** Pins nothing else uses, and the chain's own. */
const freePins = computed(() => {
  const taken = pinsInUse(props.session, [props.session.settings.lighting.pin])
  return wirablePins(board.value, props.session.info.usable_pins).filter((pin) => !taken.has(pin))
})
/** Pins free for the switch of the chain's power: not the data pin. */
const powerPins = computed(() => freePins.value.filter((pin) => pin !== lighting.value.pin && pin !== pinDraft.value))
const choosePower = (event: Event) => {
  const value = (event.target as HTMLSelectElement).value
  return attempt(() => setLightPower(props.session, value === '' ? null : Number(value)))
}
/** A keyboard whose lights are known (a Glove80 half): its pins and the order of its lights. */
const known = computed(() => knownLights(props.session.info.mcu, props.session.settings.hardware))
const pinDraft = ref<Pin | null>(lighting.value.pin ?? null)
const countDraft = ref(lighting.value.leds.length || 12)
/** How the lights sit, chosen before they are switched on. */
const firstMode = ref<'underglow' | 'keys'>('underglow')
/** The catalogue of keyboards whose lights are known; the one this board's wiring fits is suggested. */
const templates = computed(() => lightTemplates(props.session.info.mcu, props.session.settings.hardware, modelOf(props.session)))
/** The template the lights are set up from, once one is picked. Nothing is filled in before that. */
const templateId = ref<string>()
const template = computed(() => templates.value.find((each) => each.id === templateId.value)?.lights)
function useTemplate(id: string) {
  const lights = templates.value.find((each) => each.id === id)?.lights
  if (!lights) return
  templateId.value = id
  pinDraft.value = lights.data
  countDraft.value = lights.keys.length
  firstMode.value = 'keys'
}

/** The lights where the keyboard has them: power switch and every light under its key. */
async function placeKnown() {
  const lights = known.value
  if (!lights) return
  if (canPowerLights(props.session) && props.session.settings.lightPower !== lights.power) await attempt(() => setLightPower(props.session, lights.power))
  chosenMode.value = 'keys'
  await change({ leds: placedLights(props.session.settings.layout, lights.keys) })
}
/** The known lights are not placed as the keyboard has them yet. */
const knownMisplaced = computed(() => {
  const lights = known.value
  if (!lights || lighting.value.pin === null) return false
  const power = canPowerLights(props.session) && props.session.settings.lightPower !== lights.power
  return power || lights.keys.length !== lighting.value.leds.length || lights.keys.some((key, index) => lighting.value.leds[index]?.key !== key)
})

/** First setup: every light on, so a working chain is seen at once. */
async function turnOn() {
  if (pinDraft.value === null) return
  const count = Math.max(1, Math.min(LIMITS.leds, Math.round(countDraft.value)))
  // Not at full brightness and not fast: enough to see that the chain works, and pleasant to leave on.
  const zone: LightZone = { effect: 'Rainbow', hue: 0, sat: 255, val: FIRST_BRIGHTNESS, speed: FIRST_SPEED }
  // The other half of a split may have said what the lights show already.
  const { keys, underglow } = lighting.value
  const zones = keys.effect !== 'Off' || underglow.effect !== 'Off' ? {} : { keys: { ...zone }, underglow: { ...zone } }
  const lights = template.value
  const leds =
    lights && firstMode.value === 'keys' && count === lights.keys.length
      ? placedLights(props.session.settings.layout, lights.keys)
      : firstMode.value === 'keys'
        ? underKeys(props.session.settings.layout, count, knobPositions(props.session))
        : ring(props.session.settings.layout, count)
  const done = await attempt(async () => {
    if (lights && canPowerLights(props.session) && props.session.settings.lightPower !== lights.power) await setLightPower(props.session, lights.power)
    await setLighting(props.session, { ...lighting.value, pin: pinDraft.value, leds })
    return true
  })
  if (done && zones.keys) await show(zones)
  if (done) await saveAndRestart()
}

const restarting = ref(false)
async function saveAndRestart() {
  restarting.value = true
  await attempt(async () => {
    await save(props.session)
    if (needsRestart(props.session)) await restart(props.session)
    toast('Lights switched on')
  })
  restarting.value = false
}

function setCount(event: Event) {
  const count = Math.max(1, Math.min(LIMITS.leds, Math.round(Number((event.target as HTMLInputElement).value)) || 1))
  find(undefined)
  change({ leds: arranged(mode.value, count) })
}

// --- Underglow or per key ------------------------------------------------------
/** Chosen here; otherwise it follows from where the lights are. */
const chosenMode = ref<LightMode>()
const mode = computed(() => chosenMode.value ?? lightMode(lighting.value.leds))

/** `count` lights for a mode: a ring for underglow, one per key otherwise, keeping the ones already placed by hand. */
function arranged(to: LightMode, count: number): Led[] {
  if (to === 'underglow') return ring(props.session.settings.layout, count)
  if (to === 'keys' && known.value && count === known.value.keys.length) return placedLights(props.session.settings.layout, known.value.keys)
  const kept = lighting.value.leds.slice(0, count)
  const fresh = underKeys(props.session.settings.layout, count, knobPositions(props.session))
  if (to === 'keys') return fresh.map((led, index) => (kept[index] && kept[index].key !== UNDERGLOW ? kept[index] : led))
  return [...kept, ...ring(props.session.settings.layout, count).slice(kept.length)]
}

async function setMode(to: LightMode) {
  chosenMode.value = to
  asUnderglow.value = to === 'underglow'
  await find(undefined)
  await change({ leds: arranged(to, lighting.value.leds.length) })
  // Lights under keys only help once each is matched to its key, unless the keyboard is known.
  if (to !== 'underglow' && !(to === 'keys' && known.value)) await find(0)
}

function placeByHand() {
  asUnderglow.value = mode.value === 'underglow'
  return find(0)
}

const removeLights = () => {
  find(undefined)
  return change({ pin: null, leds: [] })
}

// --- A layer's own lights ------------------------------------------------------
/** The half this editor is for: what a layer shows is set there and goes to the other half by itself. */
const home = computed(() => props.main ?? props.session)
const layerCount = computed(() => home.value.settings.layers.length)
const pickedLayer = ref(0)
/** The layer whose lights are being set, 0 for what shows everywhere else. */
const layer = computed(() => (canLightLayers(home.value) && pickedLayer.value < layerCount.value ? pickedLayer.value : 0))
const layerLight = computed((): LayerLight => (layer.value && home.value.settings.layerLights[layer.value]) || 'Base')
const layerKind = computed(() => (typeof layerLight.value === 'object' ? 'Own' : layerLight.value))
/** What the lights show on that layer. */
const showing = computed(() => zonesOn(layerLight.value, lighting.value, layerColor(home.value, layer.value)))
type LayerKind = 'Base' | 'Tint' | 'Keys' | 'Own'
const LAYER_KINDS: { id: LayerKind; name: string; hint: string }[] = [
  { id: 'Base', name: 'Like the base', hint: 'The lights stay as they are on the base layer.' },
  { id: 'Tint', name: 'Its colour', hint: "The base's effects in this layer's colour. The colour is set under Keymap." },
  { id: 'Keys', name: 'Its keys', hint: "Only the keys that do something else here than on the base layer light up, in this layer's colour. The others go dark; the underglow stays." },
  { id: 'Own', name: 'Its own', hint: 'Effects, colours and brightness of its own.' },
]
/** The choices this keyboard's firmware has; lighting its keys takes lights under them. */
const layerKinds = computed(() => LAYER_KINDS.filter((kind) => kind.id !== 'Keys' || (canLightKeys(home.value) && (keyLights.value > 0 || layerKind.value === 'Keys'))))
const putLayerLight = (light: LayerLight) => attempt(() => setLayerLight(home.value, layer.value, light))
/** Its own lights start as what the layer shows now. */
const setLayerKind = (kind: LayerKind) => kind !== layerKind.value && putLayerLight(kind === 'Own' ? { Own: { ...showing.value } } : kind)

// --- The picture -----------------------------------------------------------------
const underLights = computed(() => lighting.value.leds.length - keyLights.value)

const EDGE = 28
const drawn = computed(() => {
  const { leds, order, limit } = lighting.value
  const { keys, underglow } = showing.value
  // A virtual keyboard's lights can be watched; a real one's are imagined.
  // A layer that is being set but not on is imagined too.
  const seen = layer.value === 0 || 31 - Math.clz32(props.session.activeLayers) === layer.value
  const live = seen && props.session.lights.length === leds.length ? props.session.lights : undefined
  const off = home.value.settings.lightsOff
  return leds.map((led, index) => {
    const under = led.key === UNDERGLOW
    const dark = off || (layerKind.value === 'Keys' && !under && !keyChanged(home.value.settings.layers, layer.value, led.key))
    const rgb = live ? fromWire(order, live[index]) : finding.value !== undefined ? (finding.value === index ? [90, 90, 90] : [0, 0, 0]) : dark ? [0, 0, 0] : zonePreview(under ? underglow : keys, limit)
    const at = drawnAt(props.session.settings.layout, led)
    if (under) {
      // A light on the keyboard's edge is drawn just outside it, where its glow is seen.
      const box = bounds(props.session.settings.layout)
      if (at.x <= box.x + 1) at.x -= EDGE
      else if (at.x >= box.x + box.w - 1) at.x += EDGE
      if (at.y <= box.y + 1) at.y -= EDGE
      else if (at.y >= box.y + box.h - 1) at.y += EDGE
    }
    // A key's light is drawn at its lower edge, clear of what is printed on the key;
    // several under one key side by side, so each can be grabbed.
    const shared = under ? [] : leds.flatMap((other, at) => (other.key === led.key ? [at] : []))
    const spread = shared.length > 1 ? (shared.indexOf(index) - (shared.length - 1) / 2) * 24 : 0
    return { x: at.x + spread, y: under ? at.y : at.y + 30, color: shown(rgb), under, marked: finding.value === index || (picking.value !== undefined && groups.value[picking.value]?.led === index) }
  })
})

const keyLegend = (pos: number) => {
  const action = props.session.settings.layers[0]?.[pos]
  return action === undefined ? undefined : legend(action)
}

// --- What they show ----------------------------------------------------------------
const EFFECTS: { id: Effect; name: string; hint: string }[] = [
  { id: 'Off', name: 'Off', hint: 'Dark.' },
  { id: 'Solid', name: 'Colour', hint: 'One steady colour.' },
  { id: 'Breathing', name: 'Breathe', hint: 'One colour, fading in and out.' },
  { id: 'Rainbow', name: 'Rainbow', hint: 'All colours, moving across the keyboard.' },
  { id: 'Reactive', name: 'On press', hint: 'Dark until you type; the pressed key flashes and fades.' },
  { id: 'Ripple', name: 'Ripple', hint: 'Dark until you type; a ring of light runs out from the pressed key over the whole keyboard, both halves alike.' },
]
/** The effects this keyboard's firmware has. */
const effects = computed(() => EFFECTS.filter((effect) => effect.id !== 'Ripple' || canPowerLights(props.session)))
const zones = computed(() =>
  [
    { id: 'keys' as const, name: 'Under the keys', count: keyLights.value },
    { id: 'underglow' as const, name: 'Underglow', count: underLights.value },
  ].filter((zone) => zone.count > 0),
)
const MODES: { id: LightMode; name: string; hint: string }[] = [
  { id: 'underglow', name: 'Underglow', hint: 'Under the case, shining out around the edge. The lights are spread around the keyboard for you.' },
  { id: 'keys', name: 'Per key', hint: 'One light under each key. JMK lights them one at a time and you press or click the key each sits under.' },
  { id: 'both', name: 'Both', hint: 'Some under keys, some under the case. You say which is which while placing them.' },
]
const patchZone = (id: 'keys' | 'underglow', patch: Partial<LightZone>) => {
  const zone = { ...showing.value[id], ...patch }
  return layer.value ? putLayerLight({ Own: { ...showing.value, [id]: zone } }) : show({ [id]: zone })
}
const number = (event: Event) => Number((event.target as HTMLInputElement).value)

// --- Lights that show a state ---------------------------------------------------------
/** For the plain light: the board's own first, then every pin nothing else uses. */
const plainPins = computed(() => {
  const own = board.value.internal.filter((part) => part.use.includes('LED')).map((part) => part.pin)
  const free = freePins.value.filter((pin) => pin !== lighting.value.pin)
  return [...new Set([...own, ...(indicators.value.pin === null ? [] : [indicators.value.pin]), ...free])].map((pin) => ({
    pin,
    name: own.includes(pin) ? `On the controller (${pinLabel(board.value, pin)})` : pinLabel(board.value, pin),
  }))
})
/** Start or stop picking a light; placing the lights stops for it. */
function pick(index: number) {
  if (picking.value === index) return (picking.value = undefined)
  if (finding.value !== undefined) find(undefined)
  picking.value = index
}
const keyDown = (pos: number) => (picking.value !== undefined ? pickAt(pos) : placeAt(pos))
function setPlainPin(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  const pin = value === '' ? null : Number(value)
  picking.value = undefined
  return indicate({ pin, list: indicators.value.list.filter((rule) => pin !== null || rule.led !== PLAIN_LIGHT) })
}

/** Rough current at full white, to explain the power limit: 60 mA per light. */
const peakMa = computed(() => Math.round((lighting.value.leds.length * 60 * lighting.value.limit) / 255))
/** Older firmware only looks at the pin when it starts. */
const pinChanged = computed(() => !followsPins(props.session) && lighting.value.pin !== props.session.bootLightPin)

/** The wiring is set once and then left alone: it stays folded away unless it is being worked on. */
const chainOpen = ref(false)
const showChain = computed(() => chainOpen.value || finding.value !== undefined)
const chainSummary = computed(() => {
  const count = lighting.value.leds.length
  const pin = lighting.value.pin === null ? '' : ` on ${pinLabel(board.value, lighting.value.pin)}`
  return `${count} ${count === 1 ? 'light' : 'lights'}${pin} · ${MODES.find((option) => option.id === mode.value)?.name.toLowerCase()}`
})
</script>

<template>
  <div class="lighting">
    <div class="stage col">
      <div class="board scroll">
        <KeyboardView
          :layout="session.settings.layout"
          :legend="keyLegend"
          :pressed="session.pressed"
          :knobs="knobPositions(session)"
          :lights="drawn"
          :interactive="finding !== undefined || picking !== undefined"
          :movable-lights="picking === undefined"
          data-test="light-board"
          @down="keyDown"
          @light="selectLight"
          @move-light="moveLight"
        />
      </div>
      <p v-if="finding !== undefined" class="muted small hint">One light is lit on the keyboard now. Press the key it sits under, or nearest to, on the keyboard or here.</p>
      <p v-else-if="picking !== undefined" class="muted small hint" data-test="indicator-picking">Press or click the key whose light should show this.</p>
      <p v-else-if="lighting.leds.length" class="muted small hint" data-test="light-drag-hint">
        Drag a light onto the key it sits under, or off the keys for underglow. Click a light to see which one it is on the keyboard.
      </p>
    </div>

    <aside class="side card col scroll">
      <HalfSwitch v-if="halves?.length" :halves="halves" :current="session.id" test="light-half" @pick="emit('half', $event)" />
      <div v-if="!canLight(session)" class="note warn" data-test="light-old">
        This keyboard's firmware is from before JMK could run lights. Update it under Hardware first.
      </div>

      <template v-else-if="lighting.pin === null">
        <div>
          <h2>Lights</h2>
          <p class="muted small">For a chain of addressable RGB lights (WS2812, SK6812) on one data wire.</p>
          <p v-if="half && !halves?.length" class="muted small" data-test="light-half">These are the lights of the half that is plugged in. Plug in the other half to set up its own.</p>
        </div>
        <div class="col templates" data-test="light-templates">
          <span class="muted small">Set up from a keyboard whose lights are known</span>
          <div class="row wrap">
            <button
              v-for="each in templates"
              :key="each.id"
              class="chip template"
              :class="{ on: templateId === each.id, fits: each.lights }"
              :disabled="!each.lights"
              :title="each.lights ? 'Fills in the pins and puts every light under its key' : each.said ? 'The setup took this for that keyboard, but its wiring is not the one known for it' : 'The wiring of this board is not that of this keyboard'"
              :data-test="'light-template-' + each.id"
              @click="useTemplate(each.id)"
            >
              {{ each.name }}<span v-if="each.lights" class="hint">{{ each.said ? 'your keyboard' : 'suggested' }}</span>
            </button>
          </div>
          <p v-if="template" class="note" data-test="light-known">Set up as a {{ template.name }}: its pins and where each light sits are filled in below.</p>
        </div>
        <div class="modes row" data-test="light-first-mode">
          <button class="mode" :class="{ on: firstMode === 'keys' }" title="One light under each key" data-test="first-mode-keys" @click="firstMode = 'keys'">Per key</button>
          <button class="mode" :class="{ on: firstMode === 'underglow' }" title="Under the case, shining out around the edge" data-test="first-mode-underglow" @click="firstMode = 'underglow'">Underglow</button>
        </div>
        <div class="fields">
          <label class="field">Data pin
            <select v-model="pinDraft" class="input" data-test="light-pin" title="The pin the chain's data wire is soldered to">
              <option :value="null" disabled>Choose</option>
              <option v-for="pin in freePins" :key="pin" :value="pin">{{ pinLabel(board, pin) }}</option>
            </select>
          </label>
          <label class="field">Lights
            <input v-model.number="countDraft" class="input" type="number" min="1" :max="LIMITS.leds" data-test="light-count" title="Unsure? Start too high: extra ones do no harm, and the count can be lowered later." />
          </label>
          <label v-if="canPowerLights(session)" class="field">Power switch
            <select class="input" :value="session.settings.lightPower ?? ''" data-test="light-power-pin" title="Some boards switch the lights' power with a pin, like the Glove80 (P0.31 left, P0.19 right). It is switched on only while the lights show something." @change="choosePower">
              <option value="">None</option>
              <option v-if="session.settings.lightPower !== null" :value="session.settings.lightPower">{{ pinLabel(board, session.settings.lightPower) }}</option>
              <option v-for="pin in powerPins.filter((p) => p !== session.settings.lightPower)" :key="pin" :value="pin">{{ pinLabel(board, pin) }}</option>
            </select>
          </label>
        </div>
        <button
          class="btn primary"
          :disabled="pinDraft === null || restarting"
          title="Brightness starts limited, so the lights cannot overload the USB port."
          data-test="light-on"
          @click="turnOn"
        >
          {{ restarting ? 'Restarting the keyboard…' : 'Switch the lights on' }}
        </button>
      </template>

      <template v-else>
        <p v-if="pinChanged" class="note warn" data-test="light-restart">
          The lights start working after a save and restart.
          <button class="btn small primary" :disabled="restarting" @click="saveAndRestart">Save and restart</button>
        </p>

        <p v-if="knownMisplaced" class="note" data-test="light-known">
          The wiring fits a {{ known!.name }}: its lights sit under its keys in a known order, powered through {{ pinLabel(board, known!.power) }}.
          <button class="btn small primary" data-test="place-known" @click="placeKnown">Set them up from that template</button>
        </p>

        <p v-if="home.settings.lightsOff" class="note" data-test="lights-off">
          The lights were switched off with a key.
          <button class="btn small primary" data-test="lights-back-on" @click="attempt(() => setLightsOff(home, false))">Switch them on</button>
        </p>

        <!-- What they show: the part that is used day to day -->
        <div v-if="canLightLayers(home) && layerCount > 1" class="col layer-lights" data-test="layer-lights">
          <div class="modes row">
            <button
              v-for="(_, index) in layerCount"
              :key="index"
              class="mode"
              :class="{ on: layer === index }"
              :title="index ? `What the lights show on layer ${index}` : 'What the lights show on the base layer, and on every layer without lights of its own'"
              :data-test="'light-layer-' + index"
              @click="pickedLayer = index"
            >
              <span v-if="index && (home.settings.layerLights[index] ?? 'Base') !== 'Base'" class="dot" :style="{ background: layerColor(home, index) }" />{{ index ? (layerCount > 4 ? index : `Layer ${index}`) : 'Base' }}
            </button>
          </div>
          <template v-if="layer">
            <div class="modes row">
              <button v-for="kind in layerKinds" :key="kind.id" class="mode" :class="{ on: layerKind === kind.id }" :title="kind.hint" :data-test="'layer-light-' + kind.id" @click="setLayerKind(kind.id)">
                {{ kind.name }}
              </button>
            </div>
            <p class="muted small" data-test="layer-light-hint">{{ LAYER_KINDS.find((kind) => kind.id === layerKind)?.hint }}</p>
          </template>
        </div>
        <section v-for="zone in layer && layerKind !== 'Own' ? [] : zones" :key="zone.id" class="zone col" :data-test="'zone-' + zone.id">
          <header class="row">
            <span class="swatch" :style="{ background: showing[zone.id].effect === 'Off' ? 'transparent' : showing[zone.id].effect === 'Rainbow' ? 'conic-gradient(#f55, #fd5, #5d7, #5cf, #a6f, #f55)' : zoneHex(showing[zone.id]) }" />
            <h3 class="grow">{{ zone.name }}</h3>
            <span class="muted small">{{ zone.count }}</span>
          </header>
          <div class="effects row" :data-test="'effect-' + zone.id">
            <button
              v-for="effect in effects"
              :key="effect.id"
              class="effect"
              :class="{ on: showing[zone.id].effect === effect.id }"
              :title="effect.hint"
              :data-test="'effect-' + zone.id + '-' + effect.id"
              @click="patchZone(zone.id, { effect: effect.id })"
            >
              {{ effect.name }}
            </button>
          </div>
          <div v-if="showing[zone.id].effect !== 'Off'" class="dials">
            <template v-if="showing[zone.id].effect !== 'Rainbow'">
              <span class="label">Colour</span>
              <input type="color" :value="zoneHex(showing[zone.id])" :data-test="'colour-' + zone.id" @input="patchZone(zone.id, hexToHueSat(($event.target as HTMLInputElement).value))" />
            </template>
            <span class="label">Brightness</span>
            <input type="range" min="0" max="255" :value="showing[zone.id].val" :data-test="'brightness-' + zone.id" @input="patchZone(zone.id, { val: number($event) })" />
            <template v-if="showing[zone.id].effect === 'Breathing' || showing[zone.id].effect === 'Rainbow' || showing[zone.id].effect === 'Ripple'">
              <span class="label">Speed</span>
              <input type="range" min="0" max="255" :value="showing[zone.id].speed" @input="patchZone(zone.id, { speed: number($event) })" />
            </template>
          </div>
        </section>

        <p v-if="half" class="muted small" data-test="light-shared">Both halves show the same once this is saved.</p>

        <!-- The wiring: set once, then folded away -->
        <section class="chain col" :class="{ open: showChain }">
          <button class="chain-head row" data-test="chain-toggle" @click="chainOpen = !showChain">
            <span class="col grow">
              <strong>Setup</strong>
              <span class="muted small" data-test="chain-summary">{{ chainSummary }}</span>
            </span>
            <span class="muted">{{ showChain ? '▾' : '▸' }}</span>
          </button>
          <div v-if="showChain" class="col chain-body">
            <div class="modes row" data-test="light-mode">
              <button v-for="option in MODES" :key="option.id" class="mode" :class="{ on: mode === option.id }" :title="option.hint" :data-test="'mode-' + option.id" @click="setMode(option.id)">
                {{ option.name }}
              </button>
            </div>
            <button v-if="finding === undefined" class="btn small" :title="mode === 'underglow' ? 'For lights wired in another order than around the edge' : 'JMK lights them one at a time and you press or click where each sits'" data-test="place-lights" @click="placeByHand">
              Place the lights one by one
            </button>
            <div v-else class="note col" data-test="placing">
              <strong>Light {{ finding + 1 }} of {{ lighting.leds.length }} is lit</strong>
              <template v-if="mode === 'both'">
                <label class="row check"><input v-model="asUnderglow" type="radio" :value="false" data-test="place-key" /> Shines up through a key</label>
                <label class="row check"><input v-model="asUnderglow" type="radio" :value="true" data-test="place-under" /> Shines out of the bottom</label>
              </template>
              <span class="muted small">Press the key it sits under, or click it here. None lit? The chain is shorter: lower the count.</span>
              <div class="row wrap">
                <button class="btn small" :disabled="finding === 0" @click="find(finding - 1)">Back</button>
                <button class="btn small" data-test="place-skip" @click="find(finding + 1)">Skip</button>
                <button class="btn small ghost" data-test="place-done" @click="find(undefined)">Done</button>
              </div>
            </div>
            <div class="fields">
              <label class="field">Lights
                <input class="input" type="number" min="1" :max="LIMITS.leds" :value="lighting.leds.length" data-test="light-count" @change="setCount" />
              </label>
              <label class="field">Data pin
                <select class="input" :value="lighting.pin" data-test="light-pin" @change="change({ pin: number($event) })">
                  <option :value="lighting.pin">{{ pinLabel(board, lighting.pin) }}</option>
                  <option v-for="pin in freePins.filter((p) => p !== lighting.pin)" :key="pin" :value="pin">{{ pinLabel(board, pin) }}</option>
                </select>
              </label>
              <label v-if="canPowerLights(session)" class="field">Power switch
                <select class="input" :value="session.settings.lightPower ?? ''" data-test="light-power-pin" title="Some boards switch the lights' power with a pin, like the Glove80 (P0.31 left, P0.19 right). It is switched on only while the lights show something." @change="choosePower">
                  <option value="">None</option>
                  <option v-if="session.settings.lightPower !== null" :value="session.settings.lightPower">{{ pinLabel(board, session.settings.lightPower) }}</option>
                  <option v-for="pin in powerPins.filter((p) => p !== session.settings.lightPower)" :key="pin" :value="pin">{{ pinLabel(board, pin) }}</option>
                </select>
              </label>
            </div>
            <div class="dials" title="A USB port gives about 500 mA for the whole keyboard. Stay well under that.">
              <span class="label">Power limit</span>
              <input type="range" min="10" max="255" :value="lighting.limit" data-test="light-limit" @input="change({ limit: number($event) })" />
            </div>
            <span class="small" :class="peakMa > 450 ? 'over' : 'muted'" data-test="light-power">
              {{ Math.round((lighting.limit / 255) * 100) }}% · about {{ peakMa }} mA at full white<template v-if="peakMa > 450">: more than a USB port gives</template>
            </span>
            <label class="row check">
              <input type="checkbox" :checked="lighting.order === 'Rgb'" data-test="light-order" @change="change({ order: lighting.order === 'Rgb' ? 'Grb' : 'Rgb' })" />
              Red and green are swapped
            </label>
            <button class="btn small ghost remove" data-test="light-remove" @click="removeLights">Remove the lights</button>
          </div>
        </section>
      </template>

      <section v-if="canIndicate(session)" class="zone col" data-test="indicators">
        <header class="row"><h3 class="grow">Indicators</h3></header>
        <p class="muted small">
          A light can show that Caps Lock, Num Lock or a layer is on: while it is, the light has its own colour instead of the effect. One light can show
          several, say the layer you are on in its colour, and Caps Lock in white over that.
        </p>
        <div v-for="(group, index) in groups" :key="index" class="rule col" data-test="indicator-light">
          <div class="row line">
            <select class="input grow" :value="group.led" title="The light" data-test="indicator-led" @change="setLight(index, number($event))">
              <option v-for="light in indicatorLights" :key="light.led" :value="light.led">{{ light.name }}</option>
            </select>
            <button
              v-if="lighting.leds.some((led) => led.key !== UNDERGLOW)"
              class="btn small ghost"
              :class="{ on: picking === index }"
              :title="picking === index ? 'Stop picking' : 'Pick this light by clicking its key in the keyboard picture'"
              data-test="indicator-pick"
              @click="pick(index)"
            >
              {{ picking === index ? 'Cancel' : 'Pick' }}
            </button>
            <button class="btn small ghost" title="This light shows nothing any more" data-test="indicator-light-remove" @click="removeLight(index)">×</button>
          </div>
          <p class="muted small">{{ group.rules.length > 1 ? 'It shows the first of these that is on:' : 'It shows:' }}</p>
          <div v-for="(rule, at) in group.rules" :key="at" class="state col" data-test="indicator">
            <div class="row line">
              <span v-if="group.rules.length > 1" class="muted small place">{{ at + 1 }}.</span>
              <select class="input grow" :value="JSON.stringify(rule.shows)" title="While this is on" data-test="indicator-shows" @change="setRule(index, at, { shows: JSON.parse(($event.target as HTMLSelectElement).value) })">
                <option v-for="state in STATES" :key="state.name" :value="JSON.stringify(state.shows)">{{ state.name }}</option>
              </select>
              <template v-if="group.rules.length > 1">
                <button class="btn small ghost" :disabled="at === 0" title="Move up: wins over the ones below" data-test="indicator-up" @click="moveRule(index, at, -1)">↑</button>
                <button class="btn small ghost" :disabled="at === group.rules.length - 1" title="Move down" data-test="indicator-down" @click="moveRule(index, at, 1)">↓</button>
              </template>
              <button class="btn small ghost" title="Remove this" data-test="indicator-remove" @click="removeRule(index, at)">×</button>
            </div>
            <div v-if="group.led !== PLAIN_LIGHT" class="row line">
              <span v-if="rule.shows === 'TopLayer'" class="layer-swatch" :style="{ background: layerSwatch }" title="The colour of the layer that is on, as set under Keymap" />
              <input v-else type="color" :value="zoneHex(rule)" title="Its colour while this is on" data-test="indicator-color" @input="setRule(index, at, hexToHueSat(($event.target as HTMLInputElement).value))" />
              <span class="muted small">{{ rule.shows === 'TopLayer' ? "in that layer's colour" : 'in this colour' }}</span>
              <template v-if="levels">
                <input class="level grow" type="range" min="0" max="255" :value="rule.level ?? 255" :title="`Brightness: ${percent(rule.level)}`" data-test="indicator-level" @change="setRule(index, at, { level: number($event) })" />
                <span class="muted small pct">{{ percent(rule.level) }}</span>
              </template>
            </div>
          </div>
          <p class="muted small">Otherwise it shows the effect.</p>
          <button class="btn small ghost add-state" :disabled="full" data-test="indicator-add-state" @click="addRule(index)">+ Another state for this light</button>
        </div>
        <button class="btn small" :disabled="!indicatorLights.length || full" :title="indicatorLights.length ? '' : 'Switch on the colour lights above, or choose a single-colour LED below, first'" data-test="indicator-add" @click="addLight">
          Add a light that shows a state
        </button>
        <label class="field">Single-colour LED
          <select class="input" :value="indicators.pin ?? ''" data-test="indicator-pin" @change="setPlainPin">
            <option value="">None</option>
            <option v-for="option in plainPins" :key="option.pin" :value="option.pin">{{ option.name }}</option>
          </select>
        </label>
        <p class="muted small">
          Some controllers carry a small LED of one colour on a pin of its own. Choose its pin and it can show an indicator too. Boards whose
          only LED is a colour one (the RP2040-Zero, for one) leave this at None: that LED is one of the colour lights above.
        </p>
        <label v-if="indicators.pin !== null" class="row check">
          <input type="checkbox" :checked="indicators.active_low" data-test="indicator-low" @change="indicate({ active_low: !indicators.active_low })" />
          It is lit when it should be dark: swap that
        </label>
      </section>
    </aside>
  </div>
</template>

<style scoped>
.lighting {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 360px;
  gap: 18px;
  height: 100%;
  min-height: 0;
  padding: 18px 24px;
}

.stage {
  min-height: 0;
  gap: 14px;
}

.board {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 10px;
}

.board > svg {
  flex: none;
}

.hint {
  text-align: center;
  min-height: 1.4em;
}

.side {
  min-height: 0;
  padding: 14px;
  gap: 12px;
  align-self: start;
  max-height: 100%;
}

.small {
  font-size: 0.82rem;
}

.zone,
.chain {
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 12px;
}

.zone header {
  gap: 9px;
  align-items: center;
}

.zone h3 {
  margin: 0;
  font-size: 0.95rem;
}

.rule {
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--line);
  border-radius: 10px;
}

.rule .line {
  gap: 6px;
  align-items: center;
}

.rule .on {
  color: var(--accent);
}

.rule p {
  margin: 0;
}

.rule .add-state {
  align-self: flex-start;
}

.rule .state {
  gap: 4px;
  padding-left: 8px;
  border-left: 2px solid var(--line);
}

.rule .level {
  min-width: 60px;
}

.rule .place {
  width: 14px;
}

.rule .pct {
  width: 40px;
  text-align: right;
  white-space: nowrap;
}

.layer-lights {
  gap: 8px;
}

.layer-lights p {
  margin: 0;
}

.dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-right: 5px;
  border-radius: 50%;
  box-shadow: 0 0 0 1.5px var(--panel);
}

.layer-swatch {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 6px;
}

.rule .input {
  min-width: 0;
}

.swatch {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 1px solid var(--line);
}

.effects,
.modes {
  gap: 0;
  padding: 2px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
}

.effect,
.mode {
  flex: 1;
  padding: 6px 4px;
  border: none;
  border-radius: 8px;
  background: none;
  color: var(--muted);
  font-size: 0.85rem;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}

.effect.on,
.mode.on {
  background: var(--accent);
  color: var(--accent-ink);
  font-weight: 600;
}

/* A label and its control per line. */
.dials {
  display: grid;
  grid-template-columns: 84px minmax(0, 1fr);
  gap: 8px 10px;
  align-items: center;
}

.dials .label {
  color: var(--muted);
  font-size: 0.85rem;
}

.chain {
  padding: 0;
  gap: 0;
}

.chain-head {
  gap: 10px;
  padding: 10px 12px;
  border: none;
  background: none;
  color: inherit;
  text-align: left;
  align-items: center;
  cursor: pointer;
}

.chain-body {
  gap: 10px;
  padding: 0 12px 12px;
}

.over {
  color: var(--danger);
}

.remove {
  align-self: flex-start;
  color: var(--muted);
}

.fields {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.check {
  cursor: pointer;
  gap: 8px;
  font-size: 0.92rem;
}

.check input,
input[type='range'] {
  accent-color: var(--accent);
}

input[type='color'] {
  width: 44px;
  height: 30px;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: none;
  cursor: pointer;
}

@media (max-width: 980px) {
  .lighting {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
  }
}

.templates {
  gap: 8px;
}

.chip.template {
  padding: 6px 14px;
  font-size: 0.88rem;
  gap: 8px;
  cursor: pointer;
  transition:
    border-color 0.15s,
    color 0.15s;
}

.chip.template:disabled {
  opacity: 0.45;
  cursor: default;
}

.chip.template.fits {
  color: var(--text);
}

.chip.template.fits:hover,
.chip.template.on {
  border-color: var(--accent);
}

.chip.template.on {
  background: var(--accent-soft);
  color: var(--accent);
}

.chip.template .hint {
  font-size: 0.74rem;
  color: var(--accent);
}
</style>
