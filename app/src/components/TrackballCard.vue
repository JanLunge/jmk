<script setup lang="ts">
// The trackball of one board (one half of a split), as a section of the
// Hardware tab's "Trackballs and trackpads" card: its sensor's pins, what
// it does and how fast. It is the first trackball in the board's list of
// pointers; the others stay as they are. Every change goes to the keyboard
// at once, like the rest of the Hardware tab, and is kept by Save.
import { computed } from 'vue'
import { attempt, toast } from '../lib/app'
import { findBoard, pinLabel, wirablePins } from '../lib/boards'
import { isTrackball, MAX_POINTERS, newPointer, sensorOf, trackballWiring } from '../lib/pointers'
import type { Pin, Pointer, SpiPins } from '../lib/protocol'
import { changePointer, pinsInUse, removePointer, setPointers, type Session } from '../lib/session'
import PointerSettings from './PointerSettings.vue'

const props = defineProps<{ session: Session }>()

const info = props.session.info
const board = computed(() => findBoard(props.session.settings.meta.controller, info.mcu, info.usable_pins))
const name = (pin: Pin) => pinLabel(board.value, pin)

const pointers = computed(() => props.session.settings.pointers.map((status) => status.pointer))
/** The trackball's place in the list, or -1 without one. */
const index = computed(() => pointers.value.findIndex(isTrackball))
const status = computed(() => props.session.settings.pointers[index.value])
const config = computed(() => status.value?.pointer)
const sensor = computed(() => (config.value ? sensorOf(config.value) : null))
/** Pins the sensor can go on: those nothing else uses, and its own. */
const pins = computed(() => {
  const used = pinsInUse(props.session, Object.values(sensor.value ?? {}))
  return wirablePins(board.value, info.usable_pins).filter((pin) => !used.has(pin))
})

/** The Svalboard's trackball connector, which many RP2040 boards copy. */
const SVALBOARD_PINS: SpiPins = { sck: 26, mosi: 27, miso: 24, cs: 25 }
const WIRES: { key: keyof SpiPins; label: string }[] = [
  { key: 'sck', label: 'Clock (SCK)' },
  { key: 'mosi', label: 'Data to the sensor (MOSI)' },
  { key: 'miso', label: 'Data from the sensor (MISO)' },
  { key: 'cs', label: 'Chip select (CS)' },
]

/** What the sensor takes: the PMW3389's range, which covers the PMW3360's; the keyboard rounds to what its sensor can do. */
const range = { min: 50, max: 16000, step: 50 }
/** The slider covers what people use; higher values can still be typed. */
const SLIDER_MAX = 4000

const change = (patch: Partial<Pointer>) => config.value && attempt(() => changePointer(props.session, index.value, patch))
const changePin = (key: keyof SpiPins, pin: number) => sensor.value && change({ wiring: trackballWiring({ ...sensor.value, [key]: pin }) })
function turnOn(on: boolean) {
  if (!on) return attempt(() => removePointer(props.session, index.value))
  if (pointers.value.length >= MAX_POINTERS) return toast(`This board holds ${MAX_POINTERS} trackballs and trackpads at most.`, 'error')
  const fits = Object.values(SVALBOARD_PINS).every((pin) => pins.value.includes(pin))
  const first = pins.value.slice(0, 4)
  if (first.length < 4) return toast(`A trackball needs 4 free pins; this board has ${first.length}.`, 'error')
  const wiring = fits ? SVALBOARD_PINS : { sck: first[0], mosi: first[1], miso: first[2], cs: first[3] }
  return attempt(() => setPointers(props.session, [newPointer(trackballWiring(wiring)), ...pointers.value]))
}
const clampCpi = (cpi: number) => Math.min(range.max, Math.max(range.min, Math.round(cpi / range.step) * range.step))
</script>

<template>
  <section class="col" data-test="trackball">
    <h3>Trackball</h3>
    <label class="row check">
      <input type="checkbox" :checked="sensor !== null" data-test="trackball-on" @change="turnOn(($event.target as HTMLInputElement).checked)" />
      This {{ session.split.connected || session.settings.hardware.split !== 'None' ? 'half' : 'keyboard' }} has a trackball (PixArt PMW3360 or PMW3389)
    </label>

    <template v-if="sensor && config">
      <p data-test="trackball-found" :class="status?.found ? '' : 'note'">
        <template v-if="status?.found">
          <strong>Sensor found.</strong>
          Roll the ball to try it.
        </template>
        <template v-else>
          <strong>No sensor answers on these pins.</strong>
          Check the four pins below; the keyboard keeps trying every second.
        </template>
      </p>

      <PointerSettings :pointer="config" id="trackball" move-up="roll the ball up" @change="change">
        <label class="field">
          Sensitivity: {{ config.cpi }} counts per inch
          <input type="range" :min="range.min" :max="SLIDER_MAX" :step="range.step" :value="Math.min(config.cpi, SLIDER_MAX)" data-test="trackball-cpi" @change="change({ cpi: clampCpi(Number(($event.target as HTMLInputElement).value)) })" />
        </label>
        <p class="muted small">Higher moves the pointer further for the same roll. 800 to 1600 suits most people.</p>
      </PointerSettings>

      <details class="pins">
        <summary>Sensor pins</summary>
        <div class="grid">
          <label v-for="wire in WIRES" :key="wire.key" class="field">
            {{ wire.label }}
            <select class="input" :value="sensor[wire.key]" :data-test="'trackball-pin-' + wire.key" @change="changePin(wire.key, Number(($event.target as HTMLSelectElement).value))">
              <option v-for="pin in pins" :key="pin" :value="pin">{{ name(pin) }}</option>
            </select>
          </label>
        </div>
        <p class="muted small">The Svalboard's trackball uses GP26, GP27, GP24 and GP25, in this order.</p>
      </details>
    </template>
  </section>
</template>

<style scoped>
.small {
  font-size: 0.85rem;
}

input[type='range'] {
  accent-color: var(--accent);
}

.pins .grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 10px;
  margin-top: 10px;
}
</style>
