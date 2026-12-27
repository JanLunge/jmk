<script setup lang="ts">
// Whole keymaps that are usual for a keyboard of this shape (lib/suggest.ts),
// to look at and to put on the keyboard in one go: the same ones the setup
// offers, for a keyboard that is set up already.
import { computed, ref, watch } from 'vue'
import KeyboardView from './KeyboardView.vue'
import { attempt, toast } from '../lib/app'
import { legend } from '../lib/keycodes'
import type { Action } from '../lib/protocol'
import { canKeepLetterRows, knobPositions, setLayerCount, setLayout, setLetterRows, touch, type Session } from '../lib/session'
import { ALPHAS, guessAlphas } from '../lib/starter'
import { fitKeyboard, type SuggestOptions } from '../lib/suggest'

const props = defineProps<{ session: Session }>()
const emit = defineEmits<{ close: [] }>()

const knobs = computed(() => knobPositions(props.session))
/** The positions that are a switch: every one drawn, but the knobs' two each. */
const keys = computed(() => {
  const ofKnobs = new Set(knobs.value.flatMap((pos) => [pos, pos + 1]))
  return props.session.settings.layout.flatMap((key, pos) => (key.w > 0 && !ofKnobs.has(pos) ? [pos] : []))
})
const fits = computed(() => fitKeyboard(props.session.settings.layout, keys.value))
const chosenId = ref<string>()
const chosen = computed(() => fits.value.find((each) => each.suggestion.id === chosenId.value) ?? fits.value[0])

const alphasId = ref(guessAlphas(props.session.settings.layers[0], props.session.settings.letterRows).id)
const forMac = ref(/Mac|iPhone|iPad/.test(navigator.platform))
const homeRowModsChosen = ref<boolean>()
const homeRowMods = computed({
  get: () => homeRowModsChosen.value ?? chosen.value?.suggestion.homeRowMods ?? false,
  set: (on: boolean) => (homeRowModsChosen.value = on),
})
const options = computed((): SuggestOptions => ({ alphas: alphasId.value, mac: forMac.value, homeRowMods: homeRowMods.value }))
/** Also draw the keys the way this kind of keyboard usually looks. */
const arrange = ref(false)

const layers = computed(() => chosen.value?.layers(options.value) ?? [])
const names = computed(() => ['Letters', ...(chosen.value?.suggestion.layerNames ?? [])])
const layer = ref(0)
watch(chosen, () => (layer.value = 0))
const legendOf = (pos: number) => {
  const action = layers.value[layer.value]?.[pos]
  return action === undefined || action === 'Transparent' ? undefined : legend(action)
}
const through = computed(() => (layers.value[layer.value] ?? []).flatMap((action, pos) => (layer.value > 0 && action === 'Transparent' ? [pos] : [])))
const hasLetters = computed(() => !!chosen.value?.letterRows.some((row) => row.length))
/** Layers the keyboard has no room for. */
const tooMany = computed(() => Math.max(0, layers.value.length - props.session.info.max_layers))

const applying = ref(false)
async function apply() {
  const fit = chosen.value
  if (!fit) return
  const { session } = props
  applying.value = true
  const done = await attempt(async () => {
    const count = Math.min(layers.value.length, session.info.max_layers)
    if (count > session.settings.layers.length) await setLayerCount(session, count)
    if (arrange.value) await setLayout(session, fit.layout)
    for (const [index, filled] of layers.value.slice(0, count).entries()) {
      // Knobs and anything else that is not one of the keys stays as it is.
      const next: Action[] = session.settings.layers[index].map((before, pos) => filled[pos] ?? before)
      await session.client.setActions(index, 0, next)
      session.settings.layers[index].splice(0, next.length, ...next)
    }
    if (canKeepLetterRows(session)) await setLetterRows(session, fit.letterRows)
    touch(session)
    return true
  })
  applying.value = false
  if (!done) return
  toast(`${fit.suggestion.name}: the keymap is on the keyboard`)
  emit('close')
}
</script>

