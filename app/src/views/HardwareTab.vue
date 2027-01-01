<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import BluetoothCard from '../components/BluetoothCard.vue'
import BoardDiagram, { type PinRole } from '../components/BoardDiagram.vue'
import SmoothScrollCard from '../components/SmoothScrollCard.vue'
import HalfSwitch from '../components/HalfSwitch.vue'
import { displayPins } from '../lib/display'
import { pointerPins } from '../lib/pointers'
import TrackballCard from '../components/TrackballCard.vue'
import TouchpadCard from '../components/TouchpadCard.vue'
import DisplayCard from '../components/DisplayCard.vue'
import { app, attempt, cabled, closeSession, halvesOf, partnerOf, toast, type HalfChoice } from '../lib/app'
import { planAddedKey, planAddedKnob } from '../lib/addkey'
import { moreWiringLimit } from '../lib/client'
import { boardsFor, encoderLabel, findBoard, pinLabel, wirablePins } from '../lib/boards'
import { encoderContacts, encoderPins, KeyCollector, KnobFinder } from '../lib/collector'
import { desktop } from '../lib/desktop'
import type { KeySignature } from '../lib/infer'
import { carriedVersion, isOlder, updateFirmware as updateByItself } from '../lib/firmware'
import { ENCODERS_PROTOCOL, PAIRING_PROTOCOL, RADIO_LIGHTS_PROTOCOL, SCAN_PROTOCOL } from '../lib/client'
import { partPins, switchCount, wiringParts } from '../lib/definition'
import { ANALOG_PINS, LIMITS, MAX_SETTLE_US, NO_SCAN, type Battery, type Contact, type HardwareConfig, type MatrixConfig, type Pin } from '../lib/protocol'
import { addKey, addKnob, canDisplay, canSetPointers, hasRadio, hasWirelessKeys, linkPins, pinsInUse, radioLink, refresh, removeKnob, role, setController, setHardware, setPower, splitOffset, swapMainHalf, type Session } from '../lib/session'
import { canSmoothScroll, hasTrackball } from '../lib/smoothscroll'
import { VirtualTransport } from '../lib/transport'

// `session` is the half shown. For a split with both halves open, `halves`
// offers the choice, as on the Lighting tab: almost everything here is each
// half's own. The half without USB is reached through the cable.
const props = defineProps<{ session: Session; halves?: HalfChoice[] }>()
const emit = defineEmits<{ half: [id: string] }>()
/** This half is reached through the other one's cable: no bootloader, no wiring detection. */
const overCable = props.session.transport.kind === 'cable'

// --- The halves of a Bluetooth split --------------------------------------------
/** This half talks to the other one by Bluetooth: whether it is the main half. */
const radio = computed(() => radioLink(props.session.settings.hardware))
/** The other half, open in the app through its own USB cable or through this half. */
const partner = computed(() => partnerOf(props.session))
const swapping = ref(false)

async function swapMain() {
  const far = partner.value
  if (!far) return
  // The half on USB changes last: the other may be reached only through it.
  const [near, other] = props.session.transport.kind === 'cable' ? [far, props.session] : [props.session, far]
  swapping.value = true
  await attempt(async () => {
    await swapMainHalf(near, other)
    toast(`${radioLink(props.session.settings.hardware)?.main ? 'This' : 'The other'} half is the main one now. Pair your computers with it.`)
  })
  swapping.value = false
}

const info = props.session.info
const hardware = computed(() => props.session.settings.hardware)
const board = computed(() => findBoard(props.session.settings.meta.controller, info.mcu, info.usable_pins))
const name = (pin: Pin) => pinLabel(board.value, pin)
/** The boards this chip comes on, to fix the one the setup guessed. */
const controllers = [...boardsFor(info.mcu), { id: 'generic', name: 'Other board' }]
function pickController(event: Event) {
  const controller = (event.target as HTMLSelectElement).value
  attempt(() => setController(props.session, controller))
}

// --- Battery and sleep ---------------------------------------------------------
const hasPower = computed(() => hasWirelessKeys(props.session))
const power = computed(() => props.session.settings.power)
type BatteryKind = 'None' | 'Vddh' | 'Divider'
const batteryKind = computed<BatteryKind>(() => (typeof power.value.battery === 'object' ? 'Divider' : power.value.battery))
const divider = computed(() => (typeof power.value.battery === 'object' ? power.value.battery.Divider : undefined))
/** The XIAO nRF52840: 1 MΩ over 510 kΩ on P0.31, switched on by pulling P0.14 low. */
const XIAO_BATTERY: Battery = { Divider: { pin: 31, ratio_permille: 2961, enable_low: 14 } }
const SLEEP_CHOICES = [5, 10, 15, 30, 60, 0]
const sleepLabel = (minutes: number) => (minutes ? `after ${minutes} minutes without a key` : 'never')
// The divider's own pins are in use too; the pickers add them back.
const taken = computed(() => pinsInUse(props.session))
const analogChoices = computed(() => ANALOG_PINS.filter((pin) => info.usable_pins & (1 << pin) && !taken.value.has(pin)))
const enableChoices = computed(() => [...Array(48).keys()].filter((pin) => info.usable_pins / 2 ** pin >= 1 && Math.floor(info.usable_pins / 2 ** pin) % 2 === 1 && !taken.value.has(pin)))

