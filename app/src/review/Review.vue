<script setup lang="ts">
// What the app knows about keyboards, as the app draws it, for checking
// against real boards and correcting lib/keyboards.json, lib/shapes.json and
// lib/boards.ts by hand.
import BoardDiagram from '../components/BoardDiagram.vue'
import KeyboardView from '../components/KeyboardView.vue'
import { BOARDS, boardPads, type Board } from '../lib/boards'
import { KEYBOARDS as CATALOGUE } from '../lib/catalogue'
import type { Legend } from '../lib/keycodes'
import { KNOWN, type KnownKeyboard } from '../lib/known'
import { pictureOf, shapeOf, suggestions, type Suggestion } from '../lib/suggest'

/** Names in alphabetical order, ignoring case, with numbers in number order: Rev. 2 before Rev. 10. */
const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })

/** The known keyboards by name, then by id where names are the same. */
const KNOWN_BY_NAME = [...KNOWN].sort((a, b) => byName(a.name, b.name) || byName(a.id, b.id))

/** The shapes known keyboards are drawn as, with those keyboards, and the other shapes the catalogue names a keyboard for: by id. */
function shapes(): { suggestion: Suggestion; keyboards: KnownKeyboard[] }[] {
  const found = new Map<string, { suggestion: Suggestion; keyboards: KnownKeyboard[] }>()
  const add = (suggestion: Suggestion | undefined, keyboard?: KnownKeyboard) => {
    if (!suggestion) return
    const entry = found.get(suggestion.id) ?? { suggestion, keyboards: [] }
    if (keyboard) entry.keyboards.push(keyboard)
    found.set(suggestion.id, entry)
  }
  for (const keyboard of KNOWN_BY_NAME) {
    if (keyboard.shape) add(shapeOf(keyboard), keyboard)
  }
  const named = new Set(CATALOGUE.map((each) => each.shape))
  for (let count = 1; count <= 120; count++) {
    for (const halves of [[count], [count, count]]) {
      for (const suggestion of suggestions(halves)) if (named.has(suggestion.id) && !found.has(suggestion.id)) add(suggestion)
    }
  }
  return [...found.values()].sort((a, b) => byName(a.suggestion.id, b.suggestion.id))
}

const SHAPES = shapes()
const UNSHAPED = KNOWN_BY_NAME.filter((keyboard) => !keyboard.shape)
const REVIEWED = KNOWN.filter((keyboard) => keyboard.reviewed)
/** The keyboards still to review, first on the page: one reviewed in keyboards.json leaves the list, and the next is at the top. */
const UNREVIEWED = KNOWN_BY_NAME.filter((keyboard) => !keyboard.reviewed).map((keyboard) => ({ keyboard, shape: shapeOf(keyboard) }))

/** A keyboard's rows of keys, by how many keys each has: 6, 6, 6, 3 | 6, 6, 6, 3. */
const rowLengths = (keyboard: KnownKeyboard) => keyboard.halves.map((half) => half.rows.map((row) => row.length).join(', ')).join(' | ')

/** Each key numbered in the order it is pressed in. */
const pressOrder = (pos: number): Legend => ({ main: String(pos + 1), kind: 'key' })

/** Each pad's place in its socket, as lib/keyboards.json names a socketed keyboard's pins: L down the left edge, R down the right, B along the bottom. */
function places(board: Board): { place: string; label: string }[] {
  const edges = [
    ['L', board.left],
    ['R', board.right],
    ['B', board.bottom ?? []],
  ] as const
  return edges.flatMap(([edge, pads]) => pads.map((pad, at) => ({ place: `${edge}${at + 1}`, label: pad.label })))
}
const internalUse = (board: Board) =>
  board.internal.map((each) => `${boardPads(board).find((pad) => pad.pin === each.pin)?.label ?? `pin ${each.pin}`} ${each.use}`)
</script>

