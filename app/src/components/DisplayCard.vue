<script setup lang="ts">
// The OLED display of one board (one half of a split), as a card of the
// Hardware tab: where it is wired, what kind it is, and which widgets it
// shows, how it looks (brightness, the size of the layer's name) and when it
// dims and goes dark, with a preview drawn by the firmware's own code (display.ts). The
// keyboard finds a display by itself on its free pins (Look for a display);
// pins can also be chosen by hand. Every change goes to the keyboard at once,
// like the rest of the Hardware tab, and is kept by Save.
import { computed, onBeforeUnmount, ref } from 'vue'
import { attempt, toast } from '../lib/app'
import { findBoard, pinLabel, wirablePins } from '../lib/boards'
import { AFTER_CHOICES, afterLabel, clockPins, dataPins, DISPLAY_ADDRESSES, displayI2c, displayPins, drawDisplay, isBus, virtualDisplay, layerNames, MAX_DISPLAY_NAME, newDisplay, WIDGETS, type Screen } from '../lib/display'
import { isTrackpad, pointerPins } from '../lib/pointers'
import type { DisplayConfig, DisplayLook, Pin } from '../lib/protocol'
import { addFoundDisplay, canStyleDisplay, pinsInUse, role, setDisplay, setDisplayLook, type Session } from '../lib/session'
import { VirtualTransport } from '../lib/transport'

const props = defineProps<{ session: Session }>()

const info = props.session.info
const board = computed(() => findBoard(props.session.meta.controller, info.mcu, info.usable_pins))
const name = (pin: Pin) => pinLabel(board.value, pin)
const part = computed(() => (props.session.split.connected || props.session.hardware.split !== 'None' ? 'half' : 'keyboard'))

const config = computed(() => props.session.display.config)
/** Its two pins; the firmware drives a display on I2C only. */
const i2c = computed(() => (config.value ? displayI2c(config.value) : null))
const found = computed(() => props.session.display.found)

/** Pins the display can go on: free ones, a trackpad's (they share the bus), and its own. */
const pins = computed(() => {
  const own = config.value ? displayPins(config.value) : []
  const pads = props.session.pointers.filter((status) => isTrackpad(status.pointer)).flatMap((status) => pointerPins(status.pointer))
  const used = pinsInUse(props.session, [...own, ...pads])
  return wirablePins(board.value, info.usable_pins).filter((pin) => !used.has(pin))
})
const sdaChoices = computed(() => dataPins(pins.value).filter((sda) => clockPins(pins.value, sda).length))
const sclChoices = computed(() => (i2c.value ? clockPins(pins.value, i2c.value.sda) : []))

const change = (patch: Partial<DisplayConfig>) => config.value && attempt(() => setDisplay(props.session, { ...config.value!, ...patch }))
/** A new data pin keeps the clock pin if the two still make a bus, and takes the nearest one that does otherwise. */
function changeSda(sda: Pin) {
  const scl = i2c.value && isBus(sda, i2c.value.scl) ? i2c.value.scl : clockPins(pins.value, sda)[0]
  if (scl === undefined) return toast(`${name(sda)} has no free pin beside it for the clock.`, 'error')
  return change({ bus: { I2c: { sda, scl } } })
}

const searching = ref(false)
async function look() {
  searching.value = true
  const added = await attempt(() => addFoundDisplay(props.session))
  searching.value = false
  if (added === undefined) return
  if (added === null) toast(`This ${part.value} cannot look for a display.`, 'error')
  else if (added) toast('Found a display.')
  else toast(`No display found on the free pins of this ${part.value}. Choose its pins by hand if it is there.`)
}
function byHand() {
  const sda = sdaChoices.value[0]
  if (sda === undefined) return toast(`This ${part.value} has no two free pins that can carry I2C.`, 'error')
  return attempt(() => setDisplay(props.session, newDisplay(sda, clockPins(pins.value, sda)[0])))
}
const remove = () => attempt(() => setDisplay(props.session, null))

