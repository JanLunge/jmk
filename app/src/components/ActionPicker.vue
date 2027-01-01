<script setup lang="ts">
// Chooses what a key does. One bar says what the selected key is now; tabs
// hold an ordinary keyboard to pick from and, each on its own page, everything
// a keyboard does not have. Click to put something on the selected keys, or
// drag it onto any key.
import { computed, ref, watch } from 'vue'
import { startDrag, type Dragged } from '../lib/drag'
import { ANSI_BLOCKS, boardBlocks, describeAction, describeBasic, HOLD_NAMES, TAP_COUNTS, describeWireless, EXTRA_KEYS, KEY_GROUPS, keyIcon, keyLabel, keyName, LAYER_STEPS, LIGHT_KEYS, MEDIA_KEYS, MOD_BITS, modKeyChar, modsLabel, MOUSE_ACTIONS, TRACKBALL_ACTIONS, WIRELESS_KEYS } from '../lib/keycodes'
import { ALTGR_BIT, language, languageId, LANGUAGES, symbols } from '../lib/language'
import { layerHex } from '../lib/layers'
import type { Action, Basic, TapDance } from '../lib/protocol'
import { DANCE_TERM, NO_DANCE, danceTerm } from '../lib/protocol'
import { BLUETOOTH_PROFILES } from '../lib/client'
import { canLightKeys, canMouse, canOneShot, canStepLayers, canTapDance, canTrackball, freeTapDance, hasWirelessKeys, macroLabel, setTapDance, type Session } from '../lib/session'
import { attempt } from '../lib/app'
import MacroEditor from './MacroEditor.vue'

const props = defineProps<{
  /** The selected key, if any. */
  action?: Action
  layerCount: number
  currentLayer: number
  /** The keyboard, for its macros: they are named, recorded and edited right here. */
  session: Session
  layerColors?: number[]
  /** How many keys are selected; what is picked goes on all of them. */
  count?: number
  /** Whether the selected keys do different things. */
  mixed?: boolean
  /** Folded down to its top bar, so the keyboard has the room. */
  minimized?: boolean
}>()

/**
 * `change` says what the key shown here becomes. With several keys selected
 * a change that only touches part of a key (what it does when held, how a
 * hold-tap feels) comes with `each`: what any one of them becomes, given
 * what it does now. The rest of each key is then left as it is.
 */
const emit = defineEmits<{ change: [action: Action, each?: (before: Action) => Action]; minimize: [on: boolean] }>()
const holdTapOf = (action: Action) => (typeof action === 'object' && 'HoldTap' in action ? action.HoldTap : undefined)
const danceOf = (action: Action) => (typeof action === 'object' && 'TapDance' in action ? action.TapDance : undefined)
const basicOf = (action: Action): Basic =>
  typeof action === 'object' && 'Basic' in action ? action.Basic : (holdTapOf(action)?.tap ?? (danceOf(action) === undefined ? 'None' : (props.session.settings.tapDances[danceOf(action)!]?.taps[0] ?? 'None')))

const search = ref('')
// Looking for a key means wanting to see what is found.
watch(search, (text) => text && props.minimized && emit('minimize', false))
/** Modifiers to send together with the next key picked. */
const withMods = ref(0)
/** The next key picked becomes one-shot: it stays down until the key after it. Not together with modifiers. */
const once = ref(false)
watch(withMods, (mods) => mods && (once.value = false))
watch(once, (on) => on && (withMods.value = 0))
/** Modifiers chosen on the One-shot page, to put on a key together. */
const onceMods = ref(0)
/** For a hold-tap: which of its two actions is being chosen. */
const slot = ref<'tap' | 'hold'>('tap')

const holdTap = computed(() => (typeof props.action === 'object' && 'HoldTap' in props.action ? props.action.HoldTap : undefined))
watch(holdTap, (now) => !now && (slot.value = 'tap'))

// --- Tap dance ---------------------------------------------------------------
/** The number of the tap dance on the selected key, if it has one. */
const danceIndex = computed(() => (props.action === undefined ? undefined : danceOf(props.action)))
const dance = computed<TapDance | undefined>(() => (danceIndex.value === undefined ? undefined : (props.session.settings.tapDances[danceIndex.value] ?? NO_DANCE)))
/** Which part of a tap dance is being chosen: what that many taps do, or a hold after that many taps. */
const danceSlot = ref<{ hold: boolean; taps: number }>({ hold: false, taps: 0 })
/** Where to start once the key just made a tap dance shows as one: at two taps, as one tap is what it did. */
let startAt: number | undefined
watch(danceIndex, () => {
  danceSlot.value = { hold: false, taps: startAt ?? 0 }
  startAt = undefined
})
/** Holds after two or three taps are rare; they show once set. */
const danceHolds = computed(() => [0, 1, 2, 3].filter((taps) => taps < 2 || dance.value?.holds[taps] !== 'None'))
const DANCE_TERMS = [120, 150, 175, 200, 250, 300, 400]

/** Sets the wait typed in, or puts the field back when it holds no number. */
function typeDanceTerm(event: Event) {
  const field = event.target as HTMLInputElement
  if (!dance.value) return
  const now = dance.value.tapping_term_ms
  const ms = danceTerm(field.value)
  field.value = String(ms ?? now)
  if (ms !== undefined && ms !== now) changeDance((before) => ({ ...before, tapping_term_ms: ms }))
}
const danceTaps = (taps: number) => (taps === 0 ? '1 tap' : `${taps + 1} taps`)

