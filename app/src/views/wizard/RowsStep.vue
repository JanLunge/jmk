<script setup lang="ts">
// Rows: where each one ends.
import { useWizard } from './useWizard'

const { go, isSplit, setupOf, ordered, shown, sideName, endsOf, rowsOf, strayKey, toggleRowEnd } = useWizard()
</script>

<template>
  <section class="page centre">
    <h1>Press the last key of each row.</h1>
    <p class="muted lead">
      You pressed the keys row by row. The key at the right end of each row tells the app where the next row
      starts, so the picture comes out like your keyboard. Press one again to take it back.
    </p>
    <div class="halves" :class="{ single: !isSplit }">
      <div v-for="(half, index) in ordered" :key="half.id" class="half col" :class="{ live: isSplit && shown === half }">
        <div v-if="isSplit" class="row half-name">
          <span class="chip" :class="{ accent: shown === half }">{{ sideName(half) }}</span>
          <span class="muted small">{{ rowsOf(half).length }} {{ rowsOf(half).length === 1 ? 'row' : 'rows' }}</span>
        </div>
        <div class="lines col" :class="{ inner: isSplit && index === 0 }" :data-test="'rows-' + (index + 1)">
          <div v-for="(line, at) in rowsOf(half)" :key="at" class="line row">
            <button
              v-for="n in line"
              :key="n"
              class="row-key"
              :class="{ end: endsOf(half).includes(n), last: shown === half && setupOf(half).collector.last === n }"
              :title="endsOf(half).includes(n) ? 'Ends its row. Click to take that back.' : 'Click if this is the last key of its row'"
              :data-test="'row-key-' + (index + 1) + '-' + n"
              @click="toggleRowEnd(half, n)"
            >
              {{ n + 1 }}
            </button>
          </div>
        </div>
      </div>
    </div>
    <Transition name="rise">
      <div v-if="strayKey" class="note warn" data-test="stray-key">
        That key was not pressed before. <button class="link" @click="go('keys')">Go back</button> to add it.
      </div>
    </Transition>
  </section>
</template>

<style scoped src="./wizard.css"></style>

<style scoped>
/* Rows and letters */
.lines {
  gap: 6px;
  align-self: stretch;
}

.lines.inner {
  align-items: flex-end;
}

.line {
  gap: 6px;
  flex-wrap: wrap;
}

.row-key {
  position: relative;
  width: 38px;
  height: 38px;
  border: none;
  border-radius: 9px;
  background: var(--cap-top);
  border-bottom: 4px solid var(--cap);
  color: var(--text);
  font-weight: 700;
  font-size: 0.85rem;
  cursor: pointer;
  transition:
    background 0.15s,
    box-shadow 0.15s;
}

.row-key:hover {
  box-shadow: 0 0 0 2px var(--muted);
}

.row-key.end {
  background: var(--accent);
  color: var(--accent-ink);
}

.row-key.end::after {
  content: '↵';
  position: absolute;
  right: -5px;
  top: -7px;
  width: 17px;
  height: 17px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--panel);
  border: 1px solid var(--accent);
  color: var(--accent);
  font-size: 0.65rem;
}
</style>
