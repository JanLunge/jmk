<script setup lang="ts">
// Only when the presses did not add up to a wiring.
import BoardDiagram from '../../components/BoardDiagram.vue'
import { useWizard } from './wizardContext'

const { board, problem, roles } = useWizard()
</script>

<template>
  <section class="page two">
    <div class="col text">
      <span class="chip accent">Not understood yet</span>
      <h1>Something is unusual.</h1>
      <div class="note warn">{{ problem }}</div>
      <p class="muted">Go back to press the keys again, or fix the wiring and retry.</p>
    </div>
    <div class="col visuals">
      <BoardDiagram :board="board" :roles="roles" />
    </div>
  </section>
</template>

<style scoped src="./wizard.css"></style>

<style scoped>
.visuals {
  align-items: center;
}
</style>