function changeDance(change: (dance: TapDance) => TapDance) {
  if (danceIndex.value === undefined || !dance.value) return
  const index = danceIndex.value
  attempt(() => setTapDance(props.session, index, change(JSON.parse(JSON.stringify(dance.value)))))
}

function toggleTapDance() {
  if (danceIndex.value !== undefined) {
    // Back to what one tap does; the dance is left for any other key that has it.
    const tap = dance.value?.taps[0] ?? 'None'
    emit('change', { Basic: tap }, (before) => (danceOf(before) === undefined ? before : { Basic: basicOf(before) }))
    return
  }
  const index = freeTapDance(props.session)
  if (index === undefined) return
  const before = props.action ?? 'Transparent'
  const two = holdTapOf(before)
  // What the key did stays its single tap, and its hold its hold.
  const start: TapDance = { ...NO_DANCE, taps: [basicOf(before), 'None', 'None', 'None'], holds: [two?.hold ?? 'None', 'None', 'None', 'None'] }
  attempt(async () => {
    await setTapDance(props.session, index, start)
    startAt = 1
    emit('change', { TapDance: index }, () => ({ TapDance: index }))
  })
}

/** Put `basic` where the user is pointing: the whole key, or one half of a hold-tap. */
function choose(basic: Basic) {
  if (props.action === undefined) return
  if (dance.value) {
    const { hold, taps } = danceSlot.value
    return changeDance((now) => {
      ;(hold ? now.holds : now.taps)[taps] = basic
      return now
    })
  }
  if (!holdTap.value) return emit('change', { Basic: basic })
  // Only the half pointed at changes, on every selected key that has two halves; the others get the key whole.
  const part = slot.value
  emit('change', { HoldTap: { ...holdTap.value, [part]: basic } }, (before) => {
    const two = holdTapOf(before)
    return two ? { HoldTap: { ...two, [part]: basic } } : { Basic: basic }
  })
}

function setFeel(profile: number) {
  if (!holdTap.value) return
  emit('change', { HoldTap: { ...holdTap.value, profile } }, (before) => (holdTapOf(before) ? { HoldTap: { ...holdTapOf(before)!, profile } } : before))
}

// A click on something that can also be dragged turns into a drag when the
// pointer moves a hair between press and release, and the browser then
// sends no click. A drag that ends where it began, dropped on nothing, was
// meant as that click.
const NUDGE = 10
let nudged: { target: HTMLElement; x: number; y: number } | undefined
function onDragStart(event: DragEvent) {
  nudged = event.target instanceof HTMLElement ? { target: event.target, x: event.clientX, y: event.clientY } : undefined
}
function onDragEnd(event: DragEvent) {
  const start = nudged
  nudged = undefined
  if (!start || event.dataTransfer?.dropEffect !== 'none') return
  if (Math.hypot(event.clientX - start.x, event.clientY - start.y) <= NUDGE) start.target.click()
}

const keyBasic = (usage: number): Basic =>
  once.value && canOneShot(props.session) ? { OneShotKey: usage } : withMods.value ? { ModKey: { mods: withMods.value, key: usage } } : { Key: usage }

function toggleHoldTap() {
  // Each selected key keeps what it does when tapped: only "when held" is switched on or off.
  if (holdTap.value) {
    emit('change', { Basic: holdTap.value.tap }, (before) => (holdTapOf(before) ? { Basic: basicOf(before) } : before))
    return
  }
  const wrap = (before: Action): Action => (holdTapOf(before) || before === 'Transparent' ? before : { HoldTap: { tap: basicOf(before), hold: { Mods: 0x02 }, profile: 0 } })
  emit('change', { HoldTap: { tap: basicOf(props.action ?? 'Transparent'), hold: { Mods: 0x02 }, profile: 0 } }, wrap)
  slot.value = 'hold'
}

const current = computed<Basic | undefined>(() => {
  if (dance.value) return (danceSlot.value.hold ? dance.value.holds : dance.value.taps)[danceSlot.value.taps]
  if (holdTap.value) return holdTap.value[slot.value]
  return typeof props.action === 'object' && 'Basic' in props.action ? props.action.Basic : undefined
})
const isKey = (usage: number) => {
  const basic = current.value
  if (!basic || basic === 'None') return false
  return ('Key' in basic && basic.Key === usage) || ('ModKey' in basic && basic.ModKey.key === usage) || ('OneShotKey' in basic && basic.OneShotKey === usage)
}
/** The macro on the selected key, if it plays one. */
const chosenMacro = computed(() => (typeof current.value === 'object' && 'Macro' in current.value ? current.value.Macro : undefined))
/** The macro shown in the editor beside the list: the one on the key, or the one clicked last. */
const openMacro = ref(chosenMacro.value ?? 0)
watch(chosenMacro, (now) => now !== undefined && (openMacro.value = now))
function pickMacro(index: number) {
  openMacro.value = index
  choose({ Macro: index })
}
const same = (basic: Basic) => JSON.stringify(current.value) === JSON.stringify(basic)
const otherLayers = computed(() => [...Array(props.layerCount).keys()].filter((layer) => layer !== props.currentLayer))
const layerStyle = (layer: number) => {
  const hex = layerHex(props.layerColors ?? [], layer)
  return hex ? { '--tint': hex } : undefined
}

