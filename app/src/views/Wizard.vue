<script setup lang="ts">
// First-time setup: from an unconfigured board to a working keyboard. Two
// boards joined by a cable are set up together as the halves of a split.
// The state lives in useWizard; each page of the setup is a step component.
import { ref, watch } from 'vue'
import BoardDiagram from '../components/BoardDiagram.vue'
import SetupGuide from '../components/SetupGuide.vue'
import MatrixExplainer from '../components/MatrixExplainer.vue'
import { desktop } from '../lib/desktop'
import { positionCount as definitionPositions } from '../lib/definition'
import { KEYBOARD_FILES } from '../lib/import'
import { carriedVersion } from '../lib/firmware'
import { muted } from '../lib/sound'
import { LIMITS } from '../lib/protocol'
import type { Session } from '../lib/session'
import { createWizard } from './wizard/useWizard'
import BoardStep from './wizard/BoardStep.vue'
import ShapeStep from './wizard/ShapeStep.vue'
import CableStep from './wizard/CableStep.vue'
import DisplayStep from './wizard/DisplayStep.vue'
import BuildStep from './wizard/BuildStep.vue'
import TrackpadStep from './wizard/TrackpadStep.vue'
import ResultStep from './wizard/ResultStep.vue'

const props = defineProps<{ session: Session }>()

const {
  isUsb,
  behind,
  view,
  flashing,
  updateBehind,
  flashProblem,
  guideSteps,
  guideAt,
  direction,
  backup,
  backupSource,
  backupNotes,
  halves,
  restoreBackup,
  keyTotal,
  undoLast,
  isSplit,
  firstId,
  swapSides,
  radioOf,
  mainHalf,
  toggleMain,
  sideName,
  nameOf,
  backupInput,
  pickBackup,
  menu,
  findingKnob,
  setupOf,
  shown,
  findKnob,
  go,
  showPins,
  back,
  nextLabel,
  canContinue,
  applying,
  next,
  pins,
  boardName,
  explaining,
  boardOf,
  roles,
  morphing,
  offered,
  arrangeByHand,
  guessRows,
  rowsGuessed,
} = createWizard(props)

/** The view before this one. After the cable is found, its small picture of the boards grows into the stage for the keys. */
const cameFrom = ref<string>()
watch(view, (_, was) => (cameFrom.value = was), { flush: 'sync' })
</script>

