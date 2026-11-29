<script setup lang="ts">
// RGB lights: where the chain is wired, where each light sits, what it shows.
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import KeyboardView from '../components/KeyboardView.vue'
import { partPins, wiringParts } from '../lib/definition'
import { attempt, toast } from '../lib/app'
import { findBoard, pinLabel, wirablePins } from '../lib/boards'
import { legend } from '../lib/keycodes'
import { layerColor } from '../lib/layers'
import { bounds } from '../lib/layout'
import { drawnAt, fromWire, hexToHueSat, knownLights, lightMode, lightNames, lightUnder, placeAtKey, placedLights, ring, shown, underKeys, zoneHex, zonePreview, type LightMode } from '../lib/lighting'
import type { Action, Effect, Indicator, Indicators, Led, LightingConfig, LightZone, Pin, Shows } from '../lib/protocol'
import { LIMITS, PLAIN_LIGHT, UNDERGLOW } from '../lib/protocol'
import { INDICATOR_LEVELS_PROTOCOL, indicatorLimit } from '../lib/client'
import { linkPins, canIndicate, canLight, canPowerLights, followsPins, knobPositions, needsRestart, restart, role, save, setIndicators, setLighting, setLightPower, sharesLights, type Session } from '../lib/session'

// `session` is the half whose lights are shown. For a split with both halves
// open, `halves` offers the choice and `main` is the half this editor is for.
const props = defineProps<{ session: Session; main?: Session; halves?: { id: string; side: string }[] }>()
const emit = defineEmits<{ half: [id: string] }>()
/** What the lights show is the same on both halves: it is written to both, so neither overrules the other at the next save. */
const sharing = computed(() => (props.main && props.main !== props.session ? [props.session, props.main] : [props.session]))
const show = (zones: Partial<Pick<LightingConfig, 'keys' | 'underglow'>>) =>
  attempt(async () => {
    for (const each of sharing.value) await setLighting(each, { ...each.lighting, ...zones })
    return true
  })

/**
 * Where the lights go while they are placed one by one: kept here and sent to
 * the keyboard once placing ends. Each sent change would be saved, and a save
 * holds a keyboard up for a second or more, too long to type through them.
 */
const draft = ref<Led[]>()
const lighting = computed(() => (draft.value ? { ...props.session.lighting, leds: draft.value } : props.session.lighting))
const board = computed(() => findBoard(props.session.meta.controller, props.session.info.mcu, props.session.info.usable_pins))
/** One half of a split whose lights go with the other half's. */
const half = computed(() => role(props.session) !== 'single' && sharesLights(props.session))
const change = (patch: Partial<LightingConfig>) => {
  const next = { ...lighting.value, ...patch }
  draft.value = undefined
  return attempt(() => setLighting(props.session, next))
}

// --- The chain ---------------------------------------------------------------
/** Pins nothing else uses. */
const freePins = computed(() => {
  const { reserved_pins, encoders } = props.session.hardware
  const taken = new Set<Pin>([...reserved_pins, ...encoders.flatMap((e) => [e.a, e.b]), ...wiringParts(props.session.hardware).flatMap(partPins)])
  const link = linkPins(props.session.hardware)
  if (link) [link.tx, link.rx].forEach((pin) => taken.add(pin))
  if (indicators.value.pin !== null) taken.add(indicators.value.pin)
  if (props.session.lightPower !== null) taken.add(props.session.lightPower)
  return wirablePins(board.value, props.session.info.usable_pins).filter((pin) => !taken.has(pin))
})
/** Pins free for the switch of the chain's power: not the data pin. */
const powerPins = computed(() => freePins.value.filter((pin) => pin !== lighting.value.pin && pin !== pinDraft.value))
const choosePower = (event: Event) => {
  const value = (event.target as HTMLSelectElement).value
  return attempt(() => setLightPower(props.session, value === '' ? null : Number(value)))
}
/** A keyboard whose lights are known (a Glove80 half): its pins and the order of its lights. */
const known = computed(() => knownLights(props.session.info.mcu, props.session.hardware))
const pinDraft = ref<Pin | null>(lighting.value.pin ?? known.value?.data ?? null)
const countDraft = ref(lighting.value.leds.length || known.value?.keys.length || 12)
/** How the lights sit, chosen before they are switched on. */
const firstMode = ref<'underglow' | 'keys'>(known.value ? 'keys' : 'underglow')

