<script setup lang="ts">
// Glide and taps, for a pointer that knows when a finger touches it (a
// trackpad). Each change goes out as the pointer's new list of settings (see
// pointerSettings.ts), only those that differ from their defaults. The
// firmware turns glide, taps and drags off with special values; here they are
// checkboxes.
import { computed } from 'vue'
import { FRICTIONS, frictionNotch, frictionPercent, glideLength, NEVER, SETTING_DEFAULTS, settingOf, withSetting, type SettingName } from '../lib/pointerSettings'
import { seesSeveralFingers } from '../lib/pointers'
import type { Pointer } from '../lib/protocol'

const props = defineProps<{
  pointer: Pointer
  /** Names the controls for tests and tells them apart on the page: `trackpad-0`. */
  id: string
}>()
const emit = defineEmits<{ change: [patch: Partial<Pointer>] }>()

const set = (name: SettingName, value: number) => emit('change', { settings: withSetting(props.pointer, name, value) })
const checked = (event: Event) => (event.target as HTMLInputElement).checked
const value = (event: Event) => Number((event.target as HTMLInputElement).value)

const friction = computed(() => settingOf(props.pointer, 'GlideFriction'))
const threshold = computed(() => settingOf(props.pointer, 'GlideSpeedThreshold'))
const tapMs = computed(() => settingOf(props.pointer, 'TapMs'))
const tapTravel = computed(() => settingOf(props.pointer, 'TapTravel'))
const dragMs = computed(() => settingOf(props.pointer, 'TapDragMs'))

const glides = computed(() => threshold.value !== NEVER)
const taps = computed(() => tapMs.value > 0)
const drags = computed(() => dragMs.value > 0)
</script>

<template>
  <h5>Glide</h5>
  <label class="row check">
    <input
      type="checkbox"
      :checked="glides"
      :data-test="id + '-glide'"
      @change="set('GlideSpeedThreshold', checked($event) ? SETTING_DEFAULTS.GlideSpeedThreshold : NEVER)"
    />
    Keep moving after a flick, like a ball let go
  </label>
  <template v-if="glides">
    <label class="field">
      Friction {{ frictionPercent(friction).toFixed(1) }}%: a flick {{ glideLength(friction) }}
      <input
        type="range"
        min="0"
        :max="FRICTIONS.length - 1"
        :value="frictionNotch(friction)"
        :data-test="id + '-glide-friction'"
        @change="set('GlideFriction', FRICTIONS[value($event)])"
      />
    </label>
    <p class="muted small">All the way left, it never slows down: touch the trackpad to stop it.</p>
    <label class="field">
      Glides only after a flick faster than {{ threshold }} counts every 10 ms
      <input type="range" min="1" max="50" :value="threshold" :data-test="id + '-glide-threshold'" @change="set('GlideSpeedThreshold', value($event))" />
    </label>
  </template>

  <h5>Taps</h5>
  <label class="row check">
    <input type="checkbox" :checked="taps" :data-test="id + '-tap'" @change="set('TapMs', checked($event) ? SETTING_DEFAULTS.TapMs : 0)" />
    Tap to click
  </label>
  <template v-if="taps">
    <p v-if="seesSeveralFingers(pointer)" class="muted small">A tap with two fingers right-clicks, with three it middle-clicks.</p>
    <label class="field">
      A tap is a touch shorter than {{ tapMs }} ms
      <input type="range" min="80" max="400" step="10" :value="tapMs" :data-test="id + '-tap-ms'" @change="set('TapMs', value($event))" />
    </label>
    <label class="field">
      …that moves no more than {{ tapTravel }} counts
      <input type="range" min="2" max="40" :value="tapTravel" :data-test="id + '-tap-travel'" @change="set('TapTravel', value($event))" />
    </label>
    <label class="row check">
      <input type="checkbox" :checked="drags" :data-test="id + '-drag'" @change="set('TapDragMs', checked($event) ? SETTING_DEFAULTS.TapDragMs : 0)" />
      Tap, then touch and move to drag (to select text, say)
    </label>
    <template v-if="drags">
      <label class="field">
        Touch again within {{ dragMs }} ms to drag
        <input type="range" min="100" max="500" step="10" :value="dragMs" :data-test="id + '-drag-ms'" @change="set('TapDragMs', value($event))" />
      </label>
      <p class="muted small">A tap's click waits this long for what comes next; two quick taps double-click.</p>
    </template>
  </template>
</template>

<style scoped>
.small {
  font-size: 0.85rem;
}

h5 {
  margin: 6px 0 0;
}

input[type='range'] {
  accent-color: var(--accent);
}
</style>
