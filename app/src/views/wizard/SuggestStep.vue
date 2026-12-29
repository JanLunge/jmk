<script setup lang="ts">
// A finished keyboard to say yes to: the picture and the whole keymap that
// keyboards with these rows usually have (lib/suggest.ts). The keys take its
// shape on the stage (KeyStage.vue); this is what is said above them (`head`)
// and the few choices below (`tail`).
import { computed } from 'vue'
import KeyboardView from '../../components/KeyboardView.vue'
import { controllerOf, partsOf } from '../../lib/catalogue'
import { ALPHAS } from '../../lib/starter'
import { useWizard } from './wizardContext'

defineProps<{ part: 'head' | 'tail' }>()

const { drafted, suggestion, catalogue, pickedCard, pickKeyboard, forMac, homeRowMods, alphasId, suggestLayer, applying, celebrating } = useWizard()

const filled = computed(() => drafted.value?.suggested)
const hasLetters = computed(() => !!filled.value?.letterRows.some((row) => row.length))
</script>

<template>
  <section v-if="part === 'head' && suggestion" class="part centre" data-test="suggestion">
    <h1>{{ celebrating ? 'Your keyboard is ready.' : applying ? 'Saving your keyboard…' : 'Is this your keyboard?' }}</h1>
    <p class="muted lead">
      <template v-if="celebrating">Saved. The editor opens in a moment: everything can still be changed there.</template>
      <template v-else>Every key already does something, so you can type right away and change anything later.</template>
    </p>
  </section>
  <section v-else-if="suggestion && filled" class="part centre tail" :class="{ away: celebrating }">
    <div v-if="filled.names.length > 1" class="pills row small-pills" data-test="suggested-layers">
      <button v-for="(name, index) in filled.names" :key="name" class="pill" :class="{ on: suggestLayer === index }" @click="suggestLayer = index">
        {{ name }}
      </button>
    </div>
    <!-- The catalogue: every keyboard known with this many keys, to browse and pick from. -->
    <div v-if="catalogue.length > 1" class="catalogue" data-test="suggestions">
      <button
        v-for="card in catalogue"
        :key="card.key"
        class="card-key"
        :class="{ on: pickedCard?.key === card.key, alike: card.shape.id === suggestion.id }"
        :title="card.shape.about"
        :data-test="'keyboard-' + card.key"
        :data-shape="card.shape.id"
        @click="pickKeyboard(card.key)"
      >
        <span class="thumb"><KeyboardView :layout="card.picture" :max-unit="9" /></span>
        <strong>{{ card.name }}</strong>
        <span class="muted parts">{{ partsOf(card.keyboard).join(' · ') }}</span>
        <span v-if="controllerOf(card.keyboard)" class="muted parts">{{ controllerOf(card.keyboard) }}</span>
      </button>
    </div>

    <div class="options row">
      <div v-if="hasLetters" class="pills row small-pills" role="group" aria-label="Letters" data-test="suggest-alphas">
        <button v-for="each in ALPHAS" :key="each.id" class="pill" :class="{ on: alphasId === each.id }" :data-test="'suggest-alphas-' + each.id" @click="alphasId = each.id">{{ each.name }}</button>
      </div>
      <div v-if="hasLetters" class="pills row small-pills" role="group" aria-label="Made for" data-test="suggest-computer">
        <button class="pill" :class="{ on: forMac }" data-test="suggest-computer-mac" title="Command sits next to the space bar" @click="forMac = true">Mac</button>
        <button class="pill" :class="{ on: !forMac }" data-test="suggest-computer-pc" title="Ctrl and Win as on a PC keyboard" @click="forMac = false">Windows or Linux</button>
      </div>
      <button
        v-if="suggestion.homeRowMods !== undefined"
        class="pill toggle"
        :class="{ on: homeRowMods }"
        role="switch"
        :aria-checked="homeRowMods"
        title="Tap A for the letter; hold it for Ctrl, Alt, Command or Shift. Without it, hold Z or / for Shift."
        data-test="suggest-home-row-mods"
        @click="homeRowMods = !homeRowMods"
      >
        <span class="tick" aria-hidden="true">{{ homeRowMods ? '✓' : '+' }}</span>
        Modifiers on the home row
      </button>
    </div>
    <p class="muted small about">
      {{ suggestion.about }}
      <template v-if="pickedCard?.keyboard">Taken as the {{ pickedCard.keyboard.name }}.</template>
      <template v-else-if="suggestion.known.length">Built like the {{ suggestion.known.join(', ') }}.</template>
    </p>
  </section>
</template>

<style scoped src="./wizard.css"></style>

<style scoped>
/* A choice that is on or off, as a chip of its own. */
.pill.toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 13px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel-2);
  font-size: 0.82rem;
}

.pill.toggle.on {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
}

.tick {
  font-weight: 700;
}

/* The catalogue: a row of keyboards to browse sideways. */
.catalogue {
  display: flex;
  gap: 10px;
  max-width: min(100%, 980px);
  padding: 4px 4px 8px;
  overflow-x: auto;
  scroll-snap-type: x proximity;
}

.card-key {
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  width: 168px;
  padding: 10px 10px 9px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--panel);
  color: var(--muted);
  font-size: 0.86rem;
  cursor: pointer;
  scroll-snap-align: center;
  transition:
    border-color 0.15s,
    transform 0.15s var(--ease),
    background 0.15s;
}

.card-key:hover {
  border-color: var(--muted);
  transform: translateY(-2px);
}

.card-key strong {
  color: var(--text);
  text-align: center;
}

/* Built like the keyboard on the stage. */
.card-key.alike {
  border-color: color-mix(in srgb, var(--accent) 45%, var(--line));
}

.card-key.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.thumb {
  width: 132px;
  height: 46px;
  display: grid;
  place-items: center;
  pointer-events: none;
}

.thumb :deep(svg) {
  max-height: 46px;
}

.parts {
  font-size: 0.72rem;
  text-align: center;
}

/* The choices under the suggested keyboard */
.tail {
  gap: 12px;
  transition: opacity 0.3s var(--ease);
}

.tail.away {
  opacity: 0;
  pointer-events: none;
}

.pills {
  gap: 0;
  padding: 3px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel-2);
  flex-wrap: wrap;
  justify-content: center;
}

.pill {
  padding: 7px 14px;
  border: none;
  border-radius: 9px;
  background: none;
  color: var(--muted);
  font-size: 0.92rem;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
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

.about {
  max-width: 620px;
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
}

.option .input {
  width: auto;
}
</style>