const drag = (event: DragEvent, dragged: Dragged) => startDrag(event, dragged)
const PROFILE_NUMBERS = [...Array(BLUETOOTH_PROFILES).keys()]

// --- Search ------------------------------------------------------------------
interface Found {
  label: string
  name: string
  basic: Basic
}
const everything = computed<Found[]>(() => [
  ...KEY_GROUPS.flatMap((group) => group.keys).map((key) => ({ label: keyLabel(key.usage), name: keyName(key.usage), basic: { Key: key.usage } as Basic })),
  ...MEDIA_KEYS.map((key) => ({ label: key.label, name: key.name, basic: { Consumer: key.usage } as Basic })),
  ...(canMouse(props.session) ? MOUSE_ACTIONS : []),
  ...(canTrackball(props.session) ? TRACKBALL_ACTIONS : []),
  ...MOD_BITS.slice(0, 4).map((mod) => ({ label: `${mod.label} once`, name: `${mod.label} for the next key only`, basic: { OneShotMods: mod.bit } as Basic })),
  ...(canLightKeys(props.session) ? LIGHT_KEYS.map((each) => ({ label: each.label, name: each.name, basic: { Lighting: each.light } as Basic })) : []),
  ...(hasWirelessKeys(props.session)
    ? [
        ...PROFILE_NUMBERS.map((profile) => ({ label: `Profile ${profile + 1}`, name: `Bluetooth profile ${profile + 1}`, basic: { Wireless: { Profile: profile } } as Basic })),
        ...WIRELESS_KEYS.map((each) => ({ label: each.label, name: `Bluetooth: ${each.label}`, basic: { Wireless: each.wireless } as Basic })),
      ]
    : []),
])
const found = computed(() => {
  const query = search.value.trim().toLowerCase()
  if (!query) return undefined
  return everything.value.filter((item) => item.name.toLowerCase().includes(query) || item.label.toLowerCase() === query)
})
const foundBasic = (item: Found): Basic => (typeof item.basic === 'object' && 'Key' in item.basic ? keyBasic(item.basic.Key) : item.basic)

const PLATFORMS = [
  { id: 'pc', name: 'Windows and Linux' },
  { id: 'mac', name: 'macOS' },
] as const

// --- Pages --------------------------------------------------------------------
const TABS = [
  { id: 'keys', name: 'Keyboard' },
  { id: 'symbols', name: 'Symbols' },
  { id: 'layers', name: 'Layers' },
  { id: 'mods', name: 'One-shot' },
  { id: 'media', name: 'Media' },
  { id: 'mouse', name: 'Mouse' },
  { id: 'lights', name: 'Lights' },
  { id: 'bluetooth', name: 'Bluetooth' },
  { id: 'macros', name: 'Macros' },
  { id: 'more', name: 'More' },
] as const
type TabId = (typeof TABS)[number]['id']
/** Older firmware cannot store what some pages offer; Bluetooth only for a board with a radio. */
const supportedTabs = computed(() =>
  TABS.filter((t) => (t.id !== 'mouse' || canMouse(props.session)) && (t.id !== 'lights' || canLightKeys(props.session)) && (t.id !== 'bluetooth' || hasWirelessKeys(props.session))),
)
const tab = ref<TabId>('keys')

const ON_BOARD = new Set(ANSI_BLOCKS.flatMap((block) => block.rows.flat()).map(([usage]) => usage))
/** The page that holds what the selected key does now, marked with a dot. */
const home = computed<TabId | undefined>(() => {
  const basic = current.value
  if (props.action === 'Transparent' || basic === 'None') return 'more'
  if (!basic || props.mixed) return undefined
  if ('Key' in basic) return ON_BOARD.has(basic.Key) ? 'keys' : 'more'
  if ('OneShotKey' in basic) return ON_BOARD.has(basic.OneShotKey) ? 'keys' : 'more'
  if ('OneShotLayer' in basic) return 'layers'
  if ('ModKey' in basic) return modKeyChar(basic.ModKey.mods, basic.ModKey.key) ? 'symbols' : ON_BOARD.has(basic.ModKey.key) ? 'keys' : 'more'
  if ('MomentaryLayer' in basic || 'ToggleLayer' in basic || 'ToLayer' in basic || 'StepLayer' in basic) return 'layers'
  if ('OneShotMods' in basic) return 'mods'
  if ('Consumer' in basic) return 'media'
  if ('MouseButtons' in basic || 'MouseMove' in basic || 'MouseWheel' in basic || 'Pointing' in basic) return 'mouse'
  if ('Macro' in basic) return 'macros'
  if ('Wireless' in basic) return 'bluetooth'
  if ('Lighting' in basic) return 'lights'
  return undefined
})

const summary = computed(() => {
  if (props.action === undefined) return 'Click a key above'
  if ((props.count ?? 1) > 1 && props.mixed) return 'different things'
  if (chosenMacro.value !== undefined && !holdTap.value && props.session.settings.macroNames[chosenMacro.value]) return `Macro: ${macroLabel(props.session, chosenMacro.value)}`
  return describeAction(props.action, props.session.settings.tapDances)
})
</script>

