<script setup lang="ts">
// The computers a keyboard with a radio is paired with: one in each of its
// profiles. Pairing itself is done in the computer's Bluetooth settings;
// here is which name to look for there, which profile is in use, and the
// way to make room for another computer.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { attempt } from '../lib/app'
import { BLUETOOTH_PROFILES } from '../lib/client'
import type { Wireless, WirelessStatus } from '../lib/protocol'
import type { Session } from '../lib/session'

const props = defineProps<{
  /** The half that computers connect to: the main half of a split, or the keyboard itself. */
  session: Session
}>()

const status = ref<WirelessStatus>()
const PROFILES = [...Array(BLUETOOTH_PROFILES).keys()]
/** As the keyboard names itself over Bluetooth: with the last four digits of its serial number. */
const radioName = computed(() => `JMK Keyboard ${props.session.info.uid.slice(-2).map((byte) => byte.toString(16).padStart(2, '0')).join('')}`)
const paired = (profile: number) => !!status.value && (status.value.paired & (1 << profile)) !== 0
const inUse = (profile: number) => status.value?.profile === profile

async function read() {
  if (props.session.closed) return
  // Asked every few seconds: one that goes unanswered is no news.
  status.value = await props.session.client.wireless().catch(() => status.value)
}
async function send(command: Wireless) {
  await attempt(() => props.session.client.sendWireless(command))
  // The keyboard carries it out between two radio events.
  setTimeout(read, 400)
}
const forgetting = ref(false)
async function forget() {
  forgetting.value = false
  await send('ForgetProfile')
}

/** Where the keys go right now, in words. */
const goesTo = computed(() => {
  const now = status.value
  if (!now) return ''
  const radio = `profile ${now.profile + 1} over Bluetooth`
  if (now.usb && !(now.prefer_bluetooth && now.connected)) return 'this computer, over USB'
  if (now.connected) return radio
  return paired(now.profile) ? `${radio}, once its device is in reach` : 'nowhere yet: this profile has no device'
})

// What the keyboard says about its radio, kept for looking into a pairing
// that did not work: read it from the developer console as `__pogRadioLog`.
const radioLog: string[] = []
;(globalThis as { __pogRadioLog?: string[] }).__pogRadioLog = radioLog
const logBefore = props.session.client.onLog

let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  read()
  timer = setInterval(read, 2000)
  props.session.client.onLog = (level, text) => {
    radioLog.push(`${new Date().toLocaleTimeString()} ${level} ${text}`)
    if (radioLog.length > 400) radioLog.shift()
  }
  props.session.client.watchLog(true).catch(() => {})
})
onBeforeUnmount(() => {
  clearInterval(timer)
  props.session.client.onLog = logBefore
  if (!props.session.closed) props.session.client.watchLog(false).catch(() => {})
})
</script>

<template>
  <div v-if="status" class="card col" data-test="bluetooth-card">
    <h2>Bluetooth</h2>
    <p class="muted">
      The keyboard remembers one computer, phone or tablet in each profile and talks to the one of the profile in use.
    </p>
    <ul class="profiles">
      <li v-for="profile in PROFILES" :key="profile" :class="{ on: inUse(profile) }" :data-test="'bt-profile-' + profile">
        <span class="number">{{ profile + 1 }}</span>
        <span class="state">
          <strong v-if="inUse(profile) && status.connected" class="ok">connected</strong>
          <template v-else-if="paired(profile)">paired{{ inUse(profile) ? ' · not in reach right now' : '' }}</template>
          <template v-else>empty{{ inUse(profile) ? ' · ready to pair' : '' }}</template>
        </span>
        <span class="grow" />
        <span v-if="inUse(profile)" class="chip">in use</span>
        <button v-else class="btn small ghost" :data-test="'bt-use-' + profile" @click="send({ Profile: profile })">Use</button>
      </li>
    </ul>
    <div class="col output" data-test="bt-output">
      <span>Keys go to <strong>{{ goesTo }}</strong>.</span>
      <div class="pills row" role="radiogroup" aria-label="Where the keys go while a computer is on USB">
        <button class="pill" :class="{ on: !status.prefer_bluetooth }" role="radio" :aria-checked="!status.prefer_bluetooth" title="Keys go over USB whenever the keyboard is plugged into a computer, and over Bluetooth otherwise" data-test="bt-prefer-usb" @click="send('PreferUsb')">USB when plugged in</button>
        <button class="pill" :class="{ on: status.prefer_bluetooth }" role="radio" :aria-checked="status.prefer_bluetooth" title="Keys go to the profile's device over Bluetooth also while the keyboard is plugged in, for instance to charge" data-test="bt-prefer-bluetooth" @click="send('PreferBluetooth')">Bluetooth, also when plugged in</button>
      </div>
      <span class="muted small">The choice lasts until the keyboard restarts; then it is USB when plugged in again.</span>
    </div>
    <div v-if="!paired(status.profile)" class="note" data-test="bt-pair-hint">
      <strong>Ready to pair.</strong> Open the Bluetooth settings of the computer and pick
      <strong class="mono">{{ radioName }}</strong>. The cable can stay in.
    </div>
    <div v-else class="row wrap">
      <button v-if="!forgetting" class="btn" data-test="bt-forget" @click="forgetting = true">Pair another computer here…</button>
      <template v-else>
        <span>
          Profile {{ status.profile + 1 }} forgets its computer, and any other can pair there. On the old computer, remove
          <span class="mono">{{ radioName }}</span> from the Bluetooth settings too, or it keeps trying.
        </span>
        <button class="btn danger" data-test="bt-forget-confirm" @click="forget">Forget it</button>
        <button class="btn ghost" @click="forgetting = false">Cancel</button>
      </template>
    </div>
    <p class="muted small">
      A computer that was removed from the keyboard, or that removed the keyboard, cannot connect again until both have forgotten each other.
    </p>
  </div>
</template>

<style scoped>
.profiles {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 6px;
}

.profiles li {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  min-height: 42px;
}

.profiles li.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.number {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: var(--panel-2);
  font-size: 0.78rem;
  font-weight: 600;
}

.ok {
  color: var(--ok);
}

.output {
  gap: 8px;
}

.pills {
  gap: 6px;
  flex-wrap: wrap;
}

.pill {
  padding: 6px 12px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--panel-2);
  color: var(--text);
  cursor: pointer;
}

.pill.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
</style>