const hasWidget = (bit: number) => !!config.value && (config.value.widgets & bit) !== 0
const toggleWidget = (bit: number, on: boolean) => config.value && change({ widgets: on ? config.value.widgets | bit : config.value.widgets & ~bit })

const styled = computed(() => canStyleDisplay(props.session))
const appearance = computed(() => props.session.displayLook)
const changeLook = (patch: Partial<DisplayLook>) => attempt(() => setDisplayLook(props.session, { ...appearance.value, ...patch }))
const TEXT_SIZES = [
  { size: 1, name: 'Small' },
  { size: 2, name: 'Medium' },
  { size: 3, name: 'Large' },
]
/** Brightness as the slider shows it while it is dragged; it goes to the keyboard when let go. */
const brightness = ref<number | null>(null)
const percent = (level: number) => Math.round((level / 255) * 100)
/** Waits offered, with the one set if it is not among them. */
const afterChoices = (now: number) => [...new Set([...AFTER_CHOICES, now])].sort((a, b) => a - b)
const afterText = (seconds: number, never: string) => (seconds ? `after ${afterLabel(seconds)}` : never)

const layerCount = computed(() => Math.max(1, props.session.layers.length))
const nameOf = (layer: number) => config.value?.layer_names[layer] ?? ''
/**
 * Names being typed, until they go to the keyboard. The preview redraws ten
 * times a second on a virtual keyboard, and a redraw puts a bound value back
 * into its field, so a field shows its draft rather than the kept name.
 */
const drafts = ref<Record<number, string>>({})
function rename(layer: number, given: string) {
  delete drafts.value[layer]
  if (!config.value) return
  const names = [...Array(layerCount.value).keys()].map((index) => (index === layer ? given : nameOf(index)))
  const fitted = layerNames(names)
  if (JSON.stringify(fitted) !== JSON.stringify(config.value.layer_names)) change({ layer_names: fitted })
}

/** What the keyboard shows now, as far as the app knows: the active layer, and on a split which half and whether the other is there. */
const screen = computed<Screen>(() => {
  const split = role(props.session)
  return {
    on: true,
    brightness: appearance.value.brightness,
    text_size: appearance.value.text_size,
    layer: 31 - Math.clz32(props.session.activeLayers || 1),
    mods: 0,
    caps_lock: false,
    half: split === 'single' ? null : { first: split === 'first', connected: props.session.split.connected },
  }
})
/** A virtual keyboard's display as it is now, read ten times a second: held modifiers and Caps Lock show too. */
const live = ref<boolean[][] | null>(null)
const transport = props.session.transport
if (transport instanceof VirtualTransport) {
  const timer = setInterval(() => {
    try {
      const shown = virtualDisplay(transport.id)
      if (JSON.stringify(shown) !== JSON.stringify(live.value)) live.value = shown
    } catch {
      live.value = null
    }
  }, 100)
  onBeforeUnmount(() => clearInterval(timer))
}
const rows = computed(() => {
  if (!config.value) return []
  if (live.value && live.value.length === config.value.height) return live.value
  try {
    return drawDisplay(config.value, screen.value)
  } catch {
    return []
  }
})
/** The lit pixels as one path of 1-by-1 squares, a run of lit pixels in a row being one rectangle. */
const lit = computed(() =>
  rows.value
    .flatMap((row, y) => {
      const runs: string[] = []
      for (let x = 0; x < row.length; x++) {
        if (!row[x]) continue
        const start = x
        while (row[x + 1]) x++
        runs.push(`M${start} ${y}h${x - start + 1}v1h-${x - start + 1}z`)
      }
      return runs
    })
    .join(''),
)
</script>