<template>
  <div class="picker" :class="{ minimized }" @dragstart="onDragStart" @dragend="onDragEnd">
    <div class="bar row">
      <div class="now">
        <span class="muted small" data-test="picker-target">{{ action === undefined ? 'No key selected' : (count ?? 1) > 1 ? `${count} keys` : 'This key' }}</span>
        <strong data-test="action-description" :title="summary">{{ summary }}</strong>
      </div>

      <!-- The two a keymap needs most, always at hand. -->
      <div v-if="action !== undefined" class="quick row">
        <button class="quick-btn" :class="{ on: same('None') }" title="The key does nothing" data-test="quick-none" @click.stop="choose('None')">Nothing</button>
        <button class="quick-btn" :class="{ on: action === 'Transparent' }" title="See-through: uses whatever this key does on the layer below" data-test="quick-transparent" @click.stop="emit('change', 'Transparent')">See-through</button>
      </div>

      <template v-if="action !== undefined && !minimized">
        <label v-if="!dance" class="row toggle" title="For example a letter when tapped and Shift when held">
          <input type="checkbox" :checked="!!holdTap" data-test="hold-tap" @change="toggleHoldTap" />
          <span>Different when held</span>
        </label>
        <label v-if="canTapDance(session) && (dance || freeTapDance(session) !== undefined)" class="row toggle" title="A tap dance: one thing on one tap, another on two or three taps in a row, and when held">
          <input type="checkbox" :checked="!!dance" data-test="tap-dance" @change="toggleTapDance" />
          <span>Tap dance</span>
        </label>
        <div v-if="holdTap" class="slots row">
          <button class="slot" :class="{ on: slot === 'tap' }" data-test="slot-tap" @click="slot = 'tap'">
            <span class="muted small">tapped</span>{{ describeBasic(holdTap.tap) }}
          </button>
          <button class="slot" :class="{ on: slot === 'hold' }" data-test="slot-hold" @click="slot = 'hold'">
            <span class="muted small">held</span>{{ describeBasic(holdTap.hold) }}
          </button>
          <label class="row feel muted small" title="Which of the four hold-tap feels under Behaviours this key uses">feel
            <select class="input" :value="holdTap.profile" @change="setFeel(Number(($event.target as HTMLSelectElement).value))">
              <option v-for="n in 4" :key="n" :value="n - 1">{{ n }}</option>
            </select>
          </label>
        </div>
      </template>

      <span class="grow" />
      <select v-model="languageId" class="input language" title="The language your computer's keyboard setting is on, and the kind of computer. It changes what the keys are called here, not what the keyboard sends." aria-label="Language of the computer" data-test="language" @change="($event.target as HTMLElement).blur()">
        <optgroup v-for="group in PLATFORMS" :key="group.id" :label="group.name">
          <option v-for="each in LANGUAGES.filter((one) => one.platform === group.id)" :key="each.id" :value="each.id">{{ each.name }}</option>
        </optgroup>
      </select>
      <input v-model="search" class="input search" placeholder="Search keys…" data-test="search" />
    </div>

    <div v-if="dance && !minimized" class="dance row wrap" data-test="dance-slots">
      <button v-for="taps in 4" :key="'tap' + taps" class="slot" :class="{ on: !danceSlot.hold && danceSlot.taps === taps - 1, unset: dance.taps[taps - 1] === 'None' }" :data-test="`dance-tap-${taps}`" :title="`What the key does when tapped ${TAP_COUNTS[taps - 1]} in a row`" @click="danceSlot = { hold: false, taps: taps - 1 }">
        <span class="muted small">{{ danceTaps(taps - 1) }}</span>{{ dance.taps[taps - 1] === 'None' ? '—' : describeBasic(dance.taps[taps - 1]) }}
      </button>
      <span class="divider" />
      <button v-for="taps in danceHolds" :key="'hold' + taps" class="slot" :class="{ on: danceSlot.hold && danceSlot.taps === taps, unset: dance.holds[taps] === 'None' }" :data-test="`dance-hold-${taps}`" :title="`What the key does when ${HOLD_NAMES[taps]}. Left empty, it holds what ${taps + 1 === 1 ? 'one tap does' : `${taps + 1} taps do`}.`" @click="danceSlot = { hold: true, taps }">
        <span class="muted small">{{ HOLD_NAMES[taps] }}</span>{{ dance.holds[taps] === 'None' ? '—' : describeBasic(dance.holds[taps]) }}
      </button>
      <span class="grow" />
      <label class="row feel muted small" title="How long the key waits for another tap, and how long it must be held to count as held">waits
        <input class="input term" type="number" :min="DANCE_TERM.min" :max="DANCE_TERM.max" step="5" list="dance-terms" :value="dance.tapping_term_ms" data-test="dance-term" @change="typeDanceTerm" />ms
        <datalist id="dance-terms"><option v-for="ms in DANCE_TERMS" :key="ms" :value="ms" /></datalist>
      </label>
    </div>

    <div v-show="!minimized" class="tabs row">
      <button v-for="t in supportedTabs" :key="t.id" class="tab" :class="{ on: !found && tab === t.id }" :data-test="'tab-' + t.id" @click="((tab = t.id), (search = ''))">
        {{ t.name }}<span v-if="home === t.id" class="here" />
      </button>
      <span class="grow" />
      <div v-if="found || tab === 'keys' || tab === 'more'" class="mods row" title="Send these together with the key you pick, e.g. Ctrl with C">
        <span class="muted small">together with</span>
        <button v-for="mod in MOD_BITS.slice(0, 4)" :key="mod.bit" class="chip-btn" :class="{ on: withMods & mod.bit }" :data-test="'with-' + mod.label" @click="withMods ^= mod.bit">
          {{ mod.label }}
        </button>
        <button class="chip-btn" :class="{ on: withMods & ALTGR_BIT }" title="The right Alt key, which many languages use for a third character on a key" data-test="with-AltGr" @click="withMods ^= ALTGR_BIT">{{ language().platform === 'mac' ? 'ROption' : 'AltGr' }}</button>
        <button v-if="canOneShot(session)" class="chip-btn" :class="{ on: once }" title="The key you pick stays down after a tap until you press the next key, so the two go together: F3, then H, is F3+H" data-test="once" @click="once = !once">once</button>
      </div>
    </div>

    <div v-show="!minimized" class="pane">
      <section v-if="found" class="page scroll">
        <p v-if="!found.length" class="muted">Nothing found.</p>
        <div class="grid">
          <button
            v-for="item in found"
            :key="item.name"
            class="key-btn wide"
            :class="{ on: same(foundBasic(item)) }"
            :title="item.name"
            draggable="true"
            @dragstart="drag($event, { basic: foundBasic(item) })"
            @click="choose(foundBasic(item))"
          >
            {{ item.name }}
          </button>
        </div>
      </section>

      <div v-else-if="tab === 'keys'" class="board">
        <div v-for="block in boardBlocks()" :key="block.id" class="block" :class="block.id">
          <div v-for="(keys, index) in block.rows" :key="index" class="keys">
            <template v-for="([usage, width], at) in keys" :key="at">
              <span v-if="usage === undefined" class="gap" :style="{ '--w': width }" />
              <button
                v-else
                class="key-btn cap"
                :class="{ on: isKey(usage), long: !keyIcon(usage) && keyLabel(usage).length > 4 && width < 1.5 }"
                :style="{ '--w': width }"
                :title="keyName(usage)"
                :data-usage="usage"
                draggable="true"
                @dragstart="drag($event, { basic: keyBasic(usage) })"
                @click="choose(keyBasic(usage))"
              >
                <template v-if="keyIcon(usage)">
                  <span class="icon" aria-hidden="true">{{ keyIcon(usage) }}</span>
                  <span class="word" :class="{ 'visually-hidden': width < 1.5 }">{{ keyLabel(usage) }}</span>
                </template>
                <template v-else>{{ keyLabel(usage) }}</template>
              </button>
            </template>
          </div>
        </div>
      </div>

      <section v-else-if="tab === 'layers'" class="page scroll">
        <p class="muted small">A key that takes you to another layer: only while you hold it, switched on and off with a tap, or for good until you switch back.<template v-if="canOneShot(session)"> “Next key” is on for one key press only.</template></p>
        <p v-if="!otherLayers.length" class="muted">There is only one layer so far. Add another above the keyboard first.</p>
        <div class="layer-rows">
          <div v-for="layer in otherLayers" :key="layer" class="layer-row" :style="layerStyle(layer)">
            <span class="layer-name"><span class="dot" />Layer {{ layer }}</span>
            <button class="key-btn tint" :class="{ on: same({ MomentaryLayer: layer }) }" :data-test="'layer-hold-' + layer" draggable="true" @dragstart="drag($event, { basic: { MomentaryLayer: layer } })" @click="choose({ MomentaryLayer: layer })">while held</button>
            <button class="key-btn tint" :class="{ on: same({ ToggleLayer: layer }) }" :data-test="'layer-toggle-' + layer" draggable="true" @dragstart="drag($event, { basic: { ToggleLayer: layer } })" @click="choose({ ToggleLayer: layer })">on / off</button>
            <button class="key-btn tint" :class="{ on: same({ ToLayer: layer }) }" :data-test="'layer-to-' + layer" draggable="true" @dragstart="drag($event, { basic: { ToLayer: layer } })" @click="choose({ ToLayer: layer })">switch to</button>
            <button v-if="canOneShot(session)" class="key-btn tint" :class="{ on: same({ OneShotLayer: layer }) }" title="Tap it and only the next key comes from this layer; hold it and it works like “while held”" :data-test="'layer-once-' + layer" draggable="true" @dragstart="drag($event, { basic: { OneShotLayer: layer } })" @click="choose({ OneShotLayer: layer })">next key</button>
          </div>
        </div>
        <template v-if="canStepLayers(session) && layerCount > 1">
          <p class="muted small">Or one layer further, for a knob that turns through the layers. Set both turns on the base layer and leave them see-through (▽) on the others. “Around” goes on at the other end instead of stopping.</p>
          <div class="grid big">
            <button v-for="each in LAYER_STEPS" :key="each.step" class="key-btn" :class="{ on: same({ StepLayer: each.step }) }" :title="each.name" :data-test="'layer-step-' + each.step" draggable="true" @dragstart="drag($event, { basic: { StepLayer: each.step } })" @click="choose({ StepLayer: each.step })">{{ each.label }}</button>
          </div>
        </template>
      </section>

      <section v-else-if="tab === 'mods'" class="page scroll">
        <p class="muted small">Tap one of these and only the next key gets that modifier, so nothing has to be held. Ordinary Shift, Ctrl and so on are on the Keyboard page.</p>
        <div class="grid big">
          <button v-for="mod in MOD_BITS.slice(0, 4)" :key="mod.bit" class="key-btn" :class="{ on: same({ OneShotMods: mod.bit }) }" :data-test="'oneshot-' + mod.label" draggable="true" @dragstart="drag($event, { basic: { OneShotMods: mod.bit } })" @click="choose({ OneShotMods: mod.bit })">
            {{ mod.label }} once
          </button>
        </div>
        <template v-if="canOneShot(session)">
          <p class="muted small">Several modifiers for the next key, such as Ctrl and Shift together:</p>
          <div class="row mods">
            <button v-for="mod in MOD_BITS" :key="mod.bit" class="chip-btn" :class="{ on: onceMods & mod.bit }" :data-test="'once-mod-' + mod.label" @click="onceMods ^= mod.bit">{{ mod.label }}</button>
            <button class="key-btn" :disabled="!onceMods" :class="{ on: !!onceMods && same({ OneShotMods: onceMods }) }" data-test="once-mods" draggable="true" @dragstart="drag($event, { basic: { OneShotMods: onceMods } })" @click="choose({ OneShotMods: onceMods })">
              {{ onceMods ? `${modsLabel(onceMods)} once` : 'Pick modifiers' }}
            </button>
          </div>
          <p class="muted small">Any other key can be one-shot as well. It stays down after a tap until you press the next key, so F3 and then H reach the computer as F3+H. Tapped twice it is an ordinary tap; held it is an ordinary key. A layer for the next key only is on the Layers page.</p>
          <div class="row">
            <button class="key-btn" data-test="pick-once" @click="((once = true), (tab = 'keys'))">Pick a key to make one-shot</button>
          </div>
        </template>
      </section>

      <section v-else-if="tab === 'symbols'" class="page scroll">
        <p class="muted small">Characters that need Shift or {{ language().platform === 'mac' ? 'Option' : 'AltGr' }} on a {{ language().platform === 'mac' ? 'Mac' : 'Windows or Linux computer' }} set to {{ language().name }}. The key holds the modifier for you.</p>
        <div class="grid">
          <button
            v-for="each in symbols()"
            :key="each.char"
            class="key-btn symbol"
            :class="{ on: same({ ModKey: { mods: each.mods, key: each.usage } }) }"
            :title="describeBasic({ ModKey: { mods: each.mods, key: each.usage } })"
            :data-symbol="each.char"
            draggable="true"
            @dragstart="drag($event, { basic: { ModKey: { mods: each.mods, key: each.usage } } })"
            @click="choose({ ModKey: { mods: each.mods, key: each.usage } })"
          >
            {{ each.char }}
          </button>
        </div>
      </section>

      <section v-else-if="tab === 'media'" class="page scroll">
        <div class="grid big">
          <button v-for="key in MEDIA_KEYS" :key="key.usage" class="key-btn" :class="{ on: same({ Consumer: key.usage }) }" :title="key.name" :data-test="'media-' + key.usage" draggable="true" @dragstart="drag($event, { basic: { Consumer: key.usage } })" @click="choose({ Consumer: key.usage })">
            {{ key.name }}
          </button>
        </div>
      </section>

      <section v-else-if="tab === 'mouse'" class="page scroll">
        <div class="grid big">
          <button v-for="each in MOUSE_ACTIONS" :key="each.name" class="key-btn" :class="{ on: same(each.basic) }" :title="each.name" :data-test="'mouse-' + each.label" draggable="true" @dragstart="drag($event, { basic: each.basic })" @click="choose(each.basic)">
            {{ each.name }}
          </button>
        </div>
        <template v-if="canTrackball(session)">
          <h3 class="trackball-title">Trackball</h3>
          <div class="grid big">
            <button v-for="each in TRACKBALL_ACTIONS" :key="each.name" class="key-btn" :class="{ on: same(each.basic) }" :title="each.about" :data-test="'trackball-' + each.label" draggable="true" @dragstart="drag($event, { basic: each.basic })" @click="choose(each.basic)">
              {{ each.name }}
            </button>
          </div>
        </template>
      </section>

      <section v-else-if="tab === 'lights'" class="page scroll">
        <p class="muted small">
          Keys and knobs that change the lights without the computer. They change the base layer's lights, or those of the layer you are on if it has its own, and the keyboard remembers it.
          <template v-if="session.settings.lighting.pin === null">This keyboard has no lights set up yet: that is done under Lighting.</template>
        </p>
        <div class="grid big">
          <button v-for="each in LIGHT_KEYS" :key="each.light" class="key-btn" :class="{ on: same({ Lighting: each.light }) }" :title="each.name" :data-test="'light-' + each.light" draggable="true" @dragstart="drag($event, { basic: { Lighting: each.light } })" @click="choose({ Lighting: each.light })">
            {{ each.label }}
          </button>
        </div>
      </section>

      <section v-else-if="tab === 'bluetooth'" class="page scroll" data-test="bluetooth-page">
        <p class="muted small">The keyboard keeps a computer in each profile and connects to the one of the profile in use. An empty profile takes the next computer that pairs; to pair another one into a profile, forget it first.</p>
        <div class="grid big">
          <button v-for="profile in PROFILE_NUMBERS" :key="profile" class="key-btn" :class="{ on: same({ Wireless: { Profile: profile } }) }" :title="describeWireless({ Profile: profile })" :data-test="'bt-profile-' + profile" draggable="true" @dragstart="drag($event, { basic: { Wireless: { Profile: profile } } })" @click="choose({ Wireless: { Profile: profile } })">
            Profile {{ profile + 1 }}
          </button>
          <button v-for="each in WIRELESS_KEYS.slice(0, 3)" :key="JSON.stringify(each.wireless)" class="key-btn" :class="{ on: same({ Wireless: each.wireless }) }" :title="describeWireless(each.wireless)" :data-test="'bt-' + each.wireless" draggable="true" @dragstart="drag($event, { basic: { Wireless: each.wireless } })" @click="choose({ Wireless: each.wireless })">
            {{ each.label }}
          </button>
        </div>
        <p class="muted small">Keys go over USB whenever a computer is connected there. Prefer Bluetooth to type to a Bluetooth computer while USB only charges the keyboard.</p>
        <div class="grid big">
          <button v-for="each in WIRELESS_KEYS.slice(3)" :key="JSON.stringify(each.wireless)" class="key-btn" :class="{ on: same({ Wireless: each.wireless }) }" :title="describeWireless(each.wireless)" :data-test="'bt-' + each.wireless" draggable="true" @dragstart="drag($event, { basic: { Wireless: each.wireless } })" @click="choose({ Wireless: each.wireless })">
            {{ each.label }}
          </button>
        </div>
      </section>

      <section v-else-if="tab === 'macros'" class="macros">
        <div class="macro-list scroll">
          <button
            v-for="(steps, index) in session.settings.macros"
            :key="index"
            class="macro-item"
            :class="{ on: same({ Macro: index }), open: openMacro === index, faint: !steps.length }"
            :title="`Put ${macroLabel(session, index)} on the key`"
            :data-test="'macro-' + index"
            draggable="true"
            @dragstart="drag($event, { basic: { Macro: index } })"
            @click="pickMacro(index)"
          >
            <span class="num">M{{ index + 1 }}</span>
            <span class="nm">{{ session.settings.macroNames[index] || (steps.length ? 'unnamed' : 'empty') }}</span>
          </button>
        </div>
        <div class="macro-edit scroll">
          <MacroEditor :session="session" :index="openMacro" />
        </div>
      </section>

      <section v-else class="page scroll">
        <div class="grid big">
          <button class="key-btn" :class="{ on: same('None') }" title="The key does nothing" data-test="none" draggable="true" @dragstart="drag($event, { basic: 'None' })" @click="choose('None')">Nothing</button>
          <button class="key-btn" :class="{ on: action === 'Transparent' }" title="Uses whatever this key does on the layer below" data-test="transparent" draggable="true" @dragstart="drag($event, { action: 'Transparent' })" @click="action !== undefined && emit('change', 'Transparent')">
            See-through
          </button>
        </div>
        <p class="muted small">See-through uses whatever the key does on the layer below.</p>
        <div class="grid">
          <button v-for="key in EXTRA_KEYS" :key="key.usage" class="key-btn" :class="{ on: isKey(key.usage) }" :title="keyName(key.usage)" :data-usage="key.usage" draggable="true" @dragstart="drag($event, { basic: keyBasic(key.usage) })" @click="choose(keyBasic(key.usage))">
            {{ keyLabel(key.usage) }}
          </button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.picker {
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
  padding-right: var(--fold-room, 0px);
}

