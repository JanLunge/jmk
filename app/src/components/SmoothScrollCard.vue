<script setup lang="ts">
// The Mac app's setting for scrolling with a trackball by the pixel; see lib/smoothscroll.ts.
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { desktop } from '../lib/desktop'
import { checkAccess, fallbackSeconds, scrollAccess, smoothScroll, SPEED } from '../lib/smoothscroll'

const access = scrollAccess
const needsPermission = computed(() => smoothScroll.on && access.value?.available && !access.value.trusted)
const unavailable = computed(() => access.value && !access.value.available)
const direction = computed(() => {
  const natural = access.value?.natural ?? true
  return natural !== smoothScroll.reverse ? 'Content follows the ball, like on a trackpad' : 'Rolling up scrolls up, like a wheel'
})

// Notice the permission as soon as it is granted in System Settings.
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void checkAccess()
  timer = setInterval(() => void checkAccess(), 2000)
})
onBeforeUnmount(() => clearInterval(timer))

async function turn(on: boolean) {
  smoothScroll.on = on
  const now = await checkAccess()
  // macOS shows its own dialog once; after that only System Settings helps.
  if (on && now?.available && !now.trusted) await desktop?.scroll?.ask()
}
</script>

<template>
  <div class="card col" data-test="smooth-scroll">
    <h2>Smooth scrolling on this Mac</h2>
    <p class="muted">
      macOS turns every step of the wheel into a jump of several lines, so a slowly rolled trackball scrolls in jerks.
      With this on, POG takes the ball's scrolling from the keyboard and hands it to macOS pixel by pixel, the way a
      trackpad does.
    </p>
    <label class="row check">
      <input type="checkbox" :checked="smoothScroll.on" :disabled="unavailable" data-test="smooth-scroll-on" @change="turn(($event.target as HTMLInputElement).checked)" />
      Scroll smoothly with the trackball while POG is open
    </label>
    <p v-if="unavailable" class="note warn" data-test="smooth-scroll-unavailable">{{ access?.problem }}</p>
    <div v-if="needsPermission" class="note col" data-test="smooth-scroll-permission">
      <strong>macOS needs to let POG scroll for you.</strong>
      <span class="small">
        Under System Settings › Privacy &amp; Security › Accessibility, switch POG on. Until then the ball keeps
        scrolling with the normal wheel. If it does not start once POG is switched on there, quit and reopen POG.
      </span>
      <div class="row"><button class="btn small" data-test="smooth-scroll-settings" @click="desktop?.scroll?.openSettings()">Open Accessibility settings</button></div>
    </div>
    <template v-if="smoothScroll.on && !unavailable">
      <label class="field">
        Speed: {{ smoothScroll.speed.toFixed(1) }} pixels per sensor count
        <input v-model.number="smoothScroll.speed" type="range" :min="SPEED.min" :max="SPEED.max" :step="SPEED.step" data-test="smooth-scroll-speed" />
      </label>
      <label class="row check">
        <input v-model="smoothScroll.reverse" type="checkbox" data-test="smooth-scroll-reverse" />
        Reverse the direction
      </label>
      <p class="muted small" data-test="smooth-scroll-direction">
        {{ direction }}{{ access?.natural ?? true ? ' (natural scrolling is on in macOS)' : ' (natural scrolling is off in macOS)' }}.
      </p>
    </template>
    <p class="muted small">
      Applies to every trackball keyboard plugged into this Mac. When POG quits or the keyboard is unplugged, the ball
      goes back to the normal wheel within {{ fallbackSeconds }} seconds by itself.
    </p>
  </div>
</template>
