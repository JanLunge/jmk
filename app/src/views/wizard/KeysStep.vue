<script setup lang="ts">
// Pressing every key once, on one board or on both halves: what is said above
// the keys (`head`) and below them (`tail`). The keys themselves are on the
// stage between the two (KeyStage.vue).
import BoardThumb from '../../components/BoardThumb.vue'
import KeyboardView from '../../components/KeyboardView.vue'
import SplitPicture from '../../components/SplitPicture.vue'
import { encoderLabel } from '../../lib/boards'
import { desktop } from '../../lib/desktop'
import { contactKey } from '../../lib/infer'
import { useWizard } from './wizardContext'

defineProps<{ part: 'head' | 'tail' }>()

const { session, go, boardOf, boardName, isUsb, stale, other, intended, cable, halves, isSplit, lonelyHalf, setUpAlone, flashing, flashProblem, updateThis, updateOther, arrivals, installWaiting, picture, setupOf, hearsKeys, keyTotal, findingKnob, pressingKnob, pressIndex, skipPress, firstId, ordered, shown, sideName, awayKeys, unequal, cancelKnob, pins, takenPins, stuckPins, knownGuesses, knownMore, confirmKnown, confirmedKnown, mayHaveKnobs, findKnob, removeKnob } = useWizard()
</script>