.now {
  display: flex;
  flex-direction: column;
  min-width: 110px;
  max-width: 300px;
  line-height: 1.25;
}

.now strong {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.toggle {
  gap: 7px;
  cursor: pointer;
  font-size: 0.9rem;
  white-space: nowrap;
}

.toggle input {
  accent-color: var(--accent);
}

.slots {
  gap: 6px;
}

.slot {
  display: flex;
  align-items: baseline;
  gap: 7px;
  padding: 5px 11px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--panel-2);
  cursor: pointer;
  white-space: nowrap;
  transition: border-color 0.15s;
}

.slot.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.feel {
  gap: 6px;
}

.dance {
  gap: 6px;
  padding: 8px 10px;
  border-radius: 11px;
  background: var(--panel-2);
  border: 1px dashed var(--line);
}

.dance .slot {
  background: var(--panel);
}

.dance .slot.on {
  background: var(--accent-soft);
}

.dance .slot.unset {
  color: var(--muted);
}

.dance .divider {
  width: 1px;
  align-self: stretch;
  margin: 2px 4px;
  background: var(--line);
}

.dance .feel .term {
  width: 64px;
}

.feel .input {
  width: 52px;
  padding: 4px 6px;
}

.search {
  width: 200px;
  flex: none;
}

.cap .icon {
  font-size: 1.15em;
  line-height: 1;
}