const changePower = (battery: Battery, sleep_after_min = power.value.sleep_after_min) =>
  attempt(() => setPower(props.session, { battery, sleep_after_min }))
function chooseBattery(kind: BatteryKind) {
  if (kind === 'Divider') return changePower(divider.value ? power.value.battery : { Divider: { pin: analogChoices.value[0] ?? 31, ratio_permille: 2000, enable_low: null } })
  return changePower(kind)
}
const changeDivider = (change: Partial<{ pin: Pin; ratio_permille: number; enable_low: Pin | null }>) =>
  divider.value && changePower({ Divider: { ...divider.value, ...change } })
/** The battery's ratio while it is typed: the page redraws meanwhile, and must not put the old one back. */
const ratioDraft = ref<string>()

const roles = computed(() => {
  const map = new Map<Pin, PinRole>()
  const { reserved_pins, encoders } = hardware.value
  reserved_pins.forEach((pin) => map.set(pin, 'reserved'))
  // Before the keys: the pins of a knob in the matrix are shown as its rows and columns.
  encoders.flatMap(encoderPins).forEach((pin) => map.set(pin, 'encoder'))
  for (const part of wiringParts(hardware.value)) {
    if (part === 'None') continue
    if ('Direct' in part) part.Direct.pins.forEach((pin) => map.set(pin, 'direct'))
    else {
      part.Matrix.rows.forEach((pin) => map.set(pin, 'row'))
      part.Matrix.cols.forEach((pin) => map.set(pin, 'col'))
    }
  }
  const link = linkPins(hardware.value)
  if (link) [link.tx, link.rx].forEach((pin) => map.set(pin, 'link'))
  props.session.settings.pointers.flatMap(pointerPins).forEach((pin) => map.set(pin, 'pointer'))
  const display = props.session.settings.display
  if (display) displayPins(display).forEach((pin) => map.set(pin, 'display'))
  return map
})
const hasPointers = computed(() => props.session.settings.pointers.length > 0)

/** One group of switches in a sentence. */
function describe(part: MatrixConfig): string {
  if (part === 'None') return ''
  if ('Direct' in part) {
    const { pins, active_high } = part.Direct
    const to = active_high ? ' to supply voltage' : ''
    return `${pins.length} ${pins.length === 1 ? 'key' : 'keys, each'} on its own pin${to} (${pins.map(name).join(', ')}).`
  }
  const { rows, cols, diodes } = part.Matrix
  if (rows.length === 1 && cols.length === 1 && diodes !== 'Both') return `1 key between two pins of its own (${name(rows[0])}, ${name(cols[0])}).`
  const lines = `rows ${rows.map(name).join(', ')}; columns ${cols.map(name).join(', ')}`
  if (diodes === 'Both') return `Duplex matrix: ${lines}. Two keys per crossing; the chip switches the rows and reads the columns, then the other way round.`
  return `Matrix: ${lines}. The chip switches the ${diodes === 'Col2Row' ? 'rows' : 'columns'} and reads the ${diodes === 'Col2Row' ? 'columns' : 'rows'}.`
}
const summary = computed(() => wiringParts(hardware.value).map(describe).filter(Boolean).join(' ') || 'No keys set up.')

/** The Mac app can scroll for this keyboard's trackball by the pixel. */
const smoothScrollHere = computed(() => canSmoothScroll(props.session) && hasTrackball(halvesOf(props.session)))

const change = (patch: Partial<HardwareConfig>) => attempt(() => setHardware(props.session, { ...hardware.value, ...patch }))

// --- Sensor keys ---------------------------------------------------------------
const canTuneScan = info.protocol >= SCAN_PROTOCOL
const scan = computed(() => hardware.value.scan ?? NO_SCAN)
/** This half's own switches held right now, counted from its first. */
const heldHere = computed(() => {
  const offset = splitOffset(hardware.value)
  const count = switchCount(hardware.value)
  return [...props.session.pressed].map((pos) => pos - offset).filter((pos) => pos >= 0 && pos < count)
})
const changeScan = (patch: Partial<typeof NO_SCAN>) => {
  const next = { ...scan.value, ...patch }
  return change({ scan: next.inverted.length || next.settle_us || next.drive_idle_high ? next : undefined })
}
/** Whatever reads held now rests from here on: those keys swap round, and so would any held by hand. */
function restHeldKeys() {
  const inverted = new Set(scan.value.inverted)
  for (const pos of heldHere.value) if (!inverted.delete(pos)) inverted.add(pos)
  return changeScan({ inverted: [...inverted].sort((a, b) => a - b) })
}

function patchEncoder(index: number, reverse: boolean, steps?: number) {
  const encoders = hardware.value.encoders.map((e, i) =>
    i !== index ? e : { a: reverse ? e.b : e.a, b: reverse ? e.a : e.b, steps_per_detent: steps ?? e.steps_per_detent },
  )
  return change({ encoders })
}