<template>
  <section v-if="part === 'head'" class="part centre">
    <h1 data-test="keys-heading">{{ !hearsKeys ? 'Getting things ready…' : intended && !firstId ? 'Press any key under your left hand.' : 'Press every key once.' }}</h1>
    <p class="muted lead">
      <!-- Keeps its height, so that nothing moves when the words appear. -->
      <template v-if="!hearsKeys">&nbsp;</template>
      <template v-else-if="intended && !firstId">That tells the app which half is the left one. Then every key once: row by row from the top, each row from left to right.</template>
      <template v-else>Row by row from the top, each row from left to right. The app works out the rest.</template>
    </p>
    <span v-if="intended && !keyTotal" class="muted small" data-test="experimental">Split keyboards are experimental.</span>

    <div class="tally row">
      <strong class="count" data-test="count">
        <Transition name="tick" mode="out-in"><span :key="keyTotal">{{ keyTotal }}</span></Transition>
        {{ keyTotal === 1 ? 'key' : 'keys' }}
      </strong>
      <span v-if="hearsKeys && !keyTotal" class="waiting">Waiting for the first key…</span>
    </div>

    <Transition name="rise">
      <div v-if="mayHaveKnobs" class="note col" data-test="known-knobs">
        <span>
          A {{ confirmedKnown!.keyboard.name }} can have rotary knobs. Turn each one yours has, or carry on if it has none.
        </span>
        <div v-if="!findingKnob" class="row centre-row">
          <button class="btn small primary" data-test="known-find-knob" @click="findKnob">Find a knob</button>
        </div>
      </div>
      <div v-else-if="knownGuesses.length && !confirmedKnown" class="col known-guess" data-test="known-guess">
        <span class="muted small">
          <template v-if="knownGuesses.length === 1 && !knownMore">
            Looks like a <strong data-test="known-guess-name">{{ knownGuesses[0].name }}</strong> ({{ knownGuesses[0].detail }})
          </template>
          <template v-else>
            Could be one of these
            <template v-if="knownMore"> (+{{ knownMore }} more — press more keys to narrow down)</template>
          </template>
        </span>
        <TransitionGroup name="guess-card" tag="div" class="known-cards">
          <button
            v-for="guess in knownGuesses"
            :key="guess.id"
            class="known-card"
            :class="{ ready: guess.canSkip }"
            :disabled="!guess.canSkip"
            :data-test="'known-guess-' + guess.id"
            @click="confirmKnown(guess.match)"
          >
            <span class="known-thumb">
              <KeyboardView v-if="guess.picture" :layout="guess.picture.layout" :dim="guess.unpressed" :max-unit="knownGuesses.length === 1 ? 15 : 10" data-test="known-guess-picture" />
            </span>
            <strong data-test="known-guess-name">{{ guess.name }}</strong>
            <span class="muted known-detail">{{ guess.detail }}</span>
            <span v-if="guess.canSkip" class="known-action" data-test="known-guess-yes">Skip remaining keys</span>
            <span v-else-if="guess.needsOtherHalf" class="muted known-hint">Plug in other half to skip</span>
            <span v-else-if="guess.needsKeyOnEach" class="muted known-hint" data-test="known-guess-other-half">Press a key on the other half to skip</span>
            <span v-else class="muted known-hint" data-test="known-guess-unsettled">Press a few more keys…</span>
          </button>
        </TransitionGroup>
      </div>
    </Transition>

    <Transition name="rise">
      <div v-if="picture && !isSplit" class="col arrival" data-test="arrival">
        <SplitPicture :boards="picture.boards" :cable="picture.cable" :progress="cable.progress" />
        <div v-if="arrivals.length" class="row wrap centre-row">
          <button class="btn small primary" :disabled="flashing !== 'idle'" data-test="install-other" @click="installWaiting">
            {{ flashing === 'new' ? 'Installing the firmware…' : 'Install the firmware on the new board' }}
          </button>
          <span class="muted small">Afterwards it joins in here by itself.</span>
        </div>
        <p v-if="flashProblem" class="note warn small">{{ flashProblem }}</p>
      </div>
    </Transition>
    <Transition name="rise">
      <div v-if="lonelyHalf" class="note warn col" data-test="lonely-half">
        <span v-if="awayKeys !== undefined">
          <strong>The other half was unplugged.</strong> Plug it back in to carry on.
          <template v-if="awayKeys">Its {{ awayKeys }} {{ awayKeys === 1 ? 'key is' : 'keys are' }} kept.</template>
        </span>
        <span v-else>
          <strong>This is one half of a split keyboard.</strong> To set its keys up again, plug the other
          half into the computer too. It joins in here by itself.
        </span>
        <div class="row centre-row"><button class="btn small ghost" data-test="set-up-alone" @click="setUpAlone">Set this board up on its own instead</button></div>
      </div>
    </Transition>
    <Transition name="rise">
      <div v-if="cable.state === 'failed' && !isSplit" class="note warn" data-test="cable-problem">
        {{ cable.problem }} <button class="link" @click="go('connectOtherHalf')">Look again</button>, or carry on to set
        this board up on its own.
        <div v-if="desktop && isUsb && (stale(session) || (other && stale(other)))" class="row wrap centre-row">
          <button v-if="stale(session)" class="btn small primary" :disabled="flashing !== 'idle'" data-test="update-this-here" @click="updateThis">
            {{ flashing === 'this' ? 'Updating… it comes back by itself' : 'Update this board' }}
          </button>
          <button v-if="other && stale(other)" class="btn small primary" :disabled="flashing !== 'idle'" data-test="update-other-here" @click="updateOther">
            {{ flashing === 'other' ? 'Updating… it comes back by itself' : 'Update the other board' }}
          </button>
        </div>
        <p v-if="flashProblem" class="small">{{ flashProblem }}</p>
      </div>
    </Transition>

  </section>
  <section v-else class="part centre">
    <Transition name="rise">
      <div v-if="halves.some((half) => setupOf(half).collector.confused)" class="note warn">
        That looked like more than one key at the same instant. Press them one after the other.
      </div>
    </Transition>
    <Transition name="rise">
      <div v-if="stuckPins" class="note warn">
        Some pins were already connected before you pressed anything, so they are ignored. If that is not a
        stuck key, <button class="link" @click="go('chooseBoard')">mark them as protected</button>.
      </div>
    </Transition>
    <div class="knobs col">
      <template v-for="half in ordered" :key="half.id">
        <div v-for="(encoder, index) in setupOf(half).encoders" :key="contactKey(encoder.a)" class="row centre-row">
          <span class="chip">knob {{ index + 1 }}<template v-if="isSplit"> · {{ sideName(half).toLowerCase() }}</template></span>
          <span class="mono">{{ encoderLabel(boardOf(half), encoder) }}</span>
          <span v-if="pressIndex(setupOf(half), encoder) >= 0" class="muted small" data-test="knob-presses">turns and presses</span>
          <button class="btn small ghost" @click="removeKnob(half, index)">remove</button>
        </div>
      </template>
      <div v-if="findingKnob" class="note">
        <strong>Slowly turn the knob clockwise a few clicks…</strong>
        <button class="btn small ghost" @click="cancelKnob">cancel</button>
      </div>
      <div v-else-if="pressingKnob" class="note" data-test="press-knob">
        <strong>Now press the knob.</strong>
        <button class="btn small ghost" data-test="skip-press" @click="skipPress">Skip</button>
      </div>
    </div>

    <div class="under row" :class="{ single: !isSplit }">
      <span v-if="unequal" class="muted small hint" data-test="unequal">
        Left {{ unequal.left }} · right {{ unequal.right }}. Halves usually match: {{ unequal.more }} to go on the {{ unequal.on }}?
      </span>
      <span class="grow" />
      <!-- A nod to how this works: the pins light up as keys are pressed. -->
      <button class="mcu row" data-test="show-pins" @click="pins = true">
        <BoardThumb :board="boardOf(shown)" :active="[...setupOf(shown).collector.active]" :taken="takenPins" />
        <span class="muted small">{{ boardName }} · <span class="more">how it finds the keys ›</span></span>
      </button>
    </div>
  </section>
