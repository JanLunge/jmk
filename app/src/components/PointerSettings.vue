<script setup lang="ts">
// What every pointer can be set to, whatever kind it is: whether it moves the
// pointer or scrolls, how fast it scrolls, and which way round it sits. Each
// kind's card (TrackballCard, TouchpadCard) shows these under what is its own,
// so a new kind gets them as they are.
import { computed } from 'vue'
import { seesSeveralFingers } from '../lib/pointers'
import type { Pointer } from '../lib/protocol'

const props = defineProps<{
  pointer: Pointer
  /** Tells this pointer's controls apart from another's on the same page, and names them for tests: `trackball`, `trackpad-0`. */
  id: string
  /** How a user moves it, to finish "If the pointer goes the wrong way, …": `roll the ball up`. */
  moveUp: string
}>()
const emit = defineEmits<{ change: [patch: Partial<Pointer>] }>()

const scrolls = computed(() => props.pointer.scroll || seesSeveralFingers(props.pointer))

const checked = (event: Event) => (event.target as HTMLInputElement).checked
const value = (event: Event) => Number((event.target as HTMLInputElement).value)
</script>

<template>
  <div class="row wrap roles">
    <label class="row check">
      <input type="radio" :name="id + '-role'" :checked="!pointer.scroll" :data-test="id + '-pointer'" @change="emit('change', { scroll: false })" />
      Moves the pointer
    </label>
    <label class="row check">
      <input type="radio" :name="id + '-role'" :checked="pointer.scroll" :data-test="id + '-scroll'" @change="emit('change', { scroll: true })" />
      Scrolls
    </label>
  </div>
  <p class="muted small">
    With two of them, for example one on each half, set one to each. A trackball key can swap the roles while you
    work.
  </p>

  <slot />

  <p v-if="seesSeveralFingers(pointer)" class="muted small">Two fingers always scroll.</p>
  <label v-if="scrolls" class="field">
    Scrolling: one wheel notch for every {{ pointer.scroll_counts }} counts
    <input type="range" min="10" max="255" step="5" :value="pointer.scroll_counts" :data-test="id + '-scroll-counts'" @change="emit('change', { scroll_counts: value($event) })" />
  </label>
  <p v-if="scrolls" class="muted small">Higher scrolls slower. Scrolling keeps to one axis at a time until the trackball key for it switches to free scrolling.</p>

  <div class="row wrap">
    <label class="row check"><input type="checkbox" :checked="pointer.swap_xy" :data-test="id + '-swap'" @change="emit('change', { swap_xy: checked($event) })" />Swap up/down and left/right</label>
    <label class="row check"><input type="checkbox" :checked="pointer.invert_x" :data-test="id + '-invert-x'" @change="emit('change', { invert_x: checked($event) })" />Reverse left and right</label>
    <label class="row check"><input type="checkbox" :checked="pointer.invert_y" :data-test="id + '-invert-y'" @change="emit('change', { invert_y: checked($event) })" />Reverse up and down</label>
  </div>
  <p class="muted small">If the pointer goes the wrong way, {{ props.moveUp }} and fix up/down first, then left/right.</p>
</template>

<style scoped>
.small {
  font-size: 0.85rem;
}

.wrap {
  flex-wrap: wrap;
}

.roles {
  gap: 18px;
}

input[type='range'] {
  accent-color: var(--accent);
}
</style>