<template>
  <div class="card col" data-test="display">
    <h2>Display</h2>
    <p class="muted">
      Small OLED screens (SSD1306 or SH1106, 128 pixels wide), as on the Corne, Lily58 or Sofle, connect with two wires,
      SDA and SCL. The keyboard draws the layer, the modifiers and more on it by itself.
    </p>

    <template v-if="!config">
      <p class="muted small" data-test="display-none">This {{ part }} has no display set up.</p>
      <div class="row">
        <button class="btn" :disabled="searching" data-test="display-look" @click="look">{{ searching ? 'Looking…' : 'Look for a display' }}</button>
        <button class="btn" data-test="display-by-hand" @click="byHand">Choose its pins</button>
      </div>
    </template>

    <template v-else>
      <p :class="found ? '' : 'note'" data-test="display-found">
        <template v-if="found"><strong>Display answers.</strong> It shows what the preview shows.</template>
        <template v-else>
          <strong>No display answers on these pins.</strong>
          Check its wires and its address; the keyboard keeps trying every second.
        </template>
      </p>

      <figure class="screen" data-test="display-preview">
        <svg :viewBox="`0 0 128 ${config.height}`" shape-rendering="crispEdges" role="img" :aria-label="`Preview of the ${config.height === 64 ? '128 by 64' : '128 by 32'} display`">
          <rect width="128" :height="config.height" class="glass" />
          <path :d="lit" class="pixel" :style="{ opacity: 0.35 + 0.65 * ((brightness ?? appearance.brightness) / 255) }" />
        </svg>
        <figcaption v-if="live" class="muted small">This virtual keyboard's display as it is now, drawn by the firmware's own code.</figcaption>
        <figcaption v-else class="muted small">Preview of the active layer, drawn by the firmware's own code. Modifiers and Caps Lock show on the keyboard while held or on.</figcaption>
      </figure>

      <fieldset class="widgets">
        <legend>Shows</legend>
        <label v-for="widget in WIDGETS" :key="widget.bit" class="row check" :title="widget.hint">
          <input type="checkbox" :checked="hasWidget(widget.bit)" :data-test="'display-widget-' + widget.bit" @change="toggleWidget(widget.bit, ($event.target as HTMLInputElement).checked)" />
          {{ widget.name }} <span class="muted small">{{ widget.hint }}</span>
        </label>
      </fieldset>

      <fieldset v-if="styled" class="look" data-test="display-look-settings">
        <legend>Look and rest</legend>
        <div class="grid">
          <label v-if="hasWidget(1)" class="field">
            Layer name size
            <select class="input" :value="appearance.text_size" data-test="display-text-size" @change="changeLook({ text_size: Number(($event.target as HTMLSelectElement).value) })">
              <option v-for="choice in TEXT_SIZES" :key="choice.size" :value="choice.size">{{ choice.name }}</option>
            </select>
          </label>
          <label class="field">
            Brightness {{ percent(brightness ?? appearance.brightness) }}%
            <input
              type="range"
              min="0"
              max="255"
              :value="brightness ?? appearance.brightness"
              data-test="display-brightness"
              @input="brightness = Number(($event.target as HTMLInputElement).value)"
              @change="changeLook({ brightness: Number(($event.target as HTMLInputElement).value) }).finally(() => (brightness = null))"
            />
          </label>
          <label class="field">
            Dim
            <select class="input" :value="appearance.dim_after_s" data-test="display-dim-after" @change="changeLook({ dim_after_s: Number(($event.target as HTMLSelectElement).value) })">
              <option v-for="seconds in afterChoices(appearance.dim_after_s)" :key="seconds" :value="seconds">{{ afterText(seconds, 'never') }}</option>
            </select>
          </label>
          <label class="field">
            Turn off
            <select class="input" :value="appearance.off_after_s" data-test="display-off-after" @change="changeLook({ off_after_s: Number(($event.target as HTMLSelectElement).value) })">
              <option v-for="seconds in afterChoices(appearance.off_after_s)" :key="seconds" :value="seconds">{{ afterText(seconds, 'with the board') }}</option>
            </select>
          </label>
        </div>
        <p class="muted small">
          Times count from the last key; any key brings the display back at full brightness. A layer name too long for
          the size chosen is drawn smaller. Even at 0% the display still shows a little.
        </p>
      </fieldset>
      <p v-else class="muted small" data-test="display-look-update">Update the keyboard's firmware to set the display's brightness, text size and its own times to dim and turn off.</p>

      <details v-if="hasWidget(1)" class="names">
        <summary>Layer names</summary>
        <div class="grid">
          <label v-for="layer in layerCount" :key="layer" class="field">
            Layer {{ layer - 1 }}
            <input
              class="input"
              :maxlength="MAX_DISPLAY_NAME"
              :value="drafts[layer - 1] ?? nameOf(layer - 1)"
              :placeholder="`Layer ${layer - 1}`"
              :data-test="'display-name-' + (layer - 1)"
              @input="drafts[layer - 1] = ($event.target as HTMLInputElement).value"
              @change="rename(layer - 1, ($event.target as HTMLInputElement).value)"
            />
          </label>
        </div>
        <p class="muted small">Up to {{ MAX_DISPLAY_NAME }} letters, digits or signs each. A layer without a name shows its number.</p>
      </details>

      <details class="kind">
        <summary>Pins and kind</summary>
        <div class="grid">
          <label class="field">
            Data (SDA)
            <select class="input" :value="i2c?.sda" data-test="display-sda" @change="changeSda(Number(($event.target as HTMLSelectElement).value))">
              <option v-for="pin in sdaChoices" :key="pin" :value="pin">{{ name(pin) }}</option>
            </select>
          </label>
          <label class="field">
            Clock (SCL)
            <select class="input" :value="i2c?.scl" data-test="display-scl" @change="i2c && change({ bus: { I2c: { sda: i2c.sda, scl: Number(($event.target as HTMLSelectElement).value) } } })">
              <option v-for="pin in sclChoices" :key="pin" :value="pin">{{ name(pin) }}</option>
            </select>
          </label>
          <label class="field">
            Address
            <select class="input" :value="config.address" data-test="display-address" @change="change({ address: Number(($event.target as HTMLSelectElement).value) })">
              <option v-for="address in DISPLAY_ADDRESSES" :key="address" :value="address">0x{{ address.toString(16).toUpperCase() }}</option>
            </select>
          </label>
          <label class="field">
            Chip
            <select class="input" :value="config.controller" data-test="display-controller" @change="change({ controller: ($event.target as HTMLSelectElement).value as DisplayConfig['controller'] })">
              <option value="Ssd1306">SSD1306</option>
              <option value="Sh1106">SH1106</option>
            </select>
          </label>
          <label class="field">
            Size
            <select class="input" :value="config.height" data-test="display-height" @change="change({ height: Number(($event.target as HTMLSelectElement).value) })">
              <option :value="32">128 × 32</option>
              <option :value="64">128 × 64</option>
            </select>
          </label>
        </div>
        <label class="row check">
          <input type="checkbox" :checked="config.flip" data-test="display-flip" @change="change({ flip: ($event.target as HTMLInputElement).checked })" />
          Turned round (upside down)
        </label>
        <p class="muted small">
          Most 0.91" displays are SSD1306 at 128 × 32, most 1.3" ones SH1106 at 128 × 64. Only some pairs of pins can carry
          I2C, so the clock choices follow the data pin.
        </p>
      </details>

      <p class="muted small">The display also goes dark while the computer sleeps and after the board's sleep time without a key.</p>
      <div class="row">
        <button class="btn" data-test="display-remove" @click="remove">Remove the display</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.small {
  font-size: 0.85rem;
}

.screen {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.screen svg {
  width: min(100%, 384px);
  border-radius: 4px;
  border: 6px solid #111;
  background: #000;
}

.glass {
  fill: #000;
}

.pixel {
  fill: #9fe6ff;
}

.widgets {
  border: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.widgets legend {
  font-weight: 600;
  margin-bottom: 6px;
}

.check .muted {
  margin-left: 4px;
}

.look {
  border: none;
  padding: 0;
  margin: 0;
}

.look legend {
  font-weight: 600;
  margin-bottom: 6px;
}

.look input[type='range'] {
  width: 100%;
}

.look .grid,
.names .grid,
.kind .grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 10px;
  margin: 10px 0;
}
</style>
