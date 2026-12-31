<script setup lang="ts">
// Letters by hand: where the three letter rows are, and the number row if
// the keyboard has one. The rows are shown by dragging along them on the
// stage (KeyStage.vue); this is what is said above the keys (`head`) and the
// rows and arrangements to pick below (`tail`).
import { ALPHA_ROW_NAMES, ALPHAS, NUMBER_ROW_NAME } from '../../lib/starter'
import { useWizard } from './wizardContext'

defineProps<{ part: 'head' | 'tail' }>()

const { alphasId, rowTexts, paintAt, keysOfRow, lettersPlaced, clearLetters } = useWizard()

/** The rows as they are listed: the digits first, where they sit on a keyboard. */
const SHOWN = [{ row: 3, name: NUMBER_ROW_NAME }, ...ALPHA_ROW_NAMES.map((name, row) => ({ row, name }))]
const spaced = (text: string) => text.toUpperCase().split('').join(' ')
</script>

<template>
  <section v-if="part === 'head'" class="part centre">
    <h1>Where do the letters go?</h1>
    <p class="muted lead" data-test="letters-hint">
      Drag along the row that holds <strong class="mono">{{ spaced(rowTexts[paintAt].slice(0, 5)) }}</strong>…, or click its first key.
    </p>
  </section>
  <section v-else class="part centre tail">
    <div class="rows row">
      <button
        v-for="{ row, name } in SHOWN"
        :key="row"
        class="letter-row col"
        :class="{ on: paintAt === row, done: keysOfRow(row).length > 0, extra: row === 3 }"
        title="Click, then drag along this row on the keyboard"
        :data-test="'letter-row-' + row"
        @click="paintAt = row"
      >
        <span class="small">{{ name }}<template v-if="keysOfRow(row).length"> · {{ keysOfRow(row).length }} keys</template><template v-else-if="row === 3"> · if it has one</template></span>
        <span class="mono">{{ spaced(rowTexts[row]) }}</span>
      </button>
    </div>
    <div class="row choices">
      <div class="pills row" role="group" aria-label="Letters">
        <button v-for="each in ALPHAS" :key="each.id" class="pill" :class="{ on: alphasId === each.id }" :data-test="'alphas-' + each.id" @click="alphasId = each.id">{{ each.name }}</button>
      </div>
      <button v-if="lettersPlaced" class="btn small ghost" data-test="letters-clear" @click="clearLetters">Start over</button>
    </div>
  </section>
</template>

<style scoped src="./wizard.css"></style>

<style scoped>
.tail {
  gap: 12px;
}

.rows {
  gap: 8px;
  justify-content: center;
  flex-wrap: wrap;
}

/* A row to place: a chip with what goes on it. */
.letter-row {
  gap: 2px;
  padding: 7px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel-2);
  color: var(--muted);
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.2s var(--ease),
    color 0.2s var(--ease),
    background 0.2s var(--ease);
}

.letter-row .mono {
  font-size: 0.8rem;
  letter-spacing: 0.04em;
}

.letter-row.extra {
  border-style: dashed;
}

.letter-row.done {
  color: var(--text);
}

.letter-row.on {
  border-color: var(--accent);
  border-style: solid;
  background: var(--accent-soft);
  color: var(--accent);
}

.small {
  font-size: 0.82rem;
}

.choices {
  gap: 12px;
  justify-content: center;
  align-items: center;
}

.pills {
  gap: 0;
  padding: 3px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel-2);
}

.pill {
  padding: 5px 12px;
  border: none;
  border-radius: 9px;
  background: none;
  color: var(--muted);
  font-size: 0.85rem;
  cursor: pointer;
}

.pill:hover {
  color: var(--text);
}

.pill.on {
  background: var(--accent);
  color: var(--accent-ink);
  font-weight: 600;
}
</style>