// --- A key or knob that was missed -----------------------------------------------
/** `key`: wait for the missing key. `turn`, then `press`: wait for the knob to be turned, then pressed. */
const adding = ref<'idle' | 'key' | 'turn' | 'press' | 'applying'>('idle')
const addProblem = ref('')
/** What the problem is about, to show it where the user looks. */
const addingWhat = ref<'key' | 'knob'>('key')
let collector: KeyCollector | undefined
let finder: KnobFinder | undefined
let knobContacts: [Contact, Contact] | undefined
/** What to do once the key just pressed is let go: still held, it would type on the changed wiring. */
let onRelease: (() => Promise<void>) | undefined

/** Why keys and knobs cannot be added here right now, in the user's words. */
const cannotAdd = computed(() => {
  if (overCable) return 'This half is reached through the other one. Plug it in by USB to add to it.'
  if (role(props.session) !== 'single' && !otherHalf.value) return 'Connect the other half too: the two halves number their keys together.'
  return ''
})

/** Pins a key could be wired to: everything free for wiring, including the pins already in use for keys. */
const probePins = computed(() => {
  const others = pinsInUse(props.session, wiringParts(hardware.value).flatMap(partPins))
  return wirablePins(board.value, info.usable_pins).filter((pin) => !others.has(pin))
})

async function startAdding(what: 'key' | 'knob') {
  addProblem.value = ''
  addingWhat.value = what
  const known = hardware.value.encoders.flatMap(encoderContacts)
  collector = new KeyCollector()
  collector.setKnobContacts(known)
  // A pin of the matrix cannot also connect a knob to ground.
  const matrixPins = wiringParts(hardware.value).flatMap((part) => (part !== 'None' && 'Matrix' in part ? partPins(part) : []))
  finder = new KnobFinder([...matrixPins.map((pin): Contact => ({ Ground: pin })), ...known])
  props.session.client.onProbe = onAddProbe
  const started = await attempt(async () => {
    await props.session.client.startProbe(probePins.value)
    return true
  })
  adding.value = !started ? 'idle' : what === 'key' ? 'key' : 'turn'
}

async function stopAdding() {
  props.session.client.onProbe = () => {}
  collector = finder = knobContacts = onRelease = undefined
  if (adding.value === 'idle') return
  adding.value = 'idle'
  await props.session.client.stopProbe().catch(() => {})
}

/** Stop listening and change the keyboard. */
async function applyAdded(work: () => Promise<unknown>, message: string) {
  adding.value = 'applying'
  props.session.client.onProbe = () => {}
  collector = finder = knobContacts = onRelease = undefined
  // Changing the wiring ends the detection by itself; otherwise end it here.
  const done = await attempt(async () => {
    await props.session.client.stopProbe()
    await work()
    return true
  })
  adding.value = 'idle'
  if (done) toast(message)
}

async function onAddProbe(contacts: Contact[]) {
  if (adding.value === 'turn' && finder && collector) {
    // It learns what is closed at rest, for the press that comes after.
    collector.update(contacts)
    // Older firmware can only be told of knobs that connect pins to ground.
    const found = finder.update(contacts.filter((contact) => info.protocol >= ENCODERS_PROTOCOL || 'Ground' in contact))
    if (!found) return
    const plan = planAddedKnob(hardware.value, found, undefined, moreWiringLimit(info.protocol))
    if (!plan.ok) {
      addProblem.value = plan.problem
      return stopAdding()
    }
    knobContacts = found
    collector.setKnobContacts([...hardware.value.encoders.flatMap(encoderContacts), ...found])
    collector.keys.splice(0)
    adding.value = 'press'
    return
  }
  if ((adding.value !== 'key' && adding.value !== 'press') || !collector) return
  collector.update(contacts)
  if (onRelease) return collector.active.size ? undefined : onRelease()
  if (collector.confused) {
    collector.confused = false
    addProblem.value = adding.value === 'key' ? 'That did not look like one key. Press only the missing key.' : 'That did not look like one key. Press only the knob.'
    return
  }
  const key = collector.keys[0]
  if (!key) return
  collector.keys.splice(0)
  if (adding.value === 'press') {
    onRelease = () => finishKnob(key)
    return
  }
  const plan = planAddedKey(hardware.value, key, moreWiringLimit(info.protocol))
  if (!plan.ok) {
    addProblem.value = plan.problem
    return
  }
  const drawn = props.session.settings.layout[splitOffset(hardware.value) + plan.pos]
  if (!plan.rewired && drawn && drawn.w > 0) {
    addProblem.value = 'That key is already part of the keyboard. Press the one that is missing.'
    return
  }
  onRelease = () =>
    applyAdded(
      () => addKey(props.session, plan, otherHalf.value),
      'Key added. Under Keymap, give it something to do and move it into place with Edit layout.',
    )
}

/** `press`: the key that pressing the knob is, if it is one. */
async function finishKnob(press?: KeySignature) {
  if (!knobContacts) return
  const plan = planAddedKnob(hardware.value, knobContacts, press, moreWiringLimit(info.protocol))
  if (!plan.ok) {
    onRelease = undefined
    addProblem.value = plan.problem
    return
  }
  await applyAdded(() => addKnob(props.session, plan, otherHalf.value), 'Knob added. It changes the volume; under Keymap, give it something else to do.')
}

const removing = ref(false)
async function takeOutKnob(index: number) {
  removing.value = true
  await attempt(() => removeKnob(props.session, index, otherHalf.value))
  removing.value = false
}
onBeforeUnmount(stopAdding)