<template>
  <!-- The app's page does not scroll, its panels do (style.css): this page scrolls as a whole, with the browser's own scrollbar. -->
  <div class="page">
    <main class="review">
      <nav class="row">
        <a href="#unreviewed">Not reviewed yet</a>
        <a href="#shapes">Keyboard shapes</a>
        <a href="#boards">Controller boards</a>
      </nav>

      <h1 id="unreviewed">Not reviewed yet</h1>
      <p v-if="!UNREVIEWED.length" class="muted">All {{ KNOWN.length }} keyboards are reviewed.</p>
      <p v-else class="muted">
        {{ REVIEWED.length }} of {{ KNOWN.length }} known keyboards reviewed. Check a keyboard's rows and shape, then give it
        <code>"reviewed": true</code> in keyboards.json: it leaves this list.
      </p>
      <section v-for="{ keyboard, shape } in UNREVIEWED" :key="keyboard.id" class="shape">
        <h2>
          {{ keyboard.name }} <small><code>{{ keyboard.id }}</code></small>
        </h2>
        <p class="muted">
          Socket <code>{{ keyboard.socket }}</code> · rows {{ rowLengths(keyboard) }} ·
          <template v-if="shape">shape <code>{{ shape.id }}</code></template>
          <span v-else class="warn">no shape yet</span>
        </p>
        <KeyboardView v-if="shape" :layout="pictureOf(shape)" :legend="pressOrder" :max-unit="34" />
      </section>

      <h1 id="shapes">Shapes the keyboards are drawn as</h1>
      <p class="muted">Numbers are the order keys are pressed in: row by row from the top, each row from the left; the left half, then the right.</p>
      <section v-for="{ suggestion, keyboards } in SHAPES" :key="suggestion.id" class="shape">
        <h2>
          {{ suggestion.id }} <small>{{ suggestion.name }}</small>
        </h2>
        <p>{{ suggestion.about }}</p>
        <template v-if="keyboards.length">
          <table class="known muted">
            <caption>
              Known keyboards (keyboards.json)
            </caption>
            <thead>
              <tr>
                <th>Name</th>
                <th>Id</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="keyboard in keyboards" :key="keyboard.id">
                <td>{{ keyboard.name }}</td>
                <td>
                  <code>{{ keyboard.id }}</code>
                </td>
              </tr>
            </tbody>
          </table>
        </template>
        <p v-else class="muted">No known keyboard yet.</p>
        <p v-if="suggestion.known.length" class="muted">Built like (catalogue.ts): {{ [...suggestion.known].sort(byName).join(', ') }}</p>
        <KeyboardView :layout="pictureOf(suggestion)" :legend="pressOrder" :max-unit="34" />
      </section>
      <p v-if="!UNSHAPED.length" class="muted">Every known keyboard has a shape.</p>
      <template v-else>
        <h2>Known keyboards with no shape yet</h2>
        <ul>
          <li v-for="keyboard in UNSHAPED" :key="keyboard.id">
            {{ keyboard.name }} <code>{{ keyboard.id }}</code>: rows
            {{ rowLengths(keyboard) }}
            <span v-if="!keyboard.reviewed" class="warn">not reviewed</span>
          </li>
        </ul>
      </template>

      <h1 id="boards">Controller boards (boards.ts)</h1>
      <p class="muted">Seen from the chip side, USB at the top, as the setup draws them.</p>
      <div class="boards">
        <section v-for="board in BOARDS" :key="board.id" class="controller">
          <h2>
            {{ board.name }} <small v-if="board.alsoKnownAs">{{ board.alsoKnownAs }}</small>
          </h2>
          <p class="muted">
            id <code>{{ board.id }}</code> ·
            <template v-if="board.socket"
              >socket <code>{{ board.socket }}</code></template
            ><template v-else>no socket</template> · <span v-if="board.unverified" class="warn">unverified</span
            ><template v-else>checked against a board</template>
          </p>
          <p v-if="board.internal.length" class="muted">On the board itself: {{ internalUse(board).join('; ') }}</p>
          <BoardDiagram :board="board" />
          <p class="places">
            <span v-for="{ place, label } in places(board)" :key="place"
              ><b>{{ place }}</b> {{ label }}</span
            >
          </p>
        </section>
      </div>
    </main>
  </div>
</template>

<style scoped>
.page {
  height: 100%;
  overflow: auto;
}

.review {
  max-width: 1400px;
  margin: 0 auto;
  padding: 16px 28px 60px;
}

nav {
  gap: 18px;
}

h1 {
  margin-top: 36px;
}

h2 {
  margin: 0;
  font-size: 17px;
}

small {
  color: var(--muted);
  font-weight: normal;
}

p {
  margin: 4px 0;
}

.muted {
  color: var(--muted);
}

.warn {
  color: #e0a040;
}

.known {
  border-collapse: collapse;
  margin: 6px 0 10px;
}

.known caption {
  text-align: left;
  padding-bottom: 2px;
}

.known th {
  text-align: left;
  font-weight: normal;
  border-bottom: 1px solid var(--muted);
}

.known th,
.known td {
  padding: 2px 16px 2px 0;
}

.shape {
  margin-bottom: 36px;
  max-width: 900px;
}

.boards {
  display: flex;
  flex-wrap: wrap;
  gap: 32px;
}

.controller {
  width: 420px;
}

.places {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 12px;
  font:
    12px ui-monospace,
    Menlo,
    Consolas,
    monospace;
  color: var(--muted);
}

.places b {
  color: var(--signal);
  font-weight: normal;
}
</style>
