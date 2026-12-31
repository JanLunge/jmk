<script setup lang="ts">
// The middle of the setup, where the keyboard comes together: the keys are
// pressed, put in rows and turned into a finished keyboard, by a suggestion
// or with letters placed by hand. One stage holds
// the keys all the way through; only the words above and the controls below
// change from step to step.
import KeysStep from './KeysStep.vue'
import LettersStep from './LettersStep.vue'
import KeyStage from './KeyStage.vue'
import RowsStep from './RowsStep.vue'
import SuggestStep from './SuggestStep.vue'
import { useWizard } from './wizardContext'

const { view } = useWizard()
</script>

<template>
  <section class="page build">
    <Transition name="words" mode="out-in">
      <KeysStep v-if="view === 'findKeys'" key="keys" part="head" />
      <RowsStep v-else-if="view === 'arrangeRows'" key="rows" part="head" />
      <LettersStep v-else-if="view === 'placeLetters'" key="letters" part="head" />
      <SuggestStep v-else key="suggest" part="head" />
    </Transition>
    <KeyStage />
    <Transition name="words" mode="out-in">
      <KeysStep v-if="view === 'findKeys'" key="keys" part="tail" />
      <RowsStep v-else-if="view === 'arrangeRows'" key="rows" part="tail" />
      <LettersStep v-else-if="view === 'placeLetters'" key="letters" part="tail" />
      <SuggestStep v-else key="suggest" part="tail" />
    </Transition>
  </section>
</template>

<style scoped src="./wizard.css"></style>

<style scoped>
.build {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
}

.words-enter-active {
  transition:
    opacity 0.3s var(--ease),
    transform 0.3s var(--ease);
}

.words-leave-active {
  transition: opacity 0.12s;
}

.words-enter-from {
  opacity: 0;
  transform: translateY(6px);
}

.words-leave-to {
  opacity: 0;
}
</style>