.cap .word {
  margin-left: 0.35em;
  font-size: 0.8em;
  opacity: 0.55;
}

.cap .word.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.key-btn.symbol {
  min-width: 36px;
  font-size: 1rem;
}

.language {
  flex: none;
  width: auto;
  max-width: 170px;
}

.picker.minimized {
  height: auto;
}

.picker.minimized .bar {
  min-height: 0;
}

.picker.minimized .now {
  flex-direction: row;
  align-items: baseline;
  gap: 8px;
  max-width: 420px;
}

.tabs {
  gap: 2px;
  border-bottom: 1px solid var(--line);
}

.tab {
  position: relative;
  padding: 6px 12px 8px;
  border: none;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  background: none;
  color: var(--muted);
  cursor: pointer;
  transition: color 0.15s;
}

.tab:hover {
  color: var(--text);
}

.tab.on {
  color: var(--text);
  font-weight: 600;
  border-bottom-color: var(--accent);
}

.here {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-left: 6px;
  border-radius: 50%;
  background: var(--accent);
  vertical-align: middle;
}

.mods {
  gap: 5px;
  padding-bottom: 5px;
}

.chip-btn {
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--panel-2);
  font-size: 0.82rem;
  cursor: pointer;
  transition:
    border-color 0.15s,
    color 0.15s;
}

