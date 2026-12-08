<script setup lang="ts">
// Pressing every key once, on one board or on both halves: what is said above
// the keys (`head`) and below them (`tail`). The keys themselves are on the
// stage between the two (KeyStage.vue).
import { computed } from 'vue'
import BoardThumb from '../../components/BoardThumb.vue'
import KeyboardView from '../../components/KeyboardView.vue'
import SplitPicture from '../../components/SplitPicture.vue'
import { pinLabel } from '../../lib/boards'
import { desktop } from '../../lib/desktop'
import { useWizard } from './useWizard'

defineProps<{ part: 'head' | 'tail' }>()

const { session, go, boardOf, boardName, isUsb, stale, other, intended, cable, halves, isSplit, lonelyHalf, setUpAlone, flashing, flashProblem, updateThis, updateOther, arrivals, installWaiting, picture, setupOf, keyTotal, findingKnob, firstId, ordered, shown, sideName, awayKeys, unequal, cancelKnob, pins, takenPins, stuckPins, knownGuess, confirmKnown, confirmedKnown, mayHaveKnobs, findKnob } = useWizard()

/** The keys of the guessed keyboard not pressed yet, drawn faint. */
const unpressed = computed(() => {
  const picture = knownGuess.value?.picture
  return picture ? [...picture.layout.keys()].filter((pos) => !picture.lit.includes(pos)) : []
})
</script>

<template>
  <section v-if="part === 'head'" class="part centre">
    <h1 data-test="keys-heading">{{ intended && !firstId ? 'Press any key under your left hand.' : 'Press every key once.' }}</h1>
    <p v-if="!keyTotal" class="muted lead">
      <template v-if="intended">That tells the app which half is the left one. Then every key once: row by row from the top, each row from left to right.</template>
      <template v-else>Row by row from the top, each row from left to right. The app works out the rest.</template>
    </p>
    <span v-if="intended && !keyTotal" class="muted small" data-test="experimental">Split keyboards are experimental.</span>

    <div class="tally row">
      <strong class="count" data-test="count">
        <Transition name="tick" mode="out-in"><span :key="keyTotal">{{ keyTotal }}</span></Transition>
        {{ keyTotal === 1 ? 'key' : 'keys' }}
      </strong>
      <span v-if="!keyTotal" class="waiting">Waiting for the first key…</span>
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
      <div v-else-if="knownGuess && !confirmedKnown" class="col known-guess" data-test="known-guess">
        <span class="muted small">
          Looks like a <strong data-test="known-guess-name">{{ knownGuess.name }}</strong>
          <template v-if="knownGuess.alike.length"> or a {{ knownGuess.alike.join(' or a ') }}</template>
        </span>
        <KeyboardView v-if="knownGuess.picture" :layout="knownGuess.picture.layout" :dim="unpressed" :max-unit="16" data-test="known-guess-picture" />
        <button v-if="knownGuess.match.settled" class="btn small primary" data-test="known-guess-yes" @click="confirmKnown">
          It is a {{ knownGuess.name }}: skip the other keys
        </button>
        <span v-else class="muted small" data-test="known-guess-unsettled">A few more keys tell which controller is in it.</span>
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
        {{ cable.problem }} <button class="link" @click="go('shape')">Look again</button>, or carry on to set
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
        stuck key, <button class="link" @click="go('board')">mark them as protected</button>.
      </div>
    </Transition>
    <div class="knobs col">
      <template v-for="half in ordered" :key="half.id">
        <div v-for="(encoder, index) in setupOf(half).encoders" :key="encoder.a" class="row centre-row">
          <span class="chip">knob {{ index + 1 }}<template v-if="isSplit"> · {{ sideName(half).toLowerCase() }}</template></span>
          <span class="mono">{{ pinLabel(boardOf(half), encoder.a) }} + {{ pinLabel(boardOf(half), encoder.b) }}</span>
          <button class="btn small ghost" @click="setupOf(half).encoders.splice(index, 1)">remove</button>
        </div>
      </template>
      <div v-if="findingKnob" class="note">
        <strong>Turn the knob a few clicks back and forth…</strong>
        <button class="btn small ghost" @click="cancelKnob">cancel</button>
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

/* The keyboard it looks like so far, small: the keys pressed stand out from the rest. */
.known-guess {
  gap: 6px;
  align-self: stretch;
  align-items: center;
  margin-top: 8px;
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

@keyframes bounce {
  0% {
    transform: scale(0.8) translateY(3px);
  }
  60% {
    transform: scale(1.12);
  }
}
</style>
