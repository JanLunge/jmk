<script setup lang="ts">
// Which size the display is that the keyboard found: the user says what they
// see of a picture that looks different on each (display.ts, HEIGHT_TEST).
import OledScreen from '../../components/OledScreen.vue'
import { heightTestOn } from '../../lib/display'
import { useWizard } from './useWizard'

const { displayAsked, answerDisplay, isSplit, nameOf } = useWizard()
</script>

<template>
  <section class="page display-step" data-test="display-step">
    <h1>Found a display. What does it show?</h1>
    <p class="muted lead">
      This tells its size.
      <template v-if="isSplit && displayAsked">It is the one on {{ nameOf(displayAsked) }}.</template>
    </p>
    <div class="answers">
      <button class="answer card" data-test="display-cross" @click="answerDisplay(64)">
        <OledScreen :rows="heightTestOn(64)" />
        <strong>A cross</strong>
      </button>
      <button class="answer card" data-test="display-line" @click="answerDisplay(32)">
        <OledScreen :rows="heightTestOn(32)" />
        <strong>One line, slanted either way</strong>
      </button>
    </div>
    <button class="btn ghost" data-test="display-other" @click="answerDisplay()">Something else, or nothing</button>
  </section>
</template>

<style scoped src="./wizard.css"></style>

<style scoped>
.display-step {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  text-align: center;
}

.answers {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 16px;
}

.answer {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 280px;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.answer:hover,
.answer:focus-visible {
  border-color: var(--accent);
}

.answer :deep(.oled) {
  width: 100%;
  margin: auto 0;
}
</style>
