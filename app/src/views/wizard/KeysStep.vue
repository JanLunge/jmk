<script setup lang="ts">
// Pressing every key once, on one board or on both halves.
import BoardThumb from '../../components/BoardThumb.vue'
import SplitPicture from '../../components/SplitPicture.vue'
import { pinLabel } from '../../lib/boards'
import { desktop } from '../../lib/desktop'
import type { KeySignature } from '../../lib/infer'
import type { Pin } from '../../lib/protocol'
import type { Session } from '../../lib/session'
import { useWizard } from './useWizard'

const { session, go, boardOf, boardName, isUsb, stale, other, intended, cable, halves, isSplit, lonelyHalf, setUpAlone, flashing, flashProblem, updateThis, updateOther, arrivals, installWaiting, picture, setupOf, keyTotal, findingKnob, bump, firstId, ordered, shown, sideName, awayKeys, unequal, cancelKnob, pins, takenPins, stuckPins } = useWizard()

function describeKey(half: Session, key: KeySignature): string {
  const name = (pin: Pin) => pinLabel(boardOf(half), pin)
  if (key.kind === 'ground') return `${name(key.pin)} to ground`
  if (key.kind === 'supply') return `${name(key.pin)} to supply`
  return `${name(key.driven)} ↔ ${name(key.sensed)}${key.diode ? ' with diode' : ''}`
}
</script>

<template>
  <section class="page centre">
    <h1 data-test="keys-heading">{{ intended && !firstId ? 'Press any key under your left hand.' : 'Press every key once.' }}</h1>
    <p v-if="!keyTotal" class="muted lead">
      <template v-if="intended">That tells the app which half is the left one. Then every key once, in any order.</template>
      <template v-else>Any order. The app works out the wiring from it.</template>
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

    <div class="halves" :class="{ single: !isSplit }">
      <div v-for="(half, index) in ordered" :key="half.id" class="half col" :class="{ live: isSplit && shown === half && keyTotal > 0 }" :data-test="'found-' + (index + 1)">
        <div v-if="isSplit" class="row half-name">
          <span class="chip" :class="{ accent: shown === half && keyTotal > 0 }">{{ firstId ? sideName(half) : index ? 'the other half' : 'one half' }}</span>
          <span class="muted small">
            <template v-if="setupOf(half).collector.keys.length">{{ setupOf(half).collector.keys.length }} keys</template>
            <template v-else>no key pressed on this half yet</template>
          </span>
        </div>
        <div class="found" :data-test="half === session ? 'found' : 'found-other'">
          <TransitionGroup name="pop">
            <div
              v-for="(key, n) in setupOf(half).collector.keys"
              :key="describeKey(half, key)"
              class="found-key"
              :class="{ last: shown === half && setupOf(half).collector.last === n }"
              :title="describeKey(half, key)"
            >
              <span :key="shown === half && setupOf(half).collector.last === n ? bump : 0" class="cap">{{ n + 1 }}</span>
              <button class="remove" title="Not a key" @click="setupOf(half).collector.remove(n)">×</button>
            </div>
          </TransitionGroup>
        </div>
      </div>
    </div>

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
        <span class="col">
          <strong>{{ boardName }}</strong>
          <span class="muted small">
            <template v-if="setupOf(shown).collector.last !== undefined">
              {{ describeKey(shown, setupOf(shown).collector.keys[setupOf(shown).collector.last!]) }}
            </template>
            <template v-else>its pins light up as you press</template>
          </span>
          <span class="more small">show the pins ›</span>
        </span>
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
  gap: 10px;
  align-items: center;
  padding: 6px 12px 6px 8px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.mcu:hover {
  border-color: var(--muted);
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
  flex-wrap: wrap;
  gap: 8px;
  min-height: 48px;
  align-self: stretch;
  align-items: center;
}

.found-key {
  position: relative;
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
