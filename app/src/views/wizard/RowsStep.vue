<script setup lang="ts">
// Rows: where each one ends. The app guesses them from the number of keys;
// the user fixes what is off, by pressing or clicking a row's last key on the
// stage (KeyStage.vue), and drags a key that was pressed out of turn to where
// it belongs. This is what is said above the keys (`head`) and below them (`tail`).
import { useWizard } from './wizardContext'

defineProps<{ part: 'head' | 'tail' }>()

const { strayKey, keyTotal, rowsGuessed, rowShapes, rowShape, pickShape } = useWizard()
</script>

<template>
  <section v-if="part === 'head'" class="part centre">
    <h1>{{ rowsGuessed ? 'Are these your rows?' : 'Press the last key of each row.' }}</h1>
    <p class="muted lead">
      <template v-if="rowsGuessed">{{ keyTotal }} keys usually sit like this. A dashed key probably ends its row: if a row ends elsewhere, press its last key or click it.</template>
      <template v-else>Press it on the keyboard or click it here. That tells the app where the next row starts.</template>
      A key in the wrong place? Drag it to where it belongs.
    </p>
  </section>
  <section v-else class="part centre tail">
    <!-- Several keyboards have this many keys: which one is it like? -->
    <div v-if="rowShapes.length > 1" class="col shapes" data-test="shapes">
      <span class="muted small">Keyboards with {{ keyTotal }} keys</span>
      <div class="row chips">
        <button
          v-for="each in rowShapes"
          :key="each.id"
          class="shape col"
          :class="{ on: rowsGuessed && each === rowShape }"
          :title="each.about"
          :data-test="'shape-' + each.id"
          @click="pickShape(each.id)"
        >
          <span>{{ each.name }}</span>
          <span v-if="each.known.length" class="like">like the {{ each.known.join(', ') }}</span>
        </button>
      </div>
    </div>
    <Transition name="rise">
      <div v-if="strayKey" class="note" data-test="stray-key">That key was not pressed before, so it is added at the end. Drag it to where it belongs.</div>
    </Transition>
  </section>
</template>

<style scoped src="./wizard.css"></style>

<style scoped>
.tail {
  gap: 12px;
}

.shapes {
  gap: 6px;
  align-items: center;
}

.chips {
  gap: 8px;
  flex-wrap: wrap;
  justify-content: center;
}

/* A keyboard this one may be like: a chip with its name and who else is built that way. */
.shape {
  gap: 1px;
  padding: 6px 13px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel-2);
  color: var(--muted);
  font-size: 0.88rem;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.2s var(--ease),
    color 0.2s var(--ease),
    background 0.2s var(--ease);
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

.small {
  font-size: 0.8rem;
}
</style>