.chip-btn.on {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
  font-weight: 600;
}

/* The page takes the room that is left; the keyboard is sized to fill it. */
.pane {
  flex: 1;
  min-height: 0;
  container-type: size;
}

.page {
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 4px 2px 0;
}

.page p {
  margin: 0;
  max-width: 640px;
}

.macros {
  height: 100%;
  display: grid;
  grid-template-columns: 190px minmax(0, 1fr);
  gap: 16px;
}

.macro-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-height: 0;
  padding-right: 4px;
}

.macro-edit {
  min-height: 0;
  padding-left: 16px;
  border-left: 1px solid var(--line);
}

.macro-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 9px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: none;
  text-align: left;
  cursor: grab;
  transition:
    background 0.15s,
    border-color 0.15s;
}

.macro-item:hover {
  background: var(--panel-2);
}

.macro-item.open {
  background: var(--panel-2);
  border-color: var(--line);
}

.macro-item.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.macro-item .num {
  width: 28px;
  flex: none;
  color: var(--muted);
  font-size: 0.78rem;
}

.macro-item .nm {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.macro-item.faint .nm {
  font-weight: 400;
  color: var(--muted);
}

/* The ordinary keyboard. One key unit is --u wide. */
.board {
  --u: clamp(20px, min((100cqw - 34px) / 22, 100cqh / 6), 50px);
  height: 100%;
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 16px;
}

.block {
  display: flex;
  flex-direction: column;
}

.keys {
  display: flex;
  height: var(--u);
}

.gap {
  width: calc(var(--u) * var(--w));
  flex: none;
}

.key-btn {
  min-height: 32px;
  padding: 3px 6px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--panel-2);
  cursor: grab;
  font-size: 0.84rem;
  white-space: nowrap;
  overflow: hidden;
  transition:
    transform 0.1s var(--ease),
    border-color 0.15s,
    background 0.15s;
}

