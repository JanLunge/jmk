<script setup lang="ts">
// The OLED display of one board (one half of a split), as a card of the
// Hardware tab: where it is wired, what kind it is, and which widgets it
// shows, how it looks (brightness, the size of the layer's name, which way
// up), when it dims and goes dark, and a picture it can show instead, with a
// preview drawn by the firmware's own code (display.ts). The
// keyboard finds a display by itself on its free pins (Look for a display);
// pins can also be chosen by hand. Every change goes to the keyboard at once,
// like the rest of the Hardware tab, and is kept by Save.
import { computed, onBeforeUnmount, ref } from 'vue'
import { attempt, partnerOf, toast } from '../lib/app'
import { findBoard, pinLabel, wirablePins } from '../lib/boards'
import {
  AFTER_CHOICES,
  afterLabel,
  clockPins,
  dataPins,
  DISPLAY_ADDRESSES,
  displayI2c,
  displayPins,
  drawDisplay,
  isBus,
  layerNames,
  MAX_DISPLAY_NAME,
  newDisplay,
  NO_PICTURE,
  ORIENTATIONS,
  orientationOf,
  pictureFromPixels,
  pictureSize,
  virtualScreen,
  WIDGETS,
  type Screen,
} from '../lib/display'
import OledScreen from './OledScreen.vue'
import { isTrackpad, pointerPins } from '../lib/pointers'
import type { DisplayConfig, DisplayLook, Pin } from '../lib/protocol'
import { addFoundDisplay, canDisplay, canStyleDisplay, pinsInUse, role, setDisplay, setDisplayLook, setDisplayPicture, setOrientation, type Session } from '../lib/session'
import { VirtualTransport } from '../lib/transport'

const props = defineProps<{ session: Session }>()

const info = props.session.info
const board = computed(() => findBoard(props.session.settings.meta.controller, info.mcu, info.usable_pins))
const name = (pin: Pin) => pinLabel(board.value, pin)
const part = computed(() => (props.session.split.connected || props.session.settings.hardware.split !== 'None' ? 'half' : 'keyboard'))

const config = computed(() => props.session.settings.display.config)
/** Its two pins; the firmware drives a display on I2C only. */
const i2c = computed(() => (config.value ? displayI2c(config.value) : null))
const found = computed(() => props.session.settings.display.found)