</template>

<style scoped src="./wizard.css"></style>

<style scoped>
.centre-row {
  justify-content: center;
}

.under {
  align-self: stretch;
  width: 100%;
  max-width: 760px;
  margin: 0 auto;
  align-items: center;
}

.under.single {
  max-width: 520px;
}

.under .hint {
  text-align: left;
  max-width: 260px;
}

.mcu {
  gap: 8px;
  align-items: center;
  padding: 2px 6px;
  border: none;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  opacity: 0.75;
  transition: opacity 0.2s var(--ease);
}

.mcu:hover {
  opacity: 1;
}

.mcu :deep(svg) {
  height: 34px;
  width: auto;
}

.mcu .more {
  color: var(--accent);
}

.arrival {
  gap: 8px;
  align-self: stretch;
  /* The picture is narrower than the page. */
  align-items: center;
}

/* Candidate keyboards matching the keys pressed so far, narrowing down with each press. */
.known-guess {
  gap: 8px;
  align-self: stretch;
  align-items: center;
  margin-top: 8px;
}

.known-cards {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  max-width: 100%;
}

.known-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  min-width: 156px;
  max-width: 220px;
  padding: 9px 11px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel);
  color: var(--text);
  font: inherit;
  font-size: 0.84rem;
  cursor: default;
  transition:
    border-color 0.15s,
    background 0.15s,
    transform 0.15s var(--ease),
    opacity 0.2s var(--ease);
}

.known-card.ready {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--line));
  cursor: pointer;
}

.known-card.ready:hover {
  border-color: var(--accent);
  background: var(--accent-soft);
  transform: translateY(-2px);
}

.known-card:disabled {
  opacity: 0.8;
}

.known-thumb {
  min-height: 44px;
  display: grid;
  place-items: center;
  pointer-events: none;
}

.known-detail,
.known-hint {
  font-size: 0.72rem;
}

.known-action {
  margin-top: 2px;
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--accent);
}

.guess-card-enter-active,
.guess-card-leave-active {
  transition:
    opacity 0.2s var(--ease),
    transform 0.2s var(--ease);
}

.guess-card-enter-from,
.guess-card-leave-to {
  opacity: 0;
  transform: scale(0.92);
}

.tally {
  gap: 14px;
  align-items: baseline;
  margin-top: 10px;
}

.count {
  font-size: 1.5rem;
  letter-spacing: -0.01em;
}

.count span {
  display: inline-block;
  min-width: 0.7em;
  color: var(--accent);
}

.tick-enter-active {
  transition:
    opacity 0.2s var(--ease),
    transform 0.25s cubic-bezier(0.3, 1.6, 0.5, 1);
}

.tick-leave-active {
  transition: opacity 0.06s;
}

.tick-enter-from {
  opacity: 0;
  transform: translateY(8px) scale(0.8);
}

.tick-leave-to {
  opacity: 0;
}

.hint {
  max-width: 420px;
  text-align: center;
}

.found {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 48px;
  align-self: stretch;
}

.found-key {
  position: relative;
  cursor: grab;
  touch-action: none;
  user-select: none;
}

.found-line {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.cap {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: 10px;
  background: var(--cap-top);
  border-bottom: 4px solid var(--cap);
  font-weight: 700;
}

.last .cap {
  background: var(--accent);
  color: var(--accent-ink);
  animation: bounce 0.35s var(--ease);
}

.remove {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: none;
  background: var(--danger);
  color: white;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s;
}

.found-key:hover .remove {
  opacity: 1;
}

.knobs {
  align-self: stretch;
  gap: 8px;
}

.knobs .note .btn {
  margin-left: 16px;
}

@keyframes bounce {
  0% {
    transform: scale(0.8) translateY(3px);
  }
  60% {
    transform: scale(1.12);
  }
}
</style>