// --- Setup again / reset -------------------------------------------------------
const confirmSetup = ref(false)
const confirmReset = ref(false)

/** The other half of a split, while the app can reach it. */
const otherHalf = computed(() => {
  const partner = partnerOf(props.session)
  return partner && !partner.closed ? partner : undefined
})
/** A half whose other half is not here: erasing it alone leaves the other one waiting for it. */
const erasesOneHalf = computed(() => role(props.session) !== 'single' && !otherHalf.value)

async function factoryReset() {
  const done = await attempt(async () => {
    // Both halves of a split, or the one left over would still wait for the other. The half reached
    // through the cable goes first: once this one forgets the cable, the other cannot be told any more.
    const halves = [props.session, ...(otherHalf.value ? [otherHalf.value] : [])].sort((a, b) => Number(b.transport.kind === 'cable') - Number(a.transport.kind === 'cable'))
    for (const half of halves) {
      // The keyboard stands still while it erases, which would cut off the drivers of these.
      if (canSetPointers(half)) await half.client.setPointers([])
      if (canDisplay(half)) await half.client.setDisplay(null)
      await half.client.factoryReset()
    }
    // What the app remembered about how the halves reach each other went with it: the next setup finds it anew.
    for (const half of halves) half.cable = half.radio = undefined
    for (const half of halves) {
      // A half behind the cable is out of reach now, until it gets a USB cable of its own for the setup.
      if (half.transport.kind === 'cable') continue
      await refresh(half)
      half.unsaved = false
    }
    return true
  })
  if (done) props.session.setup = true
}

// --- Firmware ------------------------------------------------------------------
const version = info.firmware.join('.')
const flashing = ref<'idle' | 'bootloader'>('idle')
const isVirtual = props.session.transport.kind === 'virtual'

const outdated = !isVirtual && isOlder(info.firmware, carriedVersion())

async function updateFirmware() {
  await attempt(async () => {
    // The desktop app does all of it; the keyboard comes back by itself.
    if (desktop && !isVirtual) return updateByItself(props.session, true)
    await props.session.client.reboot(true)
    flashing.value = 'bootloader'
    if (props.session.transport instanceof VirtualTransport) {
      // A virtual keyboard has no drive to copy to; play the steps through.
      await new Promise((resolve) => setTimeout(resolve, 1500))
      props.session.transport.finishFlash()
      await refresh(props.session)
      await props.session.client.watchKeys(true)
      flashing.value = 'idle'
      toast('Firmware updated; your settings were kept')
      return
    }
  })
}

/**
 * Leave the keyboard waiting in update mode, as a board without firmware
 * does: for installing by hand, or another firmware. Both halves of a split
 * go, the one reached through the cable first, as the other one passes the
 * request on. Nothing is erased. The first screen then finds them.
 */
const confirmBoot = ref(false)

// --- Bluetooth -----------------------------------------------------------------
const pairs = (half: Session) => hasRadio(half) && half.info.protocol >= PAIRING_PROTOCOL && !half.closed
/** The half that computers pair with, where it can be asked: the keyboard itself, or the main half of a split. */
const radioHalf = computed(() => {
  const halves = [props.session, ...(otherHalf.value ? [otherHalf.value] : [])].filter(pairs)
  return halves.find((half) => role(half) === 'single' || radioLink(half.settings.hardware)?.main || !radioLink(half.settings.hardware))
})
/** A keyboard with a radio whose main half is not here. */
const radioElsewhere = computed(() => !radioHalf.value && pairs(props.session))

// What the halves say about their radios (hosts, and the link between them),
// kept for looking into a pairing that did not work: read it from the
// developer console as `__pogRadioLog`.
const radioLog: string[] = []
;(globalThis as { __pogRadioLog?: string[] }).__pogRadioLog = radioLog
const logged = new Set<Session>()
watch(
  () => [props.session, otherHalf.value].filter((half): half is Session => !!half && hasRadio(half) && !half.closed),
  (halves) => {
    for (const half of halves) {
      if (logged.has(half)) continue
      logged.add(half)
      const side = role(half) === 'second' ? 'right' : role(half) === 'first' ? 'left' : 'board'
      half.client.onLog = (level, text) => {
        radioLog.push(`${new Date().toLocaleTimeString()} ${side} ${level} ${text}`)
        if (radioLog.length > 600) radioLog.shift()
      }
      half.client.watchLog(true).catch(() => {})
    }
  },
  { immediate: true },
)
onBeforeUnmount(() => {
  for (const half of logged) {
    half.client.onLog = () => {}
    if (!half.closed) half.client.watchLog(false).catch(() => {})
  }
})

/**
 * Halves that no longer find each other: one of them lost the other's keys
 * (it was erased or set up anew alone), and the one that kept them turns it
 * away. Both forget, and pair anew the moment they meet. Both have to be on
 * USB: a half that is only reached through the other cannot be told once
 * the two do not talk.
 */