/** Pins the display can go on: free ones, a trackpad's (they share the bus), and its own. */
const pins = computed(() => {
  const own = config.value ? displayPins(config.value) : []
  const pads = props.session.settings.pointers.filter((status) => isTrackpad(status.pointer)).flatMap((status) => pointerPins(status.pointer))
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
  if (added) await attempt(namesFromOtherHalf)
  if (added === null) toast(`This ${part.value} cannot look for a display.`, 'error')
  else if (added) toast('Found a display.')
  else toast(`No display found on the free pins of this ${part.value}. Choose its pins by hand if it is there.`)
}
function byHand() {
  const sda = sdaChoices.value[0]
  if (sda === undefined) return toast(`This ${part.value} has no two free pins that can carry I2C.`, 'error')
  return attempt(async () => {
    await setDisplay(props.session, newDisplay(sda, clockPins(pins.value, sda)[0]))
    await namesFromOtherHalf()
  })
}
const remove = () => attempt(() => setDisplay(props.session, null))

const hasWidget = (bit: number) => !!config.value && (config.value.widgets & bit) !== 0
const toggleWidget = (bit: number, on: boolean) => config.value && change({ widgets: on ? config.value.widgets | bit : config.value.widgets & ~bit })

const styled = computed(() => canStyleDisplay(props.session))
const appearance = computed(() => props.session.settings.displayLook)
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

/** Which way the display is turned, in degrees. */
const orientation = computed(() => orientationOf(!!config.value?.flip, appearance.value.portrait))
const turn = (degrees: number) => attempt(() => setOrientation(props.session, degrees))

// --- The picture ---------------------------------------------------------------
const picture = computed(() => props.session.settings.displayPicture)
const hasPicture = computed(() => picture.value.width > 0 && picture.value.height > 0)
/** The size a picture is made at for the display as it is now. */
const wanted = computed(() => pictureSize(config.value?.height ?? 32, appearance.value.portrait))
/** Made for the display before it was turned or changed size: it shows in the middle, cut or with a border. */
const misfit = computed(() => hasPicture.value && (picture.value.width !== wanted.value.width || picture.value.height !== wanted.value.height))
/** The image last chosen, kept to make the picture again with dark and light swapped. */
const source = ref<ImageBitmap | null>(null)
const inverted = ref(false)
const pictureFile = ref<HTMLInputElement | null>(null)
/** The image fitted into the display's size, centred, on the dark glass. */
function pixelsOf(image: ImageBitmap): Uint8ClampedArray {
  const { width, height } = wanted.value
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')!
  context.fillStyle = '#000'
  context.fillRect(0, 0, width, height)
  const scale = Math.min(width / image.width, height / image.height)
  const [w, h] = [image.width * scale, image.height * scale]
  context.drawImage(image, (width - w) / 2, (height - h) / 2, w, h)
  return context.getImageData(0, 0, width, height).data
}
const sendPicture = (image: ImageBitmap) =>
  attempt(async () => {
    const { width, height } = wanted.value
    await setDisplayPicture(props.session, pictureFromPixels(pixelsOf(image), width, height, inverted.value))
    // A picture nobody would see is shown in place of the status straight away.
    if (appearance.value.picture_after_s === null) await setDisplayLook(props.session, { ...appearance.value, picture_after_s: 0 })
  })
async function choosePicture(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (!file) return
  try {
    source.value = await createImageBitmap(file)
  } catch {
    return toast('That file is not a picture this app can read.', 'error')
  }
  await sendPicture(source.value)
  ;(event.target as HTMLInputElement).value = ''
}
function invertPicture(on: boolean) {
  inverted.value = on
  if (source.value) void sendPicture(source.value)
}
const removePicture = () =>
  attempt(async () => {
    await setDisplayPicture(props.session, NO_PICTURE)
    source.value = null
    await setDisplayLook(props.session, { ...appearance.value, picture_after_s: null })
  })
/** When the picture shows, as the select offers it: "never", "always" or seconds without a key. */
const pictureWhen = computed(() => (appearance.value.picture_after_s === null ? 'never' : String(appearance.value.picture_after_s)))
const setPictureWhen = (value: string) => changeLook({ picture_after_s: value === 'never' ? null : Number(value) })
/** The picture alone, as the display would show it with nothing else. */
const pictureRows = computed(() => {
  if (!config.value || !hasPicture.value) return []
  try {
    return drawDisplay(config.value, { ...screen.value, picture: true }, picture.value)
  } catch {
    return []
  }
})

const layerCount = computed(() => Math.max(1, props.session.settings.layers.length))
const nameOf = (layer: number) => config.value?.layer_names[layer] ?? ''
/**
 * Names being typed, until they go to the keyboard. The preview redraws ten
 * times a second on a virtual keyboard, and a redraw puts a bound value back
 * into its field, so a field shows its draft rather than the kept name.
 */
const drafts = ref<Record<number, string>>({})
/** The other half of a split, while the app reaches it and it can drive a display. */
const otherHalf = computed(() => {
  const other = partnerOf(props.session)
  return other && !other.closed && canDisplay(other) ? other : undefined
})
/** The layer names belong to the keymap: both halves' displays get them. */
async function nameOnBoth(names: string[]) {
  const own = config.value
  if (own && JSON.stringify(names) !== JSON.stringify(own.layer_names)) await setDisplay(props.session, { ...own, layer_names: names })
  const other = otherHalf.value
  const theirs = other?.settings.display.config
  if (other && theirs && JSON.stringify(names) !== JSON.stringify(theirs.layer_names)) await setDisplay(other, { ...theirs, layer_names: names })
}
function rename(layer: number, given: string) {
  delete drafts.value[layer]
  if (!config.value) return
  const names = [...Array(layerCount.value).keys()].map((index) => (index === layer ? given : nameOf(index)))
  return attempt(() => nameOnBoth(layerNames(names)))
}
/** A display set up on one half takes the names the other half's already has. */
async function namesFromOtherHalf() {
  const names = otherHalf.value?.settings.display.config?.layer_names
  if (config.value && names?.length && !config.value.layer_names.length) await setDisplay(props.session, { ...config.value, layer_names: names })
}

/** What the keyboard shows now, as far as the app knows: the active layer, and on a split which half and whether the other is there. */
const screen = computed<Screen>(() => {
  const split = role(props.session)
  return {
    on: true,
    brightness: appearance.value.brightness,
    text_size: appearance.value.text_size,
    portrait: appearance.value.portrait,
    picture: appearance.value.picture_after_s === 0,
    layer: 31 - Math.clz32(props.session.activeLayers || 1),
    mods: 0,
    caps_lock: false,
    half: split === 'single' ? null : { first: split === 'first', connected: props.session.split.connected },
  }
})
/** A virtual keyboard's display as it is now, read ten times a second: held modifiers and Caps Lock show too. */
const live = ref<ReturnType<typeof virtualScreen>>(null)
const transport = props.session.transport
if (transport instanceof VirtualTransport) {
  const timer = setInterval(() => {
    try {
      const shown = virtualScreen(transport.id)
      if (JSON.stringify(shown) !== JSON.stringify(live.value)) live.value = shown
    } catch {
      live.value = null
    }
  }, 100)
  onBeforeUnmount(() => clearInterval(timer))
}
const shownLive = computed(() => (live.value && live.value.rows.length === config.value?.height ? live.value : null))
const rows = computed(() => {
  if (!config.value) return []
  if (shownLive.value) return shownLive.value.rows
  try {
    return drawDisplay(config.value, screen.value, picture.value)
  } catch {
    return []
  }
})
const shownPortrait = computed(() => shownLive.value?.screen.portrait ?? appearance.value.portrait)
const shownBrightness = computed(() => brightness.value ?? shownLive.value?.screen.brightness ?? appearance.value.brightness)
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
        <OledScreen
          :rows="rows"
          :portrait="shownPortrait"
          :brightness="shownBrightness"
          :aria-label="`Preview of the ${config.height === 64 ? '128 by 64' : '128 by 32'} display`"
        />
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
          <label class="field">
            Orientation
            <select class="input" :value="orientation" data-test="display-orientation" @change="turn(Number(($event.target as HTMLSelectElement).value))">
              <option v-for="choice in ORIENTATIONS" :key="choice.degrees" :value="choice.degrees">{{ choice.degrees }}° · {{ choice.name }}</option>
            </select>
          </label>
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
      <p v-else class="muted small" data-test="display-look-update">Update the keyboard's firmware to set the display's brightness, text size, orientation, a picture and its own times to dim and turn off.</p>

      <fieldset v-if="styled" class="look" data-test="display-picture">
        <legend>Picture</legend>
        <div class="row wrap picture">
          <OledScreen v-if="hasPicture" class="thumb" :rows="pictureRows" :portrait="appearance.portrait" data-test="display-picture-preview" />
          <div class="col">
            <div class="row wrap">
              <button class="btn" data-test="display-picture-choose" @click="pictureFile?.click()">{{ hasPicture ? 'Choose another picture' : 'Choose a picture' }}</button>
              <button v-if="hasPicture" class="btn" data-test="display-picture-remove" @click="removePicture">Remove it</button>
              <input ref="pictureFile" type="file" accept="image/*" hidden data-test="display-picture-file" @change="choosePicture" />
            </div>
            <label v-if="source" class="row check">
              <input type="checkbox" :checked="inverted" data-test="display-picture-invert" @change="invertPicture(($event.target as HTMLInputElement).checked)" />
              Light the dark parts instead
            </label>
            <label v-if="hasPicture" class="field">
              Shows
              <select class="input" :value="pictureWhen" data-test="display-picture-when" @change="setPictureWhen(($event.target as HTMLSelectElement).value)">
                <option value="never">never</option>
                <option value="0">always, in place of the status</option>
                <option v-for="seconds in afterChoices(appearance.picture_after_s ?? 0).filter((s) => s > 0)" :key="seconds" :value="String(seconds)">after {{ afterLabel(seconds) }} without a key</option>
              </select>
            </label>
          </div>
        </div>
        <p v-if="misfit" class="note small" data-test="display-picture-misfit">
          This picture was made for {{ picture.width }} × {{ picture.height }}; the display is now {{ wanted.width }} × {{ wanted.height }}. It shows in the middle. Choose it again to fit.
        </p>
        <p class="muted small">
          Any picture works: it is fitted to {{ wanted.width }} × {{ wanted.height }} pixels, light parts lit, with shades as dots. A key brings the status back.
        </p>
      </fieldset>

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
        <p class="muted small">
          Up to {{ MAX_DISPLAY_NAME }} letters, digits or signs each. A layer without a name shows its number.
          <template v-if="otherHalf?.settings.display.config">The other half's display gets the same names.</template>
        </p>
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
        <label v-if="!styled" class="row check">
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

.screen .oled {
  width: min(100%, 384px);
}

.screen .oled.portrait {
  width: auto;
  height: min(384px, 60vh);
  align-self: flex-start;
}

.picture {
  align-items: flex-start;
  gap: 14px;
}

.picture .thumb {
  width: 192px;
}

.picture .thumb.portrait {
  width: auto;
  height: 192px;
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