.key-btn.cap {
  flex: none;
  width: calc(var(--u) * var(--w) - 3px);
  height: calc(var(--u) - 3px);
  min-height: 0;
  padding: 0 2px;
  font-size: calc(var(--u) * 0.33);
}

.key-btn.cap.long {
  font-size: calc(var(--u) * 0.25);
  letter-spacing: -0.02em;
}

.key-btn:hover {
  border-color: var(--muted);
  transform: translateY(-1px);
}

.key-btn:active {
  transform: scale(0.95);
}

.key-btn.on {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
  font-weight: 600;
}

.key-btn.faint:not(.on) {
  opacity: 0.5;
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(56px, 1fr));
  gap: 5px;
}

.trackball-title {
  margin: 14px 0 6px;
  font-size: 0.85rem;
  color: var(--muted);
}

.grid.big {
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
}

.grid .key-btn {
  min-height: 38px;
}

.key-btn.wide {
  grid-column: span 3;
}

.layer-rows {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
  gap: 6px 26px;
}

.layer-row {
  display: grid;
  grid-template-columns: 78px repeat(3, 1fr);
  gap: 5px;
  align-items: center;
}

.layer-name {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.86rem;
}

.dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--tint, var(--muted));
}

.key-btn.tint:not(.on) {
  background: color-mix(in srgb, var(--tint, transparent) 22%, var(--panel-2));
  border-color: color-mix(in srgb, var(--tint, var(--line)) 50%, var(--line));
}


/* Nothing and see-through, beside what the key does now. */
.quick {
  gap: 6px;
}

.quick-btn {
  padding: 5px 11px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--panel-2);
  color: var(--muted);
  font-size: 0.85rem;
  cursor: pointer;
  white-space: nowrap;
  transition:
    border-color 0.15s var(--ease),
    color 0.15s var(--ease);
}

.quick-btn:hover {
  color: var(--text);
  border-color: var(--muted);
}

.quick-btn.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}
</style>