<template>
  <div class="wizard">
    <SetupGuide :steps="guideSteps" :current="guideAt" />
    <!-- The two-halves page offers this per half; everywhere else, here. -->
    <div v-if="desktop && isUsb && behind.length && view !== 'shape'" class="note row wrap firmware-due" data-test="wizard-firmware-due">
      <span>
        This app carries newer firmware ({{ carriedVersion().join('.') }}, the {{ behind.length > 1 ? 'halves run' : 'board runs' }}
        {{ [...new Set(behind.map((half) => half.info.firmware.join('.')))].join(' and ') }}).
      </span>
      <button class="btn small primary" :disabled="flashing !== 'idle'" @click="updateBehind">
        {{ flashing === 'this' ? 'Updating… it comes back by itself' : behind.length > 1 ? 'Update both halves' : 'Update firmware' }}
      </button>
      <span v-if="flashProblem" class="small">{{ flashProblem }}</span>
    </div>
    <div class="stage col">
    <Transition :name="cameFrom === 'cable' ? 'zoom' : direction === 'forward' ? 'slide' : 'slide-back'" mode="out-in" :css="!morphing">
      <!-- 2 ------------------------------------------------------------------>
      <BoardStep v-if="view === 'board'" key="board" />

      <!-- Two halves ---------------------------------------------------------->
      <ShapeStep v-else-if="view === 'shape'" key="shape" />

      <!-- The cable between two halves, found without asking -------------------->
      <CableStep v-else-if="view === 'cable'" key="cable" />

      <!-- The keyboard comes together: keys, their rows, the finished keyboard -->
      <BuildStep v-else-if="view === 'keys' || view === 'rows' || view === 'suggest' || view === 'letters'" key="build" />

      <!-- Which way the trackpad sits -------------------------------------->
      <TrackpadStep v-else-if="view === 'trackpad'" key="trackpad" />

      <!-- Which size the display is ---------------------------------------->
      <DisplayStep v-else-if="view === 'display'" key="display" />

      <!-- Only when the presses did not add up to a wiring ------------------->
      <ResultStep v-else key="result" />

    </Transition>

    <Transition name="fade">
      <div v-if="backup" class="overlay" @click.self="backup = undefined">
        <div class="card col dialog" data-test="restore-dialog">
          <h2>{{ backupSource ? 'Set up' : 'Restore' }} “{{ backup.name }}”?</h2>
          <p class="muted">
            <template v-if="backupSource">From {{ backupSource }}: </template>
            {{ definitionPositions(backup.halves) }} key positions{{ backup.halves.length > 1 ? ' across two halves' : '' }},
            {{ backup.keymap.layers.length }} layer{{ backup.keymap.layers.length === 1 ? '' : 's' }}. The wiring, layout and keymap
            come from the file, so the keys need not be pressed.
          </p>
          <ul v-if="backupNotes.length" class="notes" data-test="import-notes">
            <li v-for="note in backupNotes" :key="note">{{ note }}</li>
          </ul>
          <p v-if="backup.halves.length > halves.length" class="note warn">Only one half is here. Connect the other half first, or restore it on its own later.</p>
          <div class="row">
            <span class="grow" />
            <button class="btn ghost" @click="backup = undefined">Cancel</button>
            <button class="btn primary" data-test="restore-apply" @click="restoreBackup">{{ backupSource ? 'Set up' : 'Restore' }}</button>
          </div>
        </div>
      </div>
    </Transition>

    <footer class="setup-bar row">
      <template v-if="view === 'keys'">
        <button class="btn ghost" :disabled="!keyTotal" data-test="undo-key" @click="undoLast">Undo</button>
        <button v-if="isSplit" class="btn ghost" :disabled="!firstId" data-test="swap-sides" @click="swapSides">Swap sides</button>
        <button
          v-if="isSplit && radioOf(session) && mainHalf"
          class="btn ghost"
          data-test="toggle-main"
          title="The main half is the one computers connect to by Bluetooth. Click for the other one."
          @click="toggleMain"
        >
          Main half: {{ (firstId ? sideName(mainHalf) : nameOf(mainHalf)).toLowerCase() }}
        </button>
        <div class="menu-wrap">
          <input ref="backupInput" type="file" :accept="KEYBOARD_FILES" multiple hidden data-test="restore-file" @change="pickBackup" />
          <button class="btn ghost" :class="{ on: menu }" data-test="special" @click="menu = !menu">Something special ▾</button>
          <Transition name="rise">
            <div v-if="menu" class="menu card col" @click="menu = false">
              <button v-if="!findingKnob && setupOf(shown).encoders.length < LIMITS.encoders" class="aside" data-test="find-knob" @click="findKnob">
                <span class="plus">+</span> It has a rotary knob
              </button>
              <button class="aside" data-test="open-board" @click="go('board')">
                <span class="plus">›</span> Another controller, or pins to protect
              </button>
              <button class="aside" data-test="open-shape" @click="go('shape')">
                <span class="plus">›</span> {{ isSplit ? 'The two halves and their cable' : 'It is one half of a split keyboard' }}
              </button>
              <button class="aside" data-test="restore" @click="backupInput?.click()">
                <span class="plus">↺</span> Restore from a keyboard file
              </button>
              <button class="aside" data-test="bring-over" @click="backupInput?.click()">
                <span class="plus">⇢</span> Bring it over from QMK, Vial or POG v1
              </button>
              <button class="aside" data-test="explain" @click="showPins(true)">
                <span class="plus">?</span> How pressing keys tells it the wiring
              </button>
            </div>
          </Transition>
        </div>
        <button
          class="btn ghost sound"
          :class="{ off: muted }"
          :title="muted ? 'Sound is off. Turn on the tone for each key press.' : 'Turn off the tone for each key press'"
          :aria-label="muted ? 'Turn on the sound for key presses' : 'Turn off the sound for key presses'"
          :aria-pressed="!muted"
          data-test="sound"
          @click="muted = !muted"
        >
          <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3.5 7.8h2.6L10 4.5v11l-3.9-3.3H3.5z" />
            <template v-if="muted"><path d="M13.2 8l3.6 4M16.8 8l-3.6 4" /></template>
            <template v-else><path d="M13 7.6a3.4 3.4 0 0 1 0 4.8M15.2 5.6a6.2 6.2 0 0 1 0 8.8" /></template>
          </svg>
        </button>
      </template>
      <template v-else-if="view !== 'cable'">
        <button class="btn ghost" data-test="back" @click="back">Back</button>
        <!-- Yes is the big button; no is right here too, not in small print. -->
        <button v-if="view === 'rows' && offered.length && !rowsGuessed" class="btn ghost" data-test="guess-rows" @click="guessRows">Back to the guessed rows</button>
      </template>
      <span v-else class="muted small">continues by itself</span>
      <span class="grow" />
      <!-- No sits right beside yes. -->
      <button v-if="view === 'suggest'" class="btn" :disabled="applying" data-test="by-hand" @click="arrangeByHand">No, I'll fill the keys myself</button>
      <button v-show="view !== 'cable'" class="btn primary" :disabled="!canContinue || applying || view === 'cable'" data-test="next" @click="next">
        {{ nextLabel }}
      </button>
    </footer>
    </div>

    <!-- The whole controller, for whoever wants to see what the app sees. -->
    <Transition name="fade">
      <div v-if="pins" class="overlay" data-test="pins-overlay" @click.self="pins = false">
        <div class="sheet card col">
          <div class="row">
            <strong>{{ boardName }}</strong>
            <span v-if="isSplit && firstId" class="chip accent">{{ sideName(shown) }}</span>
            <span class="grow" />
            <button class="btn small ghost" data-test="explain-toggle" @click="explaining = !explaining">{{ explaining ? 'Back to the board' : 'How does this work?' }}</button>
            <button class="btn small" data-test="close-pins" @click="pins = false">Close</button>
          </div>
          <div v-if="explaining" class="col">
            <MatrixExplainer />
            <p class="muted small">
              A controller has fewer pins than a keyboard has keys, which is why keys are wired in a grid like this.
            </p>
          </div>
          <BoardDiagram v-else :board="boardOf(shown)" :roles="roles" :active="setupOf(shown).collector.active" data-test="pins-diagram" />
          <p class="muted small">
            While you press keys, only weak test currents are used, and only on the yellow pins.
            <button class="link" data-test="not-this-board" @click="pins = false; go('board')">Not this board, or pins to protect?</button>
          </p>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped src="./wizard/wizard.css"></style>