const canRepair = computed(
  () => !!partner.value && [props.session, partner.value].every((half) => half.transport.kind === 'usb' && !half.closed && half.info.protocol >= RADIO_LIGHTS_PROTOCOL),
)
const repairing = ref<'idle' | 'busy' | 'failed'>('idle')
async function pairHalvesAgain() {
  const far = partner.value
  if (!far) return
  repairing.value = 'busy'
  const joined = await attempt(async () => {
    for (const half of [props.session, far]) await half.client.forgetOtherHalf()
    for (let waited = 0; waited < 25_000; waited += 500) {
      await new Promise((done) => setTimeout(done, 500))
      props.session.split = await props.session.client.splitStatus()
      far.split = await far.client.splitStatus()
      // Not the old connection on its way out: give the forgetting a moment first.
      if (waited >= 2000 && cabled(props.session, far) && cabled(far, props.session)) return true
    }
    return false
  })
  repairing.value = joined ? 'idle' : 'failed'
  if (joined) toast('The halves found each other again')
}
/** A half reached only through the cable cannot be erased and then sent on: erased, it no longer listens on the cable. */
const eraseNeedsUsb = computed(() => !!otherHalf.value && [props.session, otherHalf.value].some((half) => half.transport.kind === 'cable'))
/** With `erase`, wiring, layout and keymap go first: after the next install the keyboard is a new one. */
async function toBootloader(erase = false) {
  const halves = [props.session, ...(otherHalf.value ? [otherHalf.value] : [])].sort((a, b) => Number(b.transport.kind === 'cable') - Number(a.transport.kind === 'cable'))
  const done = await attempt(async () => {
    for (const half of halves) {
      if (erase) await half.client.factoryReset()
      await half.client.reboot(true)
    }
    return true
  })
  if (!done) return
  // They are no keyboards for now: off the list, and on to where boards without firmware show up.
  await closeSession(props.session)
  app.currentId = undefined
  toast(halves.length > 1 ? 'Both halves are in update mode' : 'The keyboard is in update mode')
}
</script>

