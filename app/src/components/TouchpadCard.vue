<script setup lang="ts">
// The trackpads of one board (one half of a split), as a section of the
// Hardware tab's "Trackballs and trackpads" card: Cirque Pinnacle modules on
// I2C. The keyboard finds them on its free pins (Look for trackpads); each one
// found is added with the usual settings, which can be changed here. Every
// change goes to the keyboard at once, like the rest of the Hardware tab, and
// is kept by Save.
import { computed, ref } from 'vue'
import { attempt, toast } from '../lib/app'
import { findBoard, pinLabel } from '../lib/boards'
import { i2cPins, isTrackpad } from '../lib/pointers'
import type { Pin, Pointer } from '../lib/protocol'
import { addFoundTrackpads, changePointer, removePointer, type Session } from '../lib/session'
import PointerSettings from './PointerSettings.vue'
import TouchSettings from './TouchSettings.vue'

const props = defineProps<{ session: Session }>()

const info = props.session.info
const board = computed(() => findBoard(props.session.meta.controller, info.mcu, info.usable_pins))
const name = (pin: Pin) => pinLabel(board.value, pin)
const part = computed(() => (props.session.split.connected || props.session.hardware.split !== 'None' ? 'half' : 'keyboard'))

/** The trackpads, with their places in the board's list of pointers. */
const pads = computed(() =>
  props.session.pointers.flatMap((status, index) => (isTrackpad(status.pointer) ? [{ index, pointer: status.pointer, found: status.found }] : [])),
)
const pinsOf = (pointer: Pointer) => i2cPins(pointer)

const searching = ref(false)
async function look() {
  searching.value = true
  const added = await attempt(() => addFoundTrackpads(props.session))
  searching.value = false
  if (added === undefined) return
  if (added === null) toast(`This ${part.value} cannot look for trackpads yet: its chip has no rule for which pins can carry I2C.`, 'error')
  else if (added) toast(added === 1 ? 'Found a trackpad.' : `Found ${added} trackpads.`)
  else toast(`No new trackpad found on the free pins of this ${part.value}.`)
}

const change = (index: number, patch: Partial<Pointer>) => attempt(() => changePointer(props.session, index, patch))
const remove = (index: number) => attempt(() => removePointer(props.session, index))
</script>

<template>
  <section class="col" data-test="trackpads">
    <h3>Trackpads</h3>
    <p class="muted">
      Cirque trackpads (GlidePoint modules) connect with two wires, SDA and SCL. The keyboard finds them by itself
      on pins nothing else uses; connect one, then look for it.
    </p>
    <div class="row">
      <button class="btn" :disabled="searching" data-test="trackpads-look" @click="look">{{ searching ? 'Looking…' : 'Look for trackpads' }}</button>
    </div>

    <p v-if="!pads.length" class="muted small" data-test="trackpads-none">This {{ part }} has no trackpad set up.</p>

    <section v-for="(pad, at) in pads" :key="pad.index" class="col pad" :data-test="'trackpad-' + at">
      <h4>Trackpad {{ pads.length > 1 ? at + 1 : '' }}</h4>
      <p :class="pad.found ? '' : 'note'" :data-test="'trackpad-' + at + '-found'">
        <template v-if="pad.found"><strong>Trackpad answers.</strong> Slide a finger on it to try it.</template>
        <template v-else>
          <strong>No trackpad answers on these pins.</strong>
          Check its wires; the keyboard keeps trying every second.
        </template>
      </p>
      <p class="muted small">On {{ name(pinsOf(pad.pointer)!.sda) }} (SDA) and {{ name(pinsOf(pad.pointer)!.scl) }} (SCL).</p>

      <PointerSettings :pointer="pad.pointer" :id="'trackpad-' + at" move-up="slide a finger up" @change="change(pad.index, $event)" />
      <TouchSettings :pointer="pad.pointer" :id="'trackpad-' + at" @change="change(pad.index, $event)" />

      <div class="row">
        <button class="btn" :data-test="'trackpad-' + at + '-remove'" @click="remove(pad.index)">Remove this trackpad</button>
      </div>
    </section>
  </section>
</template>

<style scoped>
.small {
  font-size: 0.85rem;
}

.pad {
  border-top: 1px solid var(--line);
  padding-top: 10px;
}

.pad h4 {
  margin: 0;
}
</style>