<style scoped>
.stage {
  flex: 1;
  min-height: 0;
}

.middle {
  justify-content: safe center;
}

.menu-wrap {
  position: relative;
}

.menu {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 0;
  width: 320px;
  padding: 6px;
  gap: 2px;
  z-index: 5;
  box-shadow: var(--shadow);
}

.overlay {
  position: absolute;
  inset: 0;
  z-index: 20;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.5);
  padding: 20px;
}

.sheet {
  width: min(520px, 100%);
  max-height: 100%;
  overflow: auto;
  gap: 12px;
  padding: 16px;
  box-shadow: var(--shadow);
}

.big {
  max-width: 460px;
}

.fixes {
  align-self: stretch;
  min-height: 30px;
}

.wizard {
  display: flex;
  flex-direction: column;
  height: 100%;
  position: relative;
}

.firmware-due {
  align-items: center;
  gap: 12px;
  margin: 8px 16px 0;
}

.top,
.bottom {
  padding: 14px 28px;
  flex: none;
}

.bottom {
  border-top: 1px solid var(--line);
}

.sound {
  padding: 9px 10px;
}

.sound.off {
  color: var(--muted);
}

.asides {
  align-self: stretch;
  gap: 2px;
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
}

.aside {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  margin-left: -8px;
  border: none;
  border-radius: 8px;
  background: none;
  color: var(--muted);
  font-size: 0.9rem;
  text-align: left;
  cursor: pointer;
  transition:
    color 0.15s,
    background 0.15s,
    transform 0.15s var(--ease);
}

.aside strong {
  color: var(--text);
  font-weight: 600;
}

.aside:hover {
  color: var(--text);
  background: var(--panel-2);
  transform: translateX(3px);
}

.plus {
  flex: none;
  width: 18px;
  text-align: center;
  color: var(--accent);
  font-weight: 700;
}

.experimental {
  align-self: flex-start;
}

.half-keys {
  gap: 6px;
  align-self: stretch;
}

.board-name {
  align-self: center;
}

.swap-enter-active {
  transition:
    opacity 0.3s var(--ease),
    transform 0.3s var(--ease);
}

.swap-leave-active {
  transition: opacity 0.12s;
}

.swap-enter-from {
  opacity: 0;
  transform: scale(0.96);
}

.swap-leave-to {
  opacity: 0;
}

.save {
  flex-wrap: wrap;
  justify-content: center;
}

.name {
  width: 220px;
  text-align: center;
}

.wiring {
  align-items: center;
  gap: 12px;
}

.center-row {
  justify-content: center;
  gap: 4px 18px;
}

.center-row .aside {
  margin-left: 0;
}

.found-out {
  align-items: center;
  text-align: left;
  max-width: 560px;
}

.notes {
  margin: 0;
  padding-left: 20px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.finish {
  align-items: center;
  justify-content: safe center;
  gap: 18px;
  text-align: center;
}

.center {
  max-width: 520px;
}

.tester {
  width: 100%;
  display: grid;
  place-items: center;
  padding: 18px;
}

.slide-enter-active,
.slide-back-enter-active {
  transition:
    opacity 0.3s var(--ease),
    transform 0.3s var(--ease);
}

.slide-leave-active,
.slide-back-leave-active {
  transition:
    opacity 0.14s,
    transform 0.14s;
}

/* From the small picture of the boards to the stage: one grows out of sight, the other up into place. */
.zoom-leave-active {
  transition:
    opacity 0.22s var(--ease),
    transform 0.28s var(--ease);
}

.zoom-leave-to {
  opacity: 0;
  transform: scale(1.35);
}

.zoom-enter-active {
  transition: opacity 0.3s var(--ease);
}

.zoom-enter-from {
  opacity: 0;
}

.slide-enter-from {
  opacity: 0;
  transform: translateX(36px);
}

.slide-leave-to {
  opacity: 0;
  transform: translateX(-24px);
}

.slide-back-enter-from {
  opacity: 0;
  transform: translateX(-36px);
}

.slide-back-leave-to {
  opacity: 0;
  transform: translateX(24px);
}

.overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  display: grid;
  place-items: center;
  z-index: 40;
}

.dialog {
  width: min(480px, 90vw);
  box-shadow: var(--shadow);
}

.notes {
  margin: 0;
  padding-left: 18px;
  color: var(--muted);
  font-size: 0.85rem;
  display: grid;
  gap: 4px;
}
</style>
