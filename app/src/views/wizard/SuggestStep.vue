<script setup lang="ts">
// A finished keyboard to say yes to: the picture and the whole keymap that
// keyboards with these rows usually have (lib/suggest.ts). The keys take its
// shape on the stage (KeyStage.vue); this is what is said above them (`head`)
// and the few choices below (`tail`).
import { computed } from 'vue'
import { ALPHAS } from '../../lib/starter'
import { useWizard } from './useWizard'

defineProps<{ part: 'head' | 'tail' }>()

const { drafted, fitting, suggestion, useSuggestion, forMac, homeRowMods, alphasId, suggestLayer, celebrating } = useWizard()

const filled = computed(() => drafted.value?.suggested)
const hasLetters = computed(() => !!filled.value?.letterRows.some((row) => row.length))
</script>

<template>
  <section v-if="part === 'head' && suggestion" class="part centre" data-test="suggestion">
    <h1>{{ celebrating ? 'Your keyboard is ready.' : 'Is this your keyboard?' }}</h1>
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
    <div v-if="fitting.length > 1" class="pills row" data-test="suggestions">
      <button
        v-for="each in fitting"
        :key="each.id"
        class="pill"
        :class="{ on: each.id === suggestion.id }"
        :title="each.about"
        :data-test="'suggest-' + each.id"
        @click="useSuggestion(each.id)"
      >
        {{ each.name }}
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
    <p class="muted small about">{{ suggestion.about }}<template v-if="suggestion.known.length"> Built like the {{ suggestion.known.join(', ') }}.</template></p>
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