<template>
  <div class="hardware">
    <div v-if="halves?.length" class="halves-bar row" data-test="hardware-halves">
      <span class="muted">Each half has its own wiring, trackballs and trackpads. Showing:</span>
      <HalfSwitch class="halves-switch" :halves="halves" :current="session.id" test="hardware-half" @pick="emit('half', $event)" />
    </div>
    <div class="col">
      <div class="card col">
        <h2>Wiring</h2>
        <p data-test="wiring-summary">{{ summary }}</p>
        <p v-if="hardware.reserved_pins.length" class="muted">
          Protected, never touched: <span class="mono">{{ hardware.reserved_pins.map(name).join(', ') }}</span>
        </p>
        <p v-if="role(session) !== 'single'" class="muted">
          One half of a split keyboard. Either half can be the one plugged into the computer; this page shows
          this half's own wiring.
        </p>
        <label class="field">
          Ignore switch chatter shorter than {{ hardware.debounce_ms }} ms
          <input type="range" min="1" max="30" :value="hardware.debounce_ms" data-test="debounce" @change="change({ debounce_ms: Number(($event.target as HTMLInputElement).value) })" />
        </label>
        <p class="muted small">Raise this if one press sometimes types a letter twice.</p>
      </div>

      <div v-if="radio" class="card col" data-test="radio-link">
        <h2>Between the halves: Bluetooth</h2>
        <p data-test="radio-role">
          <template v-if="radio.main">
            This half is the main one. Computers connect to it by Bluetooth, and the other half's keys reach them
            through it.
          </template>
          <template v-else>
            The other half is the main one. Computers connect to it by Bluetooth, and this half's keys reach them
            through it.
          </template>
        </p>
        <div v-if="partner && session.split.connected" class="row wrap">
          <button class="btn small" :disabled="swapping" data-test="swap-main" @click="swapMain">
            {{ swapping ? 'Swapping…' : radio.main ? 'Make the other half the main one' : 'Make this half the main one' }}
          </button>
        </div>
        <p v-else class="muted small" data-test="swap-needs-both">
          To swap them, both halves have to be on and talking to each other.
        </p>
        <div v-if="!session.split.connected || repairing !== 'idle'" class="col" data-test="halves-apart">
          <p v-if="repairing === 'failed'" class="note warn">
            They did not find each other within half a minute. Check that both are switched on and close together, then try again.
          </p>
          <p v-else>
            <strong>The halves are not talking to each other.</strong> If both are on and near, one of them has
            forgotten the other, and the other one turns it away.
          </p>
          <div v-if="canRepair" class="row wrap">
            <button class="btn primary" :disabled="repairing === 'busy'" data-test="pair-halves" @click="pairHalvesAgain">
              {{ repairing === 'busy' ? 'Pairing the halves…' : 'Pair the halves again' }}
            </button>
            <span class="muted small">Nothing else changes: keymap, wiring and paired computers stay.</span>
          </div>
          <p v-else class="muted small" data-test="pair-halves-needs-usb">
            To pair them again, plug both halves into this computer{{ partner && partner.info.protocol < RADIO_LIGHTS_PROTOCOL ? ' and update their firmware' : '' }}.
          </p>
        </div>
        <p class="muted small">
          Computers pair with the main half only, so after a swap pair them with the new main half. Each half keeps
          its own pairings, for when you swap back.
        </p>
      </div>

      <div v-if="hasPower" class="card col" data-test="power">
        <h2>Battery and sleep</h2>
        <label class="field">
          Battery level, as computers show it over Bluetooth
          <select class="input" :value="batteryKind" data-test="battery-kind" @change="chooseBattery(($event.target as HTMLSelectElement).value as BatteryKind)">
            <option value="None">Not measured (shown as full)</option>
            <option value="Vddh">From the chip's VDDH supply (nice!nano, Glove80)</option>
            <option value="Divider">Through a divider on a pin</option>
          </select>
        </label>
        <div v-if="board.battery && JSON.stringify(board.battery) !== JSON.stringify(power.battery)" class="row wrap">
          <button class="btn small" data-test="battery-board" @click="changePower(board.battery!)">Use the {{ board.name }}'s way</button>
        </div>
        <template v-if="divider">
          <div class="row wrap">
            <label class="field">
              Pin
              <select class="input" :value="divider.pin" data-test="battery-pin" @change="changeDivider({ pin: Number(($event.target as HTMLSelectElement).value) })">
                <option v-for="pin in [...new Set([divider.pin, ...analogChoices])]" :key="pin" :value="pin">{{ name(pin) }}</option>
              </select>
            </label>
            <label class="field">
              Battery voltage ÷ pin voltage
              <input class="input" type="number" min="1" max="20" step="0.01" :value="ratioDraft ?? divider.ratio_permille / 1000" data-test="battery-ratio" @input="ratioDraft = ($event.target as HTMLInputElement).value" @blur="ratioDraft = undefined" @change="changeDivider({ ratio_permille: Math.round(Number(($event.target as HTMLInputElement).value) * 1000) })" />
            </label>
            <label class="field">
              Switched on by pulling low
              <select class="input" :value="divider.enable_low ?? ''" data-test="battery-enable" @change="changeDivider({ enable_low: ($event.target as HTMLSelectElement).value === '' ? null : Number(($event.target as HTMLSelectElement).value) })">
                <option value="">nothing, always on</option>
                <option v-for="pin in [...new Set([...(divider.enable_low === null ? [] : [divider.enable_low]), ...enableChoices])].filter((pin) => pin !== divider!.pin)" :key="pin" :value="pin">{{ name(pin) }}</option>
              </select>
            </label>
          </div>
          <div v-if="info.mcu === 'Nrf52840'" class="row wrap">
            <button class="btn small" data-test="battery-xiao" @click="changePower(XIAO_BATTERY)">Seeed XIAO nRF52840</button>
          </div>
        </template>
        <label class="field">
          On battery, switch off
          <select class="input" :value="power.sleep_after_min" data-test="sleep-after" @change="changePower(power.battery, Number(($event.target as HTMLSelectElement).value))">
            <option v-for="minutes in [...new Set([...SLEEP_CHOICES, power.sleep_after_min])]" :key="minutes" :value="minutes">{{ sleepLabel(minutes) }}</option>
          </select>
        </label>
        <p class="muted small">Any key wakes it again; that key press itself is not typed. On USB power the keyboard stays on.</p>
      </div>

      <div v-if="canTuneScan && hardware.matrix !== 'None'" class="card col" data-test="sensor-keys">
        <h2>Sensor keys</h2>
        <p class="muted">
          For keys that use light beams or other sensors instead of contacts, like the Svalboard. Normal switches
          need nothing here.
        </p>
        <p data-test="inverted-summary">
          {{
            scan.inverted.length
              ? `${scan.inverted.length} ${scan.inverted.length === 1 ? 'key reads' : 'keys read'} closed at rest and count${scan.inverted.length === 1 ? 's' : ''} as pressed when ${scan.inverted.length === 1 ? 'it opens' : 'they open'}.`
              : 'Every key counts as pressed while it is closed.'
          }}
        </p>
        <div class="row wrap">
          <button class="btn small" data-test="rest-held" :disabled="!heldHere.length" @click="restHeldKeys">
            Treat the keys held now as resting ({{ heldHere.length }})
          </button>
        </div>
        <p class="muted small">
          Take your hands off the keyboard first. A key that shows as held while nobody touches it is then read the
          other way round, and one you set that way by mistake goes back.
        </p>
        <label class="field">
          Wait {{ scan.settle_us || 'the usual few' }} µs on each row
          <input type="range" min="0" :max="MAX_SETTLE_US" step="10" :value="scan.settle_us" data-test="settle" @change="changeScan({ settle_us: Number(($event.target as HTMLInputElement).value) })" />
        </label>
        <label class="row check">
          <input type="checkbox" :checked="scan.drive_idle_high" data-test="drive-idle-high" @change="changeScan({ drive_idle_high: ($event.target as HTMLInputElement).checked })" />
          Rows switch the sensors' power: hold the rows not being read high
        </label>
        <p class="muted small">
          Turn this on if one press shows up on several rows at once. The Svalboard needs it. The chip then drives
          these pins high, so use it only when the rows lead to transistors and nothing else.
        </p>
        <p class="muted small">
          Sensors that get their power through the row need time to wake. Raise this if keys flicker or show up
          on the wrong row; the Svalboard's own firmware waits 90 µs.
        </p>
      </div>

      <div v-if="canSetPointers(session)" class="card col pointers" data-test="pointers">
        <h2>Trackballs and trackpads</h2>
        <TrackballCard :session="session" />
        <TouchpadCard :session="session" />
      </div>
      <SmoothScrollCard v-if="smoothScrollHere" />
      <DisplayCard v-if="canDisplay(session)" :session="session" />

      <div v-if="hardware.matrix !== 'None'" class="card col">
        <h2>A key is missing</h2>
        <p class="muted">
          For a key that was skipped during setup or soldered in later. The keymap and layout you have stay as
          they are.
        </p>
        <p v-if="cannotAdd" class="muted" data-test="add-key-needs">{{ cannotAdd }}</p>
        <div v-else-if="addingWhat === 'knob' || adding === 'idle'" class="row wrap">
          <button class="btn" :disabled="adding !== 'idle'" data-test="add-key" @click="startAdding('key')">Add a missed key</button>
        </div>
        <div v-else class="note col" data-test="add-key-listening">
          <strong>{{ adding === 'applying' ? 'Adding the key…' : 'Press the missing key once.' }}</strong>
          <span class="muted small">The keyboard does not type while it listens for the new key.</span>
          <div class="row"><button class="btn small ghost" data-test="add-key-cancel" :disabled="adding === 'applying'" @click="stopAdding">Cancel</button></div>
        </div>
        <p v-if="addProblem && addingWhat === 'key'" class="note" data-test="add-key-problem">{{ addProblem }}</p>
      </div>

      <div v-if="hardware.matrix !== 'None'" class="card col" data-test="knobs">
        <h2>Knobs</h2>
        <div v-for="(encoder, index) in hardware.encoders" :key="index" class="row wrap">
          <span class="chip">knob {{ index + 1 }}</span>
          <span class="mono">{{ encoderLabel(board, encoder) }}</span>
          <button class="btn small" :data-test="'reverse-' + index" @click="patchEncoder(index, true)">Reverse direction</button>
          <label class="row small">
            <select class="input" :value="encoder.steps_per_detent" @change="patchEncoder(index, false, Number(($event.target as HTMLSelectElement).value))">
              <option :value="4">normal</option>
              <option :value="2">half-step knob</option>
              <option :value="1">every signal change</option>
            </select>
          </label>
          <button
            v-if="role(session) === 'single' || otherHalf"
            class="btn small ghost"
            :disabled="removing || adding !== 'idle'"
            :data-test="'remove-knob-' + index"
            @click="takeOutKnob(index)"
          >
            Remove
          </button>
        </div>
        <p v-if="hardware.encoders.length" class="muted small">If one click registers twice or only every second click, try another knob type.</p>
        <p v-else class="muted">For a rotary knob that was skipped during setup or soldered in later. Your keymap and layout stay as they are.</p>

        <template v-if="hardware.encoders.length < LIMITS.encoders">
          <p v-if="cannotAdd" class="muted" data-test="add-knob-needs">{{ cannotAdd }}</p>
          <div v-else-if="addingWhat === 'key' || adding === 'idle'" class="row wrap">
            <button class="btn" :disabled="adding !== 'idle' || removing" data-test="add-knob" @click="startAdding('knob')">Add a knob</button>
          </div>
          <div v-else class="note col" data-test="add-knob-listening">
            <strong v-if="adding === 'turn'">Slowly turn the knob clockwise a few clicks…</strong>
            <strong v-else-if="adding === 'press'">Found it. Now press the knob.</strong>
            <strong v-else>Adding the knob…</strong>
            <span class="muted small">The keyboard does not type while it listens for the knob.</span>
            <div class="row">
              <button v-if="adding === 'press'" class="btn small" data-test="add-knob-no-press" @click="finishKnob()">It cannot be pressed</button>
              <button class="btn small ghost" data-test="add-knob-cancel" :disabled="adding === 'applying'" @click="stopAdding">Cancel</button>
            </div>
          </div>
        </template>
        <p v-if="addProblem && addingWhat === 'knob'" class="note" data-test="add-knob-problem">{{ addProblem }}</p>
      </div>

      <BluetoothCard v-if="radioHalf" :key="radioHalf.id" :session="radioHalf" />
      <div v-else-if="radioElsewhere" class="card col" data-test="bluetooth-elsewhere">
        <h2>Bluetooth</h2>
        <p class="muted">Computers pair with the main half, which is not plugged in. Plug it into this computer to see and change what it is paired with.</p>
      </div>

      <div class="card col">
        <h2>Firmware</h2>
        <p>
          Version <strong>{{ version }}</strong> on {{ info.mcu }}.
          <span v-if="outdated" class="muted" data-test="firmware-outdated">This app carries {{ carriedVersion().join('.') }}.</span>
        </p>
        <p v-if="overCable" class="note" data-test="firmware-over-cable">
          This half is reached through the cable. Plug it in by USB to update its firmware.
        </p>
        <Transition v-else name="rise" mode="out-in">
          <div v-if="flashing === 'bootloader'" key="boot" class="note">
            <strong>The keyboard is in update mode.</strong>
            <template v-if="isVirtual"> Copying the new firmware…</template>
            <template v-else-if="!desktop">
              It now shows up as a drive (RPI-RP2, RP2350 or similar). Copy the JMK firmware file onto it; the keyboard
              restarts by itself. Your settings are kept.
            </template>
          </div>
          <button v-else class="btn" :class="{ primary: outdated }" title="The keyboard is away for a few seconds and comes back by itself. Your settings are kept." data-test="update-firmware" @click="updateFirmware">
            {{ outdated || !desktop || isVirtual ? 'Update firmware' : 'Install the firmware again' }}
          </button>
        </Transition>
        <div v-if="!isVirtual && flashing === 'idle'" class="row wrap">
          <button v-if="!confirmBoot" class="btn ghost" title="Restart into update mode and stay there, without pressing the BOOT button" data-test="to-bootloader" @click="confirmBoot = true">Put into update mode</button>
          <template v-else>
            <span>
              {{ otherHalf ? 'Both halves stop' : 'The keyboard stops' }} typing and {{ otherHalf ? 'wait' : 'waits' }} as a drive until firmware is installed again. Settings are kept.
            </span>
            <button class="btn primary" data-test="to-bootloader-confirm" @click="toBootloader()">Put into update mode</button>
            <button
              class="btn danger"
              :disabled="eraseNeedsUsb"
              :title="eraseNeedsUsb ? 'Plug the other half into the computer too: erased, it can no longer be reached through the cable between the halves' : 'Wiring, layout and keymap are erased first, so the keyboard is a new one after the next install'"
              data-test="to-bootloader-erase"
              @click="toBootloader(true)"
            >
              Erase everything, then update mode
            </button>
            <button class="btn ghost" @click="confirmBoot = false">Cancel</button>
          </template>
        </div>
      </div>

      <div class="card col">
        <h2>Start over</h2>
        <p v-if="overCable" class="note" data-test="start-over-over-cable">
          This half is reached through the cable. Plug it in by USB to find its keys again or erase it.
        </p>
        <div v-if="!overCable" class="row wrap">
          <button v-if="!confirmSetup" class="btn" data-test="rerun" @click="confirmSetup = true">Find the keys again</button>
          <template v-else>
            <span>The keymap is replaced with starter letters.</span>
            <button class="btn primary" data-test="rerun-confirm" @click="session.setup = true">Run setup</button>
            <button class="btn ghost" @click="confirmSetup = false">Cancel</button>
          </template>
        </div>
        <div v-if="!overCable" class="row wrap">
          <button v-if="!confirmReset" class="btn danger" data-test="factory-reset" @click="confirmReset = true">Erase everything</button>
          <template v-else>
            <span v-if="erasesOneHalf" data-test="factory-reset-one-half">
              Only this half is here, so only it is erased. The other half keeps waiting for it until it is erased too: plug it in
              first to erase both.
            </span>
            <span v-else>Wiring, layout and keymap are erased from {{ otherHalf ? 'both halves' : 'the keyboard' }}.</span>
            <button class="btn danger" data-test="factory-reset-confirm" @click="factoryReset">Erase</button>
            <button class="btn ghost" @click="confirmReset = false">Cancel</button>
          </template>
        </div>
      </div>
    </div>

    <div class="card diagram">
      <label class="row controller">
        Controller
        <select :value="board.id" data-test="controller" @change="pickController">
          <option v-for="each in controllers" :key="each.id" :value="each.id">{{ each.name }}</option>
        </select>
      </label>
      <BoardDiagram :board="board" :roles="roles" />
      <div class="legend row">
        <span class="chip"><i class="free" />free</span>
        <span class="chip"><i style="background: var(--accent)" />rows</span>
        <span class="chip"><i style="background: #6ea8ff" />columns</span>
        <span class="chip"><i style="background: var(--ok)" />one key each</span>
        <span class="chip"><i style="background: #c58bff" />knob</span>
        <span class="chip"><i style="background: #ff8fb1" />cable</span>
        <span class="chip"><i style="background: var(--danger)" />protected</span>
        <span v-if="hasPointers" class="chip"><i style="background: #3cc8b4" />trackball / trackpad</span>
        <span v-if="session.settings.display" class="chip"><i style="background: #e0c341" />display</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Trackballs and trackpads: one card, a section per kind. */
/* A child component's root takes this component's scope, so these reach the sections. */
.pointers > section {
  border-top: 1px solid var(--line);
  padding-top: 12px;
}

.pointers > section :is(h3) {
  margin: 0;
}

.hardware {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(280px, 420px);
  gap: 18px;
  align-items: start;
}

.halves-bar {
  grid-column: 1 / -1;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.halves-switch {
  min-width: 240px;
}

.hardware > .col {
  gap: 18px;
}

.small {
  font-size: 0.85rem;
}

.wrap {
  flex-wrap: wrap;
}

input[type='range'] {
  accent-color: var(--accent);
}

.diagram {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}

.controller {
  gap: 8px;
}

.legend {
  flex-wrap: wrap;
  justify-content: center;
}

.legend i {
  width: 9px;
  height: 9px;
  border-radius: 50%;
}

/* As BoardDiagram draws a free pad: a bare ring. */
.legend i.free {
  box-sizing: border-box;
  border: 2px solid #d4a017;
}

@media (max-width: 900px) {
  .hardware {
    grid-template-columns: 1fr;
  }
}
</style>