<template>
  <div class="card col starter" data-test="starter-dialog">
    <div>
      <h2>Ready-made keymaps</h2>
      <p class="muted small">Whole keymaps that are usual for a keyboard shaped like this one. Look at one, then put it on the keyboard: it replaces what the keys do now.</p>
    </div>

    <template v-if="chosen">
      <div v-if="fits.length > 1" class="pills row">
        <button v-for="each in fits" :key="each.suggestion.id" class="pill" :class="{ on: each === chosen }" :title="each.suggestion.about" :data-test="'starter-' + each.suggestion.id" @click="chosenId = each.suggestion.id">
          {{ each.suggestion.name }}
        </button>
      </div>
      <div class="options row">
        <label v-if="hasLetters" class="option">
          <span class="muted small">Letters</span>
          <select v-model="alphasId" class="input" data-test="starter-alphas">
            <option v-for="each in ALPHAS" :key="each.id" :value="each.id">{{ each.name }}</option>
          </select>
        </label>
        <label v-if="hasLetters" class="option">
          <span class="muted small">Made for</span>
          <select class="input" :value="forMac ? 'mac' : 'pc'" data-test="starter-computer" @change="forMac = ($event.target as HTMLSelectElement).value === 'mac'">
            <option value="mac">a Mac</option>
            <option value="pc">Windows or Linux</option>
          </select>
        </label>
        <label v-if="chosen.suggestion.homeRowMods !== undefined" class="option check" title="Tap A for the letter; hold it for a modifier. Without it, hold Z or / for Shift.">
          <input v-model="homeRowMods" type="checkbox" data-test="starter-home-row-mods" />
          Ctrl, Alt, {{ forMac ? 'Command' : 'Win' }} and Shift when a home row key is held
        </label>
      </div>
      <div class="picture">
        <KeyboardView :layout="arrange ? chosen.layout : session.settings.layout" :legend="legendOf" :dim="through" :knobs="knobs" :max-unit="50" data-test="starter-board" />
      </div>
      <div v-if="names.length > 1" class="pills row small-pills" data-test="starter-layers">
        <button v-for="(name, index) in names" :key="name" class="pill" :class="{ on: layer === index }" @click="layer = index">{{ name }}</button>
      </div>
      <p class="muted small about">{{ chosen.suggestion.about }}<template v-if="chosen.suggestion.known.length"> Built like the {{ chosen.suggestion.known.join(', ') }}.</template></p>
      <label class="option check">
        <input v-model="arrange" type="checkbox" data-test="starter-arrange" />
        Also draw the keys the way this kind of keyboard usually looks
      </label>
      <p v-if="tooMany" class="note warn small">This keyboard holds {{ session.info.max_layers }} layers, so the last {{ tooMany }} of this keymap are left out.</p>
    </template>
    <p v-else class="note" data-test="starter-none">
      No usual keymap fits these keys as they are drawn now. Arrange them in rows under Layout first: the keymaps go by the rows, read from the top left.
    </p>

    <div class="row">
      <span class="grow" />
      <button class="btn ghost" @click="emit('close')">Cancel</button>
      <button v-if="chosen" class="btn primary" :disabled="applying" data-test="starter-apply" @click="apply">{{ applying ? 'Saving…' : 'Put this keymap on the keyboard' }}</button>
    </div>
  </div>
</template>

<style scoped>
.starter {
  width: min(980px, 94vw);
  max-height: 92vh;
  overflow: auto;
  gap: 12px;
  box-shadow: var(--shadow);
  align-items: stretch;
}

.picture {
  display: grid;
  place-items: center;
  padding: 6px 0;
}

.pills {
  gap: 0;
  padding: 3px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel-2);
  flex-wrap: wrap;
  align-self: center;
}

.pill {
  padding: 7px 14px;
  border: none;
  border-radius: 9px;
  background: none;
  color: var(--muted);
  font-size: 0.92rem;
  cursor: pointer;
}

.pill:hover {
  color: var(--text);
}

.pill.on {
  background: var(--accent);
  color: var(--accent-ink);
  font-weight: 600;
}

.small-pills .pill {
  padding: 4px 11px;
  font-size: 0.82rem;
}

.small {
  font-size: 0.85rem;
}

.about {
  text-align: center;
}

.options {
  gap: 18px;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
}

.option {
  display: flex;
  align-items: center;
  gap: 8px;
}

.option.check {
  font-size: 0.92rem;
  cursor: pointer;
  align-self: center;
}

.option .input {
  width: auto;
}
</style>
