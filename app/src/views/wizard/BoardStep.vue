<script setup lang="ts">
// The controller the keys are wired to, and the pins that must be left alone.
import BoardDiagram from '../../components/BoardDiagram.vue'
import type { Pin } from '../../lib/protocol'
import { useWizard } from './wizardContext'

const { boards, AUTO, shapes, boardId, board, reserved, roles } = useWizard()

function toggleReserved(pin: Pin) {
  if (reserved.has(pin)) reserved.delete(pin)
  else reserved.add(pin)
}
</script>

<template>
  <section class="page two">
    <div class="col text">
      <span class="chip accent">Your controller</span>
      <h1>Which board is the brain?</h1>
      <div class="choices col">
        <label v-if="shapes.length > 1" class="choice" :class="{ on: boardId === AUTO }">
          <input v-model="boardId" type="radio" :value="AUTO" data-test="board-auto" />
          <div>
            <strong>Work it out from the pins in use</strong>
            <div class="muted small">Boards with this chip come in {{ shapes.length }} shapes and do not say which they are.</div>
          </div>
        </label>
        <label v-for="option in boards" :key="option.id" class="choice" :class="{ on: boardId === option.id }">
          <input v-model="boardId" type="radio" :value="option.id" />
          <div>
            <strong>{{ option.name }}</strong>
            <div v-if="option.alsoKnownAs" class="muted small">{{ option.alsoKnownAs }}</div>
          </div>
        </label>
      </div>
      <div class="note" :class="{ warn: reserved.size }">
        <strong>Anything besides keys soldered on?</strong>
        A display, LEDs, a battery circuit: click those pins on the picture. JMK will never send anything to a
        pin marked red.
        <span v-if="reserved.size" class="mono"> {{ reserved.size }} protected.</span>
      </div>
      <p v-if="board.unverified" class="muted small">
        This board's picture has not been checked against a real one yet. Compare the pin names with yours.
      </p>
    </div>
    <BoardDiagram :board="board" :roles="roles" selectable data-test="board" @toggle="toggleReserved" />
  </section>
</template>

<style scoped src="./wizard.css"></style>

<style scoped>
.choices {
  align-self: stretch;
  gap: 8px;
}

.choice {
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 11px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  cursor: pointer;
  transition:
    border-color 0.15s,
    background 0.15s,
    transform 0.15s var(--ease);
}

.choice:hover {
  transform: translateX(3px);
}

.choice.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.choice input {
  accent-color: var(--accent);
}
</style>
