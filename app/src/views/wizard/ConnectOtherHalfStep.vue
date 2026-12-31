<script setup lang="ts">
// One piece or two halves: the other half, its firmware, and how the halves talk.
import BoardDiagram from '../../components/BoardDiagram.vue'
import { pinLabel } from '../../lib/boards'
import { desktop } from '../../lib/desktop'
import { bootDrives } from '../../lib/firmware'
import { useWizard } from './wizardContext'

const { session, info, board, nameOf, isUsb, canSplit, stale, cableOf, radioOf, isFresh, others, otherId, other, second, cable, isSplit, setUpAlone, findCable, flashing, flashProblem, updateThis, updateOther, installNew, bothReady, radioBoth, joinByRadio, mainId, setMain, roles } = useWizard()
</script>

<template>
  <section class="page two">
    <div class="col text">
      <span class="chip accent">Split keyboard</span>
      <h1>Two halves, set up together.</h1>
      <p v-if="radioBoth" class="muted" data-test="radio-intro">
        Both boards have a radio, so the halves can do without a cable: they talk by Bluetooth. Give each its
        own USB cable to the computer for the setup, and then you press the keys of both halves on one page.
        Afterwards the main half is the one computers connect to by Bluetooth.
      </p>
      <p v-else class="muted">
        Join the halves with their cable and give each its own USB cable to the computer. The app finds the
        cable by itself, and then you press the keys of both halves on one page. Afterwards either half can
        be the one plugged into the computer.
      </p>
      <ol class="guide" data-test="split-guide">
        <li class="done">
          <span class="mark" />
          <div class="col">
            <strong>This board is connected</strong>
            <span class="muted small">{{ nameOf(session) }}, firmware {{ info.firmware.join('.') }}</span>
            <div v-if="stale(session)" class="note col" :class="{ warn: !canSplit(session) }" data-test="this-old">
              <span v-if="!canSplit(session)">Its firmware is from before halves could share the work.</span>
              <span v-else>This app carries newer firmware. A cable with a single data wire needs it.</span>
              <div v-if="desktop && isUsb" class="row wrap">
                <button class="btn small primary" :disabled="flashing !== 'idle'" data-test="update-this" @click="updateThis">
                  {{ flashing === 'this' ? 'Updating… it comes back by itself' : 'Update this board' }}
                </button>
              </div>
              <span v-else class="small">Update it under Hardware first.</span>
            </div>
          </div>
        </li>

        <li :class="other ? 'done' : 'now'" data-test="guide-other">
          <span class="mark" />
          <div class="col">
            <template v-if="other">
              <strong>The other half is connected</strong>
              <span class="muted small">{{ nameOf(other) }}, firmware {{ other.info.firmware.join('.') }}</span>
              <label v-if="others.length > 1 && !isSplit" class="field small">
                Several keyboards are open. Which one is the other half?
                <select v-model="otherId" class="input" data-test="cable-other">
                  <option v-for="s in others" :key="s.id" :value="s.id">{{ nameOf(s) }}</option>
                </select>
              </label>
              <div v-if="stale(other)" class="note col" :class="{ warn: !canSplit(other) }" data-test="other-old">
                <span v-if="!canSplit(other)">Its firmware is from before halves could share the work.</span>
                <span v-else>This app carries newer firmware. A cable with a single data wire needs it.</span>
                <div v-if="desktop && isUsb" class="row wrap">
                  <button class="btn small primary" :disabled="flashing !== 'idle'" data-test="update-other" @click="updateOther">
                    {{ flashing === 'other' ? 'Updating… it comes back by itself' : 'Update the other half' }}
                  </button>
                </div>
                <span v-else class="small">Update it under its Hardware tab first.</span>
              </div>
            </template>
            <template v-else>
              <strong>Plug in the other half too</strong>
              <span class="muted small">
                It appears here by itself; there is nothing to click. Join the halves with their cable
                before either has power: plugging that cable in shorts its contacts on the way.
              </span>
              <span class="waiting small" data-test="other-waiting">Waiting for the other half…</span>
              <div v-for="drive in bootDrives" :key="drive.path" class="note col" data-test="boot-drive">
                <span><strong>A board in update mode is attached</strong> ({{ drive.model }}). It has no JMK firmware running yet.</span>
                <div class="row wrap">
                  <button class="btn small primary" :disabled="flashing !== 'idle'" data-test="install-new" @click="installNew(drive)">
                    {{ flashing === 'new' ? 'Copying the firmware…' : 'Install JMK on it' }}
                  </button>
                </div>
              </div>
              <span v-if="!bootDrives.length" class="muted small">
                <template v-if="desktop">
                  Is it a new board without JMK? Hold its BOOT (or BOOTSEL) button while plugging in its USB
                  cable, then let go. It is offered here for installing. Joined to this half by their cable it
                  has power already, and the button counts only at a start: hold BOOT and tap RESET instead.
                  Use a USB cable that carries data;
                  many carry power only. Boards with a single button (the 0xCB Helios, for one) work
                  differently: plug the board in, hold the button for a full second, let go.
                </template>
                <template v-else>
                  Is it a new board without JMK? Hold its BOOT button while plugging it in and copy the JMK
                  firmware file onto the drive that appears. The desktop app does this for you.
                </template>
              </span>
            </template>
            <p v-if="flashProblem" class="note warn small" data-test="flash-problem">{{ flashProblem }}</p>
          </div>
        </li>

        <li :class="isSplit ? 'done' : other ? 'now' : ''" data-test="guide-cable">
          <span class="mark" />
          <div class="col">
            <strong>
              {{
                isSplit && radioOf(session)
                  ? 'The halves talk by Bluetooth'
                  : isSplit
                    ? 'The cable between the halves is found'
                    : radioBoth
                      ? 'Link the halves'
                      : 'Find the cable between the halves'
              }}
            </strong>
            <div v-if="isSplit && radioOf(session)" class="col" data-test="radio-linked">
              <span class="muted small">
                Computers connect to the main half by Bluetooth, and it passes on the other half's keys. Either half
                can still type over USB. You can swap them later under Hardware.
              </span>
              <div class="col main-choice" data-test="main-half">
                <label class="row">
                  <input type="radio" name="main-half" :checked="mainId === session.id" data-test="main-this" @change="setMain(session)" />
                  {{ nameOf(session) }} is the main half
                </label>
                <label v-if="second" class="row">
                  <input type="radio" name="main-half" :checked="mainId === second.id" data-test="main-other" @change="setMain(second)" />
                  {{ nameOf(second) }} is the main half
                </label>
              </div>
            </div>
            <div v-else-if="cable.state === 'searching'" class="col" data-test="cable-searching">
              <span class="muted small">Looking at every pin… neither half types for a few seconds.</span>
              <progress :value="cable.progress" max="1" />
            </div>
            <span v-else-if="isSplit && cableOf(session)" class="muted small" data-test="cable-found">
              <template v-if="cableOf(session)!.tx === cableOf(session)!.rx">
                The cable has one data wire, on {{ pinLabel(board, cableOf(session)!.tx) }}. The halves take turns on it.
              </template>
              <template v-else>
                This half sends on {{ pinLabel(board, cableOf(session)!.tx) }} and receives on
                {{ pinLabel(board, cableOf(session)!.rx) }}. The other half is set to match.
              </template>
            </span>
            <template v-else>
              <span v-if="!other" class="muted small" data-test="cable-need-both">
                Done by itself once both halves are here. You do not need to know which pins the cable is on.
              </span>
              <span v-else-if="!bothReady" class="muted small">Needs current firmware on both halves; see above.</span>
              <div v-else-if="radioBoth" class="row wrap">
                <button class="btn small primary" data-test="link-radio" @click="joinByRadio">Link them by Bluetooth</button>
                <button class="btn small ghost" data-test="find-cable" @click="findCable()">They have a cable</button>
              </div>
              <div v-else class="row wrap">
                <button class="btn small primary" data-test="find-cable" @click="findCable()">
                  Find the cable to {{ nameOf(other) }}
                </button>
                <span class="muted small">That keyboard cannot type for a few seconds while this runs.</span>
              </div>
              <p v-if="cable.state === 'failed'" class="note warn small" data-test="cable-problem">{{ cable.problem }}</p>
            </template>
          </div>
        </li>
      </ol>
      <div v-if="cable.state !== 'searching'" class="row wrap">
        <button v-if="isSplit && other && isFresh(other) && !radioOf(session)" class="btn small ghost" data-test="find-cable-again" @click="findCable()">Look for the cable again</button>
        <button v-if="isSplit || session.settings.hardware.split !== 'None'" class="btn small ghost" data-test="set-up-alone" @click="setUpAlone">
          Set this board up on its own instead
        </button>
      </div>
    </div>
    <BoardDiagram :board="board" :roles="roles" />
  </section>
</template>

<style scoped src="./wizard.css"></style>

<style scoped>
progress {
  width: 100%;
  accent-color: var(--signal);
}

.guide {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.guide li {
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}

.guide .col {
  gap: 6px;
}

.mark {
  width: 22px;
  height: 22px;
  margin-top: 1px;
  border-radius: 50%;
  border: 2px solid var(--line);
  display: grid;
  place-items: center;
  font-size: 13px;
  font-weight: 700;
}

.guide li.now .mark {
  border-color: var(--accent);
  box-shadow: 0 0 0 4px var(--accent-soft);
}

.guide li.done .mark {
  border-color: var(--signal);
  background: var(--signal);
  color: #06201d;
}

.guide li.done .mark::after {
  content: '✓';
}

.guide li:not(.done):not(.now) > .col {
  opacity: 0.6;
}

.main-choice {
  gap: 4px;
  margin-top: 6px;
}

.main-choice label {
  gap: 8px;
  align-items: center;
}
</style>
