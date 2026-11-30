<script setup lang="ts">
// Left half or right half: picks which half of a split a part of a tab works
// on, where each half has its own (lights, trackballs, trackpads). The half
// without a USB cable of its own is reached through the cable between them.
import type { HalfChoice } from '../lib/app'

defineProps<{
  halves: HalfChoice[]
  /** The id of the half picked now. */
  current: string
  /** Names the switch and its buttons for tests: `light-half-switch`, `light-half-left`. */
  test: string
}>()
const emit = defineEmits<{ pick: [id: string] }>()
</script>

<template>
  <div class="modes row" :data-test="test + '-switch'" title="Each half has its own. The half without a USB cable is set up through the cable between them.">
    <button v-for="each in halves" :key="each.id" class="mode" :class="{ on: each.id === current }" :data-test="test + '-' + each.side" @click="emit('pick', each.id)">
      {{ each.side === 'left' ? 'Left half' : 'Right half' }}
    </button>
  </div>
</template>

<style scoped>
.modes {
  gap: 0;
  padding: 2px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
}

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

.mode.on {
  background: var(--accent);
  color: var(--accent-ink);
  font-weight: 600;
}
</style>