/** The lights where the keyboard has them: power switch and every light under its key. */
async function placeKnown() {
  const lights = known.value
  if (!lights) return
  if (canPowerLights(props.session) && props.session.lightPower !== lights.power) await attempt(() => setLightPower(props.session, lights.power))
  chosenMode.value = 'keys'
  await change({ leds: placedLights(props.session.layout, lights.keys) })
}
/** The known lights are not placed as the keyboard has them yet. */
const knownMisplaced = computed(() => {
  const lights = known.value
  if (!lights || lighting.value.pin === null) return false
  const power = canPowerLights(props.session) && props.session.lightPower !== lights.power
  return power || lights.keys.length !== lighting.value.leds.length || lights.keys.some((key, index) => lighting.value.leds[index]?.key !== key)
})

/** First setup: every light on in one colour, so a working chain is seen at once. */
async function turnOn() {
  if (pinDraft.value === null) return
  const count = Math.max(1, Math.min(LIMITS.leds, Math.round(countDraft.value)))
  const zone: LightZone = { effect: 'Rainbow', hue: 0, sat: 255, val: 255, speed: 60 }
  // The other half of a split may have said what the lights show already.
  const { keys, underglow } = lighting.value
  const zones = keys.effect !== 'Off' || underglow.effect !== 'Off' ? {} : { keys: { ...zone }, underglow: { ...zone } }
  const lights = known.value
  const leds =
    lights && firstMode.value === 'keys' && count === lights.keys.length
      ? placedLights(props.session.layout, lights.keys)
      : firstMode.value === 'keys'
        ? underKeys(props.session.layout, count, knobPositions(props.session))
        : ring(props.session.layout, count)
  const done = await attempt(async () => {
    if (lights && canPowerLights(props.session) && props.session.lightPower !== lights.power) await setLightPower(props.session, lights.power)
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
  if (to === 'underglow') return ring(props.session.layout, count)
  if (to === 'keys' && known.value && count === known.value.keys.length) return placedLights(props.session.layout, known.value.keys)
  const kept = lighting.value.leds.slice(0, count)
  const fresh = underKeys(props.session.layout, count, knobPositions(props.session))
  if (to === 'keys') return fresh.map((led, index) => (kept[index] && kept[index].key !== UNDERGLOW ? kept[index] : led))
  return [...kept, ...ring(props.session.layout, count).slice(kept.length)]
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

// --- Where each light sits -----------------------------------------------------
/** The light being placed: it alone is lit on the keyboard. */
const finding = ref<number>()
const asUnderglow = ref(false)

/** Have the keyboard light whichever light is being placed now. */
let lit: number | null | undefined
let showing = false
async function showFinding() {
  if (showing) return
  showing = true
  // Clicks can come faster than the keyboard answers; catch up to the newest.
  while (lit !== (finding.value ?? null)) {
    const want = finding.value ?? null
    if (!(await attempt(() => props.session.client.identifyLed(want).then(() => true)))) break
    lit = want
  }
  showing = false
}

/** Placing one light that was clicked in the picture, not all of them in turn. */
const single = ref(false)
function find(index: number | undefined) {
  single.value = false
  if (index !== undefined) picking.value = undefined
  finding.value = index !== undefined && index < lighting.value.leds.length ? index : undefined
  return showFinding()
}

async function placeAt(pos: number) {
  const index = finding.value
  if (index === undefined) return
  const leds = lighting.value.leds.map((led, i) =>
    i === index ? { key: asUnderglow.value ? UNDERGLOW : pos, ...placeAtKey(props.session.layout, pos) } : led,
  )
  // Move on before talking to the keyboard, so a quick second click places the next light.
  finding.value = !single.value && index + 1 < leds.length ? index + 1 : undefined
  if (finding.value === undefined && !single.value) toast('All lights placed')
  single.value = false
  draft.value = leds
  await showFinding()
}
// Placing is over: what was placed goes to the keyboard in one.
watch(finding, (now) => {
  if (now === undefined && draft.value) change({})
})

/** A light clicked in the picture: it is lit on the keyboard, and the next key clicked is where it sits. Clicked again, it is let go. */
async function selectLight(index: number) {
  if (finding.value === index) return find(undefined)
  const showing = find(index)
  asUnderglow.value = lighting.value.leds[index]?.key === UNDERGLOW && keyLights.value === 0
  single.value = true
  return showing
}

/**
 * A light dragged in the picture. Onto a key it sits under that key, and a
 * light that was there takes its old place; anywhere else it is underglow.
 */
function moveLight(index: number, to: { pos?: number; x: number; y: number }) {
  const layout = props.session.layout
  const leds = [...lighting.value.leds]
  const moved = leds[index]
  if (!moved) return
  if (to.pos !== undefined && to.pos < layout.length) {
    const there = leds.findIndex((led, at) => at !== index && led.key === to.pos)
    if (there >= 0) leds[there] = moved
    leds[index] = { key: to.pos, ...placeAtKey(layout, to.pos) }
  } else {
    const box = bounds(layout)
    const size = Math.max(box.w, box.h, 1)
    const scale = (value: number) => Math.max(0, Math.min(255, Math.round((value / size) * 255)))
    leds[index] = { key: UNDERGLOW, x: scale(to.x - box.x), y: scale(to.y - box.y) }
  }
  if (finding.value !== undefined) find(undefined)
  return change({ leds })
}

/**
 * A key pressed on the keyboard itself counts as that key clicked in the
 * picture, while a light is being placed or picked. Either half of a split
 * may report it.
 */
const held = computed(() => new Set(sharing.value.flatMap((each) => [...each.pressed])))
watch(held, (now, before) => {
  if (finding.value === undefined && picking.value === undefined) return
  const pos = [...now].find((each) => !before.has(each))
  if (pos !== undefined) keyDown(pos)
})

onBeforeUnmount(() => {
  if (draft.value) change({})
  if (finding.value !== undefined) props.session.client.identifyLed(null).catch(() => {})
})

// --- The picture -----------------------------------------------------------------
const keyLights = computed(() => lighting.value.leds.filter((led) => led.key !== UNDERGLOW).length)
const underLights = computed(() => lighting.value.leds.length - keyLights.value)

const EDGE = 28
const drawn = computed(() => {
  const { leds, order, limit, keys, underglow } = lighting.value
  // A virtual keyboard's lights can be watched; a real one's are imagined.
  const live = props.session.lights.length === leds.length ? props.session.lights : undefined
  return leds.map((led, index) => {
    const under = led.key === UNDERGLOW
    const rgb = live ? fromWire(order, live[index]) : finding.value !== undefined ? (finding.value === index ? [90, 90, 90] : [0, 0, 0]) : zonePreview(under ? underglow : keys, limit)
    const at = drawnAt(props.session.layout, led)
    if (under) {
      // A light on the keyboard's edge is drawn just outside it, where its glow is seen.
      const box = bounds(props.session.layout)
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
  const action = props.session.layers[0]?.[pos]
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
const patchZone = (id: 'keys' | 'underglow', patch: Partial<LightZone>) => show({ [id]: { ...lighting.value[id], ...patch } })
const number = (event: Event) => Number((event.target as HTMLInputElement).value)

// --- Lights that show a state ---------------------------------------------------------
const indicators = computed(() => props.session.indicators)
const indicate = (patch: Partial<Indicators>) => attempt(() => setIndicators(props.session, { ...indicators.value, ...patch }))
/** For the plain light: the board's own first, then every pin nothing else uses. */
const plainPins = computed(() => {
  const own = board.value.internal.filter((part) => part.use.includes('LED')).map((part) => part.pin)
  const free = freePins.value.filter((pin) => pin !== lighting.value.pin)
  return [...new Set([...own, ...(indicators.value.pin === null ? [] : [indicators.value.pin]), ...free])].map((pin) => ({
    pin,
    name: own.includes(pin) ? `On the controller (${pinLabel(board.value, pin)})` : pinLabel(board.value, pin),
  }))
})
/** A key's label on the first layer, to name the light under it. */
function keyName(pos: number): string | undefined {
  const action = props.session.layers[0]?.[pos]
  if (action === undefined) return undefined
  const shown = legend(action)
  return shown.kind === 'empty' ? undefined : (shown.word ?? shown.main)
}
const lightName = computed(() => lightNames(lighting.value.leds, keyName))
const indicatorLights = computed(() => [
  ...lighting.value.leds.map((_, index) => ({ led: index, name: lightName.value[index] })),
  ...(indicators.value.pin === null ? [] : [{ led: PLAIN_LIGHT, name: 'The single-colour LED' }]),
])
const isCapsLock = (action: Action) => action !== 'Transparent' && 'Basic' in action && typeof action.Basic === 'object' && 'Key' in action.Basic && action.Basic.Key === 0x39
/** The light a new indicator starts on: under the Caps Lock key if there is one, else the single-colour LED, else the first light. */
function firstLight(): number {
  const caps = (props.session.layers[0] ?? []).findIndex((action) => action !== undefined && isCapsLock(action))
  const under = caps < 0 ? undefined : lightUnder(lighting.value.leds, caps)
  return under ?? (indicators.value.pin !== null ? PLAIN_LIGHT : 0)
}
/** The light whose indicators are being given a new place by clicking its key in the picture, by its place in `groups`. */
const picking = ref<number>()
function pickAt(pos: number) {
  const index = picking.value
  if (index === undefined) return
  const led = lightUnder(lighting.value.leds, pos)
  if (led === undefined) return toast('No light sits under that key. Click a key with a light under it.')
  picking.value = undefined
  return setLight(index, led)
}
/** Start or stop picking a light; placing the lights stops for it. */
function pick(index: number) {
  if (picking.value === index) return (picking.value = undefined)
  if (finding.value !== undefined) find(undefined)
  picking.value = index
}
const keyDown = (pos: number) => (picking.value !== undefined ? pickAt(pos) : placeAt(pos))
/** Firmware with a brightness per indicator and the top layer's colour. */
const levels = computed(() => props.session.info.protocol >= INDICATOR_LEVELS_PROTOCOL)
const STATES = computed<{ shows: Shows; name: string }[]>(() => [
  { shows: 'CapsLock', name: 'Caps Lock' },
  { shows: 'NumLock', name: 'Num Lock' },
  { shows: 'ScrollLock', name: 'Scroll Lock' },
  ...(levels.value && props.session.layers.length > 1 ? [{ shows: 'TopLayer' as const, name: 'Current layer' }] : []),
  // Layer 0 is always on.
  ...props.session.layers.slice(1).map((_, index) => ({ shows: { Layer: index + 1 }, name: `Layer ${index + 1}` })),
])
function setPlainPin(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  const pin = value === '' ? null : Number(value)
  picking.value = undefined
  return indicate({ pin, list: indicators.value.list.filter((rule) => pin !== null || rule.led !== PLAIN_LIGHT) })
}

/**
 * The indicators by light, in the order the lights first come, each light's
 * first: the one that wins when several are on. The keyboard lets the last one
 * of a light win, so each light's list is kept the other way round.
 */
interface LightGroup {
  led: number
  rules: Indicator[]
}
const groups = computed<LightGroup[]>(() => {
  const found: LightGroup[] = []
  for (const rule of indicators.value.list) {
    const group = found.find((each) => each.led === rule.led)
    if (group) group.rules.unshift(rule)
    else found.push({ led: rule.led, rules: [rule] })
  }
  return found
})
const setGroups = (to: LightGroup[]) => indicate({ list: to.flatMap((group) => [...group.rules].reverse().map((rule) => ({ ...rule, led: group.led }))) })
const changeGroup = (index: number, change: (group: LightGroup) => LightGroup | undefined) =>
  setGroups(groups.value.flatMap((group, at) => (at === index ? (change(group) ?? []) : [group])))
const full = computed(() => indicators.value.list.length >= indicatorLimit(props.session.info.protocol))
/** Move a light's indicators to another light; onto one that has its own they go first. */
function setLight(index: number, led: number) {
  const moved = groups.value[index]
  const rest = groups.value.filter((_, at) => at !== index)
  if (!rest.some((group) => group.led === led)) rest.splice(index, 0, { led, rules: [] })
  return setGroups(rest.map((group) => (group.led === led ? { led, rules: [...moved.rules, ...group.rules] } : group)))
}
/** A new light, under the Caps Lock key if it has none yet, showing Caps Lock in white. */
function addLight() {
  const used = new Set(groups.value.map((group) => group.led))
  const first = firstLight()
  const led = used.has(first) ? (indicatorLights.value.find((light) => !used.has(light.led))?.led ?? first) : first
  return setGroups([...groups.value, { led, rules: [{ led, shows: 'CapsLock', hue: 0, sat: 0, level: 255 }] }])
}
/** Another state for a light, after the ones it has: one it does not show yet. */
const addRule = (index: number) =>
  changeGroup(index, (group) => {
    const shows = STATES.value.find((state) => !group.rules.some((rule) => sameShows(rule.shows, state.shows)))?.shows ?? 'CapsLock'
    return { ...group, rules: [...group.rules, { led: group.led, shows, hue: 170, sat: 255, level: 255 }] }
  })
const sameShows = (a: Shows, b: Shows) => JSON.stringify(a) === JSON.stringify(b)
const setRule = (index: number, at: number, patch: Partial<Indicator>) =>
  changeGroup(index, (group) => ({ ...group, rules: group.rules.map((rule, each) => (each === at ? { ...rule, ...patch } : rule)) }))
function moveRule(index: number, at: number, by: -1 | 1) {
  return changeGroup(index, (group) => {
    const rules = [...group.rules]
    ;[rules[at], rules[at + by]] = [rules[at + by], rules[at]]
    return { ...group, rules }
  })
}
function removeRule(index: number, at: number) {
  if (groups.value[index]?.rules.length === 1) picking.value = undefined
  return changeGroup(index, (group) => (group.rules.length > 1 ? { ...group, rules: group.rules.filter((_, each) => each !== at) } : undefined))
}
function removeLight(index: number) {
  picking.value = undefined
  return changeGroup(index, () => undefined)
}
/** The colours of the layers above the base, for a light that shows them. */
const layerSwatch = computed(() => {
  const colors = props.session.layers.slice(1).map((_, index) => layerColor(props.session, index + 1) ?? '#888')
  return colors.length > 1 ? `linear-gradient(135deg, ${colors.join(', ')})` : (colors[0] ?? '#888')
})
/** A brightness as people say it. */
const percent = (level: number | undefined) => `${Math.round(((level ?? 255) * 100) / 255)} %`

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
          :layout="session.layout"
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
      <div v-if="halves?.length" class="modes row" data-test="light-halves" title="Each half has its own lights. The half without a USB cable is set up through the cable between them.">
        <button v-for="each in halves" :key="each.id" class="mode" :class="{ on: each.id === session.id }" :data-test="'light-half-' + each.side" @click="emit('half', each.id)">
          {{ each.side === 'left' ? 'Left half' : 'Right half' }}
        </button>
      </div>
      <div v-if="!canLight(session)" class="note warn" data-test="light-old">
        This keyboard's firmware is from before JMK could run lights. Update it under Hardware first.
      </div>

      <template v-else-if="lighting.pin === null">
        <div>
          <h2>Lights</h2>
          <p class="muted small">For a chain of addressable RGB lights (WS2812, SK6812) on one data wire.</p>
          <p v-if="half && !halves?.length" class="muted small" data-test="light-half">These are the lights of the half that is plugged in. Plug in the other half to set up its own.</p>
          <p v-if="known" class="note" data-test="light-known">This is a {{ known.name }}: its pins and where each light sits are filled in.</p>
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
            <select class="input" :value="session.lightPower ?? ''" data-test="light-power-pin" title="Some boards switch the lights' power with a pin, like the Glove80 (P0.31 left, P0.19 right). It is switched on only while the lights show something." @change="choosePower">
              <option value="">None</option>
              <option v-if="session.lightPower !== null" :value="session.lightPower">{{ pinLabel(board, session.lightPower) }}</option>
              <option v-for="pin in powerPins.filter((p) => p !== session.lightPower)" :key="pin" :value="pin">{{ pinLabel(board, pin) }}</option>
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
          This is a {{ known!.name }}: its lights sit under its keys in a known order, powered through {{ pinLabel(board, known!.power) }}.
          <button class="btn small primary" data-test="place-known" @click="placeKnown">Set them up that way</button>
        </p>

        <!-- What they show: the part that is used day to day -->
        <section v-for="zone in zones" :key="zone.id" class="zone col" :data-test="'zone-' + zone.id">
          <header class="row">
            <span class="swatch" :style="{ background: lighting[zone.id].effect === 'Off' ? 'transparent' : lighting[zone.id].effect === 'Rainbow' ? 'conic-gradient(#f55, #fd5, #5d7, #5cf, #a6f, #f55)' : zoneHex(lighting[zone.id]) }" />
            <h3 class="grow">{{ zone.name }}</h3>
            <span class="muted small">{{ zone.count }}</span>
          </header>
          <div class="effects row" :data-test="'effect-' + zone.id">
            <button
              v-for="effect in effects"
              :key="effect.id"
              class="effect"
              :class="{ on: lighting[zone.id].effect === effect.id }"
              :title="effect.hint"
              :data-test="'effect-' + zone.id + '-' + effect.id"
              @click="patchZone(zone.id, { effect: effect.id })"
            >
              {{ effect.name }}
            </button>
          </div>
          <div v-if="lighting[zone.id].effect !== 'Off'" class="dials">
            <template v-if="lighting[zone.id].effect !== 'Rainbow'">
              <span class="label">Colour</span>
              <input type="color" :value="zoneHex(lighting[zone.id])" :data-test="'colour-' + zone.id" @input="patchZone(zone.id, hexToHueSat(($event.target as HTMLInputElement).value))" />
            </template>
            <span class="label">Brightness</span>
            <input type="range" min="0" max="255" :value="lighting[zone.id].val" :data-test="'brightness-' + zone.id" @input="patchZone(zone.id, { val: number($event) })" />
            <template v-if="lighting[zone.id].effect === 'Breathing' || lighting[zone.id].effect === 'Rainbow' || lighting[zone.id].effect === 'Ripple'">
              <span class="label">Speed</span>
              <input type="range" min="0" max="255" :value="lighting[zone.id].speed" @input="patchZone(zone.id, { speed: number($event) })" />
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
                <select class="input" :value="session.lightPower ?? ''" data-test="light-power-pin" title="Some boards switch the lights' power with a pin, like the Glove80 (P0.31 left, P0.19 right). It is switched on only while the lights show something." @change="choosePower">
                  <option value="">None</option>
                  <option v-if="session.lightPower !== null" :value="session.lightPower">{{ pinLabel(board, session.lightPower) }}</option>
                  <option v-for="pin in powerPins.filter((p) => p !== session.lightPower)" :key="pin" :value="pin">{{ pinLabel(board, pin) }}</option>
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
</style>
