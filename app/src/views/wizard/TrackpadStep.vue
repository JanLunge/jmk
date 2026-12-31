<script setup lang="ts">
// Which way the trackpad sits: the user swipes down it, then to the right
// (swipes.ts). Then the trackpad works, and the settings most people want to
// change are here to try. All of them are in the Hardware tab.
import { computed } from 'vue'
import { attempt } from '../../lib/app'
import { NEVER, SETTING_DEFAULTS, settingOf, withSetting, type SettingName } from '../../lib/pointerSettings'
import { isTrackpad, seesSeveralFingers, trackpadHeading } from '../../lib/pointers'
import type { Pointer } from '../../lib/protocol'
import { changePointer } from '../../lib/session'
import { useWizard } from './wizardContext'

const { trackpadShown, trackpadPart, swipeUnclear, swipeAgain, isSplit, nameOf } = useWizard()

const pointer = computed(() => trackpadShown.value?.half.settings.pointers[trackpadShown.value.index])
/** The trackpad's name, and its half. Undefined while the page fades out. */
const name = computed(() => {
  if (!trackpadShown.value) return undefined
  const { half, index } = trackpadShown.value
  const pointers = half.settings.pointers
  const pads = pointers.filter(isTrackpad)
  const heading = trackpadHeading(pads, pads.indexOf(pointers[index]))
  return isSplit.value ? `${heading}, ${nameOf(half)}` : heading
})

function change(patch: Partial<Pointer>) {
  if (!trackpadShown.value) return
  const { half, index } = trackpadShown.value
  return attempt(() => changePointer(half, index, patch))
}
const set = (name: SettingName, value: number) => pointer.value && change({ settings: withSetting(pointer.value, name, value) })
const checked = (event: Event) => (event.target as HTMLInputElement).checked
</script>

<template>
  <section v-if="trackpadPart === 'settings'" class="page trackpad-step" data-test="trackpad-settings">
    <h1>Try your trackpad.</h1>
    <p class="muted lead">Does it go the wrong way? <button class="link" data-test="swipe-again" @click="swipeAgain">Swipe again</button></p>
    <div v-if="pointer" class="card col settings">
      <div class="seg row">
        <button class="seg-btn" :class="{ on: !pointer.scroll }" data-test="trackpad-moves" @click="change({ scroll: false })">Moves the pointer</button>
        <button class="seg-btn" :class="{ on: pointer.scroll }" data-test="trackpad-scrolls" @click="change({ scroll: true })">Scrolls</button>
      </div>
      <p v-if="seesSeveralFingers(pointer)" class="muted small">Two fingers always scroll.</p>
      <label class="row check">
        <input type="checkbox" :checked="settingOf(pointer, 'TapMs') > 0" data-test="trackpad-tap" @change="set('TapMs', checked($event) ? SETTING_DEFAULTS.TapMs : 0)" />
        Tap to click
      </label>
      <label class="row check">
        <input
          type="checkbox"
          :checked="settingOf(pointer, 'GlideSpeedThreshold') !== NEVER"
          data-test="trackpad-glide"
          @change="set('GlideSpeedThreshold', checked($event) ? SETTING_DEFAULTS.GlideSpeedThreshold : NEVER)"
        />
        Keep moving after a flick, like a ball let go
      </label>
    </div>
    <p class="muted small">There is more to set in the Hardware tab later.</p>
    <p v-if="name" class="muted small" data-test="trackpad-name">{{ name }}</p>
  </section>
  <section v-else-if="!trackpadShown" class="page trackpad-step">
    <h1>Getting your trackpad ready…</h1>
  </section>
  <section v-else class="page trackpad-step" data-test="trackpad-step">
    <h1 v-if="trackpadPart === 'down'" data-test="swipe-heading">Drag one finger down the trackpad.</h1>
    <h1 v-else data-test="swipe-heading">Now drag it from left to right.</h1>
    <p class="muted lead">
      <template v-if="trackpadPart === 'down'">From top to bottom, as you sit at the keyboard.</template>
      <template v-else>Across the trackpad, as you sit at the keyboard.</template>
      This tells which way the trackpad sits.
    </p>
    <svg class="pad" :class="trackpadPart" viewBox="0 0 200 200" aria-hidden="true">
      <rect x="10" y="10" width="180" height="180" rx="18" />
      <path v-if="trackpadPart === 'down'" d="M100 45 V155 M82 137 L100 155 L118 137" />
      <path v-else d="M45 100 H155 M137 82 L155 100 L137 118" />
      <circle r="13" />
    </svg>
    <p class="unclear" data-test="swipe-unclear">
      <template v-if="swipeUnclear">That was too short, or not straight enough. Please try again.</template>
    </p>
    <p v-if="name" class="muted small" data-test="trackpad-name">{{ name }}</p>
  </section>
</template>

<style scoped src="./wizard.css"></style>

<style scoped>
.trackpad-step {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  text-align: center;
}

.settings {
  gap: 12px;
  text-align: left;
}

.seg {
  align-self: center;
  padding: 2px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--panel-2);
}

.seg-btn {
  padding: 6px 14px;
  border: none;
  border-radius: 8px;
  background: none;
  color: var(--muted);
  cursor: pointer;
  white-space: nowrap;
}

.seg-btn.on {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}

.pad {
  width: 220px;
  fill: none;
  stroke: var(--line);
  stroke-width: 3;
}

.pad rect {
  fill: var(--panel);
}

.pad path {
  stroke: var(--accent);
  stroke-linecap: round;
  stroke-linejoin: round;
}

.pad circle {
  fill: var(--accent);
  stroke: none;
  opacity: 0;
}

.pad.down circle {
  animation: swipe-down 1.8s ease-in-out infinite;
}

.pad.right circle {
  animation: swipe-right 1.8s ease-in-out infinite;
}

@keyframes swipe-down {
  0% {
    transform: translate(100px, 45px);
    opacity: 0;
  }
  20%,
  70% {
    opacity: 0.6;
  }
  100% {
    transform: translate(100px, 155px);
    opacity: 0;
  }
}

@keyframes swipe-right {
  0% {
    transform: translate(45px, 100px);
    opacity: 0;
  }
  20%,
  70% {
    opacity: 0.6;
  }
  100% {
    transform: translate(155px, 100px);
    opacity: 0;
  }
}

/* Keeps its height, so that nothing moves when the words appear. */
.unclear {
  min-height: 1.5em;
  color: var(--accent);
}

@media (prefers-reduced-motion: reduce) {
  .pad circle {
    animation: none;
  }
}
</style>
