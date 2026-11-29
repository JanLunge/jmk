<script setup lang="ts">
// The trackball of one board (one half of a split): its sensor's pins, what
// it does and how fast. Every change goes to the keyboard at once, like the
// rest of the Hardware tab, and is kept by Save.
import { computed } from 'vue'
import { attempt, toast } from '../lib/app'
import { findBoard, pinLabel, wirablePins } from '../lib/boards'
import type { Pin, PointingConfig, SensorWiring } from '../lib/protocol'
import { pinsInUse, setPointing, type Session } from '../lib/session'

const props = defineProps<{ session: Session }>()

const info = props.session.info
const board = computed(() => findBoard(props.session.meta.controller, info.mcu, info.usable_pins))
const name = (pin: Pin) => pinLabel(board.value, pin)

const status = computed(() => props.session.pointing)
const config = computed(() => status.value?.config)
const sensor = computed(() => config.value?.sensor ?? null)
/** Pins the sensor can go on: those nothing else uses, and its own. */
const pins = computed(() => {
  const used = pinsInUse(props.session)
  Object.values(sensor.value ?? {}).forEach((pin) => used.delete(pin))
  return wirablePins(board.value, info.usable_pins).filter((pin) => !used.has(pin))
})

/** The Svalboard's trackball connector, which many RP2040 boards copy. */
const SVALBOARD_PINS: SensorWiring = { sck: 26, mosi: 27, miso: 24, cs: 25 }
const WIRES: { key: keyof SensorWiring; label: string }[] = [
  { key: 'sck', label: 'Clock (SCK)' },
  { key: 'mosi', label: 'Data to the sensor (MOSI)' },
  { key: 'miso', label: 'Data from the sensor (MISO)' },
  { key: 'cs', label: 'Chip select (CS)' },
]

/** What the sensor takes, by model; before one answers, the PMW3389's range. */
const range = computed(() => (status.value?.found === 'Pmw3360' ? { min: 100, max: 12000, step: 100 } : { min: 50, max: 16000, step: 50 }))
/** The slider covers what people use; higher values can still be typed. */
const SLIDER_MAX = 4000

const change = (patch: Partial<PointingConfig>) => {
  if (!config.value) return
  return attempt(() => setPointing(props.session, { ...config.value!, ...patch }))
}
const changePin = (key: keyof SensorWiring, pin: number) => sensor.value && change({ sensor: { ...sensor.value, [key]: pin } })
function turnOn(on: boolean) {
  if (!on) return change({ sensor: null })
  const fits = Object.values(SVALBOARD_PINS).every((pin) => pins.value.includes(pin))
  const first = pins.value.slice(0, 4)
  if (first.length < 4) return toast(`A trackball needs 4 free pins; this board has ${first.length}.`, 'error')
  const wiring = fits ? SVALBOARD_PINS : { sck: first[0], mosi: first[1], miso: first[2], cs: first[3] }
  return change({ sensor: wiring })
}
const clampCpi = (cpi: number) => Math.min(range.value.max, Math.max(range.value.min, Math.round(cpi / range.value.step) * range.value.step))
</script>

<template>
  <div v-if="config" class="card col" data-test="trackball">
    <h2>Trackball</h2>
    <label class="row check">
      <input type="checkbox" :checked="sensor !== null" data-test="trackball-on" @change="turnOn(($event.target as HTMLInputElement).checked)" />
      This {{ session.split.connected || session.hardware.split !== 'None' ? 'half' : 'keyboard' }} has a trackball (PixArt PMW3360 or PMW3389)
    </label>

    <template v-if="sensor">
      <p data-test="trackball-found" :class="status?.found ? '' : 'note'">
        <template v-if="status?.found">
          <strong>{{ status.found === 'Pmw3389' ? 'PMW3389' : 'PMW3360' }} found.</strong>
          Roll the ball to try it.
        </template>
        <template v-else>
          <strong>No sensor answers on these pins.</strong>
          Check the four pins below; the keyboard keeps trying every second.
        </template>
      </p>

      <div class="row wrap roles">
        <label class="row check">
          <input type="radio" name="ball-role" :checked="!config.scroll" data-test="trackball-pointer" @change="change({ scroll: false })" />
          Moves the pointer
        </label>
        <label class="row check">
          <input type="radio" name="ball-role" :checked="config.scroll" data-test="trackball-scroll" @change="change({ scroll: true })" />
          Scrolls
        </label>
      </div>
      <p class="muted small">
        On a split keyboard with a ball on each half, set one to each. A trackball key can swap them while you
        work.
      </p>

      <label class="field">
        Sensitivity: {{ config.cpi }} counts per inch
        <input type="range" :min="range.min" :max="SLIDER_MAX" :step="range.step" :value="Math.min(config.cpi, SLIDER_MAX)" data-test="trackball-cpi" @change="change({ cpi: clampCpi(Number(($event.target as HTMLInputElement).value)) })" />
      </label>
      <p class="muted small">Higher moves the pointer further for the same roll. 800 to 1600 suits most people.</p>

      <label v-if="config.scroll" class="field">
        Scrolling: one wheel notch for every {{ config.scroll_counts }} counts
        <input type="range" min="10" max="255" step="5" :value="config.scroll_counts" data-test="trackball-scroll-counts" @change="change({ scroll_counts: Number(($event.target as HTMLInputElement).value) })" />
      </label>
      <p v-if="config.scroll" class="muted small">Higher scrolls slower. Scrolling keeps to one axis at a time until the trackball key for it switches to free scrolling.</p>

      <div class="row wrap">
        <label class="row check"><input type="checkbox" :checked="config.swap_xy" data-test="trackball-swap" @change="change({ swap_xy: ($event.target as HTMLInputElement).checked })" />Swap up/down and left/right</label>
        <label class="row check"><input type="checkbox" :checked="config.invert_x" data-test="trackball-invert-x" @change="change({ invert_x: ($event.target as HTMLInputElement).checked })" />Reverse left and right</label>
        <label class="row check"><input type="checkbox" :checked="config.invert_y" data-test="trackball-invert-y" @change="change({ invert_y: ($event.target as HTMLInputElement).checked })" />Reverse up and down</label>
      </div>
      <p class="muted small">If the pointer goes the wrong way, roll the ball up and fix up/down first, then left/right.</p>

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
  </div>
</template>

<style scoped>
.small {
  font-size: 0.85rem;
}

.wrap {
  flex-wrap: wrap;
}

.roles {
  gap: 18px;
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
