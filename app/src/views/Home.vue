<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch, watchEffect } from 'vue'
import { arrivals, installArrival, updateDue, updateNeedsUsb } from '../lib/firmware'
import SplitPicture, { type PictureBoard } from '../components/SplitPicture.vue'
import SetupGuide from '../components/SetupGuide.vue'
import { isConfigured, role } from '../lib/session'
import KeyboardView from '../components/KeyboardView.vue'
import { app, benchOf, connectUsb, openDemo, reconnectUsb } from '../lib/app'
import { DEMOS } from '../lib/demos'
import { appUpdate, desktop, type KeyboardAccess } from '../lib/desktop'
import { usbSupported } from '../lib/transport'

const canUsb = usbSupported()

// Linux keeps programs from a keyboard's settings until a udev rule lets
// them in. The desktop app sees a keyboard it is kept from and can install
// the rule; a browser cannot tell, so there it is a line of advice.
const access = ref<KeyboardAccess>()
const allowing = ref(false)
const allowProblem = ref('')
const byHand = ref(false)
const linuxBrowser = !desktop && canUsb && /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent)
async function lookAtAccess() {
  access.value = await desktop!.access().catch(() => undefined)
}
if (desktop?.platform === 'linux') {
  lookAtAccess()
  const timer = setInterval(() => allowing.value || lookAtAccess(), 2000)
  onBeforeUnmount(() => clearInterval(timer))
}
async function allow() {
  allowing.value = true
  allowProblem.value = ''
  try {
    const problem = await desktop!.allowAccess()
    if (problem && problem !== 'dismissed') {
      allowProblem.value = problem
      byHand.value = true
    }
    await lookAtAccess()
    if (!access.value?.blocked) await reconnectUsb()
  } finally {
    allowing.value = false
  }
}
const copied = ref(false)
async function copyCommand() {
  await navigator.clipboard.writeText(access.value?.command ?? '')
  copied.value = true
  setTimeout(() => (copied.value = false), 1500)
}

// Putting JMK on a board for the first time (desktop app only).
const installing = ref<'idle' | 'waiting' | 'done'>('idle')
const installError = ref('')
/**
 * Boards seen without firmware since this screen opened. They stay in the
 * picture while they restart as keyboards, so nothing blinks out between
 * the firmware going on and the setup opening.
 */
const seen = reactive(new Map<string, string>())
watch(
  arrivals,
  (now) => {
    now.forEach((arrival) => seen.set(arrival.key, arrival.model))
    // Unplugged again before anything was installed.
    if (installing.value === 'idle') for (const key of [...seen.keys()]) if (!now.some((arrival) => arrival.key === key)) seen.delete(key)
  },
  { immediate: true },
)

/** The firmware is being copied and the boards are on their way back. */
const copying = ref(false)

async function install() {
  installing.value = 'waiting'
  installError.value = ''
  const before = new Set(app.sessions.map((session) => session.id))
  // Two new boards at once are most likely the halves of one keyboard:
  // their setup opens once both are ready, not after the first.
  copying.value = true
  let problem = ''
  try {
    await Promise.all(arrivals.value.map(installArrival))
  } catch (error) {
    // A board restarts the moment the last block arrives, and the copy can
    // end in an error ("interrupted") although it went through. Whether it
    // did shows once the boards come back as keyboards.
    problem = error instanceof Error ? error.message : String(error)
  }
  // The boards restart as JMK keyboards and open by themselves.
  installing.value = 'done'
  // The boards come back one by one, seconds after the copy. Two that were
  // flashed together are most likely the halves of one keyboard: wait for
  // both, so their setup opens once and as a pair.
  const expected = seen.size
  const back = () => app.sessions.filter((session) => !before.has(session.id) && !session.closed)
  // After an error, a board still waiting for its firmware a few seconds on did not get it.
  const failed = (waited: number) => !!problem && waited >= 3000 && arrivals.value.length > 0
  for (let waited = 0; back().length < expected && !failed(waited) && waited < 15_000; waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  // Gone quiet: no error, and no keyboard either. Not when Linux keeps the
  // app from one that did come back; the note about that says what to do.
  if (!problem && !back().length && !access.value?.blocked) {
    problem = `The firmware was copied, but the ${expected > 1 ? 'boards have' : 'board has'} not come back as a keyboard. Unplug the USB cable and plug it back in.`
  }
  if (problem && (arrivals.value.length || !back().length)) {
    installing.value = 'idle'
    installError.value = problem
    // Those that came back are keyboards now and listed as such.
    for (const key of [...seen.keys()]) if (!arrivals.value.some((arrival) => arrival.key === key)) seen.delete(key)
  }
  copying.value = false
  if (!app.currentId && back().length) app.currentId = back()[0].id
}

/** What the top of the page is about, decided by what is plugged in. */
const stage = computed(() => (!seen.size ? 'waiting' : installing.value === 'done' && !arrivals.value.length ? 'installed' : 'install'))
/**
 * One piece or two halves, as chosen on the picture. Nothing has to be
 * chosen: a board that is plugged in is found either way. Chosen, the screen
 * leads through the plugging in one cable at a time.
 */
const intent = ref<'single' | 'split'>()
/** The halves of a split are joined by their cable, as the user says: that comes first, while nothing has power. */
const joined = ref(false)
/**
 * Boards that run JMK already and are in their setup, there beside one that
 * waits for its firmware: most likely the other half, which needs none.
 */
const inSetup = computed(() => {
  // They count beside a board without firmware, and whenever two halves were said to come: then
  // the first half waits here for the second, whether it has firmware already or not.
  if (!seen.size && intent.value !== 'split') return []
  // On the same desk only: a virtual board and a real one are never the halves of one keyboard.
  const desks = new Set(arrivals.value.map((arrival) => arrival.virtual?.bench))
  return app.sessions.filter((session) => !session.closed && !isConfigured(session) && (!desks.size || desks.has(benchOf(session))))
})
/** Everything that is plugged in and new: the boards without firmware and those in their setup. */
const here = computed(() => seen.size + inSetup.value.length)
const kind = computed(() => (here.value > 1 ? 'split' : intent.value))
/** One half is here and the other is waited for. */
const oneOfTwo = computed(() => kind.value === 'split' && here.value === 1 && installing.value === 'idle')
/** The one thing to do now, which the words say and the picture shows. */
const act = computed(() => {
  if (stage.value === 'installed') return 'installed'
  if (installing.value === 'waiting') return 'installing'
  if (oneOfTwo.value) return 'other-half'
  if (stage.value === 'install') return 'found'
  if (kind.value === 'split') return joined.value ? 'first-half' : 'join'
  return kind.value === 'single' ? 'plug' : 'choose'
})
const prompt = computed(() => (act.value === 'join' ? 'join' : act.value === 'plug' || act.value === 'first-half' || act.value === 'other-half' ? 'usb' : undefined))
/**
 * The keyboards that are open already are listed above the picture, until one
 * kind is chosen: from then on the screen is about the new keyboard alone.
 * They stay in the bar at the side.
 */
const listing = computed(() => app.sessions.length > 0 && !intent.value)
function choose(to: 'single' | 'split' | undefined) {
  intent.value = to
  joined.value = false
}
// Back with nothing plugged in after an install: the next keyboard starts from the choice again.
watch(stage, (now, was) => now === 'waiting' && was !== 'waiting' && choose(undefined))
// While a board waits here for its firmware, a keyboard that opens (the
// other half of a split, say, running on power from the cable between the
// halves) is listed above instead of taking the screen away from it.
// Nor does the first of two halves open its setup before the second is there.
watchEffect(() => (app.holding = copying.value || stage.value === 'install' || intent.value === 'split'))
// Two halves that both run JMK already need nothing installed: with the second one there, their setup opens.
watch(
  () => intent.value === 'split' && !seen.size && inSetup.value.length > 1,
  (both) => both && (app.currentId = inSetup.value[0].id),
)
/** Not waiting for a second half after all: the one that is here is set up by itself. */
function aloneAfterAll() {
  const [only] = inSetup.value
  if (seen.size) return install()
  intent.value = undefined
  if (only) app.currentId = only.id
}
onBeforeUnmount(() => (app.holding = false))
const arriving = computed<PictureBoard[]>(() => {
  const name = (index: number, model: string) => (kind.value === 'split' ? (index ? 'second half' : 'first half') : model)
  const fresh = [...seen.entries()].map(([key, model], index): PictureBoard => {
    const arrival = arrivals.value.find((each) => each.key === key)
    if (!arrival) return { label: name(index, model), state: 'installing', progress: 1, note: 'restarting as a keyboard…' }
    return { label: name(index, model), state: arrival.progress !== undefined || installing.value === 'waiting' ? 'installing' : 'new', progress: arrival.progress }
  })
  const running = inSetup.value.map((_, index): PictureBoard => ({ label: name(seen.size + index, ''), state: 'ready', note: 'firmware is running · in setup' }))
  return [...fresh, ...running].slice(0, 2)
})
const helping = ref(false)
/** The list of virtual keyboards is open. */
const trying = ref(false)
const steps = computed(() => (kind.value === 'split' ? ['Plug in', 'Firmware', 'Find the cable', 'Find the keys'] : ['Plug in', 'Firmware', 'Find the keys']))
/** One line on what an open keyboard is, so it is clear the app has seen it. */
function describe(session: (typeof app.sessions)[number]): string {
  if (session.closed) return session.restarting ? 'restarting…' : 'unplugged'
  if (!isConfigured(session)) return 'new, not set up yet'
  const kind = role(session) === 'single' ? '' : 'half of a split, '
  return `${kind}${session.settings.layout.filter((key) => key.w > 0).length} keys`
}
const serial = (session: (typeof app.sessions)[number]) =>
  session.info.uid.slice(-2).map((byte) => byte.toString(16).padStart(2, '0')).join('')
// Both halves of the split side by side, the right one moved over.
const previews = computed(() =>
  DEMOS.map((demo) => ({
    demo,
    layout: demo.halves.flatMap((half, index) => half.keys.map((key) => ({ ...key, x: key.x + index * 640 }))),
  })),
)
</script>

<template>
  <div class="home">
    <SetupGuide :steps="steps" :current="stage === 'waiting' ? 0 : 1" />
    <div class="side col">
      <div class="setup-fill" :class="{ listed: listing }">
        <Transition name="rise">
          <div v-if="access?.blocked" class="note warn access col" data-test="linux-access">
            <div class="row">
              <div class="col grow">
                <strong>Linux keeps POG from your keyboard.</strong>
                <span class="small">Allow it once with your password.</span>
              </div>
              <button class="btn primary" :disabled="allowing" data-test="linux-allow" @click="allow">{{ allowing ? 'Waiting…' : 'Allow' }}</button>
            </div>
            <span v-if="allowProblem" class="small" data-test="linux-problem">{{ allowProblem }} Run this in a terminal instead:</span>
            <button v-else-if="!byHand" class="link small by-hand" @click="byHand = true">Or do it yourself in a terminal</button>
            <div v-if="byHand" class="row command">
              <code class="mono small grow" data-test="linux-command">{{ access.command }}</code>
              <button class="btn small ghost" @click="copyCommand">{{ copied ? 'Copied' : 'Copy' }}</button>
            </div>
          </div>
        </Transition>
        <!-- Keyboards that are open already come first: they are what you came back for. -->
        <Transition name="rise">
        <section v-if="listing" class="col open" data-test="found-boards">
          <h2>Your keyboards</h2>
          <TransitionGroup name="pop" tag="div" class="found-list col">
            <button v-for="session in app.sessions" :key="session.id" class="found-row card row" :data-test="'found-' + session.id" @click="app.currentId = session.id">
              <span class="status" :class="{ off: session.closed }" />
              <div class="col">
                <strong>{{ session.settings.meta.name || session.demo?.label || session.transport.label }}</strong>
                <span class="muted small">
                  {{ describe(session) }} · firmware {{ session.info.firmware.join('.') }}
                  <template v-if="updateDue(session)"> · <span class="due" data-test="found-update-due">update ready, open to install</span></template>
                  <template v-else-if="updateNeedsUsb(session)"> · <span class="due">update ready, plug it in by USB to install</span></template>
                  <template v-if="session.transport.kind === 'cable'"> · over the cable</template>
                  <template v-if="session.transport.kind === 'usb' || session.transport.kind === 'bluetooth'"> · serial …{{ serial(session) }}</template>
                </span>
              </div>
              <span class="grow" />
              <span class="chip" :class="{ accent: session.setup }">{{ session.setup ? 'Continue setup' : 'Open' }}</span>
            </button>
          </TransitionGroup>
        </section>
        </Transition>

        <!-- One thing to do at a time, chosen by what is plugged in. The picture stays and changes with it. -->
        <section class="setup-stage" :class="{ quiet: listing }">
          <Transition name="words" mode="out-in">
            <div :key="act + seen.size" class="words" :data-test="stage === 'install' ? 'found-boot' : undefined" :data-act="act">
              <template v-if="act === 'installing'">
                <h1>Installing the firmware…</h1>
                <p class="muted lead">Nothing to do. Leave the cables in for these few seconds.</p>
              </template>
              <template v-else-if="act === 'installed'">
                <h1>Installed.</h1>
                <p class="muted lead">{{ seen.size > 1 ? 'The boards are' : 'The board is' }} restarting. The setup opens in a moment…</p>
              </template>
              <template v-else-if="act === 'other-half'">
                <h1>Now the other half.</h1>
                <p class="muted lead">Found the first one. Give the second half its own USB cable too, just for the setup.</p>
                <button v-if="!seen.size" class="link small again" data-test="half-alone" @click="aloneAfterAll">Set up this half alone</button>
              </template>
              <template v-else-if="act === 'found'">
                <h1>{{ here > 1 ? 'Found both halves.' : 'Found your board.' }}</h1>
                <p class="muted lead">
                  {{ seen.size > 1 ? 'There is no firmware on them yet.' : here > 1 ? 'One of them has no firmware yet.' : 'There is no firmware on it yet.' }}
                  Installing it takes a few seconds.
                </p>
              </template>
              <template v-else-if="act === 'join'">
                <h1>First, join the two halves.</h1>
                <p class="muted lead">With the cable that runs between them, before anything is plugged into the computer.</p>
              </template>
              <template v-else-if="act === 'first-half'">
                <h1>Plug a USB cable into one half.</h1>
                <p class="muted lead">Either one. It shows up here by itself.</p>
              </template>
              <template v-else>
                <h1>{{ app.sessions.length ? 'Plug in another keyboard.' : 'Plug in your keyboard.' }}</h1>
                <p class="muted lead">
                  <template v-if="!desktop">Then connect it below.</template>
                  <template v-else-if="act === 'plug'">With its USB cable, into this computer. It shows up here by itself.</template>
                  <template v-else>Is it one piece, or two halves?</template>
                </p>
              </template>
            </div>
          </Transition>
          <!-- Above the picture: below it, a small window hides it. -->
          <p v-if="installError" class="note warn" data-test="install-error">{{ installError }}</p>
          <SplitPicture :boards="arriving" :kind="kind" :prompt="prompt" :boot="helping" cable="idle" @choose="choose" />
          <div class="below col">
            <Transition name="words" mode="out-in">
              <span v-if="act === 'choose'" key="choose" class="muted small">Click the one that is yours. Or just plug it in.</span>
              <div v-else-if="act === 'join'" key="join" class="col join">
                <p class="split-first small" data-test="split-first">
                  <strong>Only while nothing has power.</strong> Plugging that cable in or pulling it out later, with a USB cable
                  connected, can short its contacts.
                </p>
                <button class="btn primary" data-test="halves-joined" @click="joined = true">They are joined</button>
              </div>
              <div v-else-if="act === 'found' && here === 1 && !intent" key="more" class="row kinds">
                <button class="chip pick" data-test="has-other-half" @click="choose('split'), (joined = true)">It is one half of two</button>
              </div>
              <div v-else-if="act === 'plug' || act === 'first-half' || act === 'other-half'" key="help" class="col join">
                <button class="btn small ghost help" data-test="boot-help" @click="helping = !helping">
                  {{ helping ? 'Hide' : 'It does not show up?' }}
                </button>
              </div>
            </Transition>
            <Transition name="rise">
              <ul v-if="helping && prompt === 'usb'" class="help-list muted small" data-test="boot-steps">
                <template v-if="act === 'other-half'">
                  <li data-test="split-boot-hint">
                    This half has power already, through the cable between the halves. Hold its <strong>BOOT</strong> button
                    and tap <strong>RESET</strong>; holding BOOT while plugging in does nothing here.
                  </li>
                  <li>A half that runs JMK already needs neither: it is in the bar at the side and can be updated from there.</li>
                  <li>Leave the cable between the halves alone while either half has power.</li>
                </template>
                <template v-else>
                  <li>
                    A new board, or one with other firmware: hold <strong>BOOT</strong> (or BOOTSEL) on its controller, plug in
                    the USB cable, let go.
                    <template v-if="!desktop">A drive appears; copy the JMK firmware file onto it. The desktop app does this for you.</template>
                  </li>
                  <li>A board that runs JMK already opens by itself: new ones in the setup, the others where you left them.</li>
                  <li>Boards with a single button (the 0xCB Helios, for one): plug in, hold the button for a full second, let go.</li>
                </template>
                <li>Try another USB cable: many carry power only.</li>
              </ul>
            </Transition>
            <button v-if="intent && stage === 'waiting' && !helping" class="link small again" data-test="kind-again" @click="choose(intent === 'split' ? 'single' : 'split')">
              {{ intent === 'split' ? 'It is one piece after all' : 'It has two halves after all' }}
            </button>
          </div>
        </section>
      </div>

      <footer class="setup-bar row">
        <template v-if="stage !== 'waiting'">
          <span class="muted small">{{ seen.size > 1 ? seen.size + ' × ' : '' }}{{ [...seen.values()][0] }}</span>
          <span class="grow" />
          <span v-if="stage === 'installed'" class="muted small">continues by itself</span>
          <button v-else class="btn" :class="oneOfTwo ? 'ghost' : 'primary'" :disabled="installing === 'waiting' || !arrivals.length" data-test="install-found" @click="install()">
            {{ installing === 'waiting' ? 'Copying…' : oneOfTwo ? 'Set up this half alone' : seen.size > 1 ? 'Install on both halves' : here > 1 ? 'Install on the new half' : 'Install the firmware' }}
          </button>
        </template>
        <template v-else>
          <span class="muted small">No board at hand?</span>
          <div class="menu-wrap">
            <button class="btn ghost" :class="{ on: trying }" data-test="demos" @click="trying = !trying">Try a virtual keyboard ▾</button>
            <Transition name="rise">
              <div v-if="trying" class="menu card col" data-test="demo-list">
                <span class="muted small">The real firmware, running inside the app. Click its keys as if you pressed them.</span>
                <div class="demos">
                  <button
                    v-for="{ demo, layout } in previews"
                    :key="demo.id"
                    class="demo"
                    :title="demo.blurb"
                    :data-test="'demo-' + demo.id"
                    @click="(trying = false), openDemo(demo)"
                  >
                    <div class="preview"><KeyboardView :layout="layout" :max-unit="14" /></div>
                    <span>{{ demo.name }}</span>
                  </button>
                </div>
              </div>
            </Transition>
          </div>
          <span class="grow" />
          <span class="muted small brand" data-test="brand">
            <strong>POG</strong> {{ appUpdate ? appUpdate.version : 'v2' }} · runs on JMK firmware
          </span>
          <button
            v-if="appUpdate && appUpdate.kind !== 'off' && appUpdate.kind !== 'ready'"
            class="btn ghost small"
            :disabled="appUpdate.kind === 'checking' || appUpdate.kind === 'downloading'"
            :title="appUpdate.kind === 'failed' ? appUpdate.message : undefined"
            data-test="check-update"
            @click="desktop?.update.check()"
          >
            {{
              appUpdate.kind === 'checking'
                ? 'Checking…'
                : appUpdate.kind === 'downloading'
                  ? `Downloading ${appUpdate.next}…`
                  : appUpdate.kind === 'current'
                    ? 'Up to date · check again'
                    : appUpdate.kind === 'failed'
                      ? 'Could not check · try again'
                      : 'Check for updates'
            }}
          </button>
          <button v-if="canUsb" class="btn" :class="{ primary: !desktop }" data-test="connect" @click="connectUsb">
            {{ desktop ? 'Look for a keyboard' : 'Connect a keyboard' }}
          </button>
          <span v-else class="muted small">This browser cannot talk to USB keyboards. Use the desktop app.</span>
          <a v-if="linuxBrowser" class="muted small" href="https://github.com/JanLunge/jmk#linux" target="_blank" rel="noopener" data-test="linux-hint">
            Not found on Linux?
          </a>
        </template>
      </footer>
    </div>
  </div>
</template>

<style scoped>
/* The one thing to do before plugging in a split: said apart, so it is not read over. */
.split-first {
  max-width: 460px;
  margin: 4px auto 0;
  padding: 8px 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  color: var(--muted);
}

.split-first strong {
  color: var(--text);
}

.split-first strong {
  color: var(--accent);
}

.kinds {
  gap: 10px;
  justify-content: center;
}

.chip.pick {
  padding: 8px 18px;
  font-size: 0.95rem;
  cursor: pointer;
  transition:
    border-color 0.15s,
    color 0.15s,
    transform 0.15s var(--ease);
}

.chip.pick:hover {
  border-color: var(--accent);
  color: var(--text);
  transform: translateY(-1px);
}

.join {
  align-items: center;
  gap: 12px;
}

.below {
  position: relative;
  width: 100%;
  align-items: center;
  gap: 10px;
}

/* Over what is below, so that opening it moves nothing. */
.below .help-list {
  position: absolute;
  top: 44px;
  left: 50%;
  translate: -50% 0;
  width: min(620px, 100%);
  z-index: 3;
  box-shadow: var(--shadow);
}

.again {
  padding: 0;
  border: 0;
  background: none;
  color: var(--muted);
  text-decoration: underline;
  cursor: pointer;
}

.side {
  flex: 1;
  min-height: 0;
}

.listed {
  gap: 32px;
}

.setup-stage.quiet h1 {
  font-size: 1.5rem;
}

.menu-wrap {
  position: relative;
}

.menu {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 0;
  width: min(560px, 80vw);
  padding: 12px;
  gap: 10px;
  z-index: 5;
  box-shadow: var(--shadow);
}

.home {
  height: 100%;
  display: flex;
  flex-direction: column;
}

.access {
  gap: 8px;
  margin-bottom: 20px;
  align-self: center;
  width: 100%;
  max-width: 640px;
}

.access .row {
  gap: 14px;
  align-items: center;
}

.access .by-hand {
  align-self: flex-start;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  text-decoration: underline;
  cursor: pointer;
}

.access code {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--panel);
  overflow-wrap: anywhere;
  user-select: all;
}

.open {
  gap: 12px;
  align-self: center;
  width: 100%;
  max-width: 640px;
  animation: arrive 0.4s var(--ease) backwards;
}

/* The stage takes whatever height is left, so the one thing to do sits in the middle of the window. */

.centre {
  align-items: center;
  text-align: center;
  gap: 14px;
  max-width: 720px;
}


.pulse {
  position: relative;
  width: 76px;
  height: 76px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  color: var(--accent);
  background: var(--accent-soft);
}

.pulse::before,
.pulse::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: 50%;
  border: 1.5px solid var(--accent);
  opacity: 0;
  animation: ring 2.6s ease-out infinite;
}

.pulse::after {
  animation-delay: 1.3s;
}

.pulse.found {
  background: var(--accent);
  color: var(--accent-ink);
  animation: land 0.5s cubic-bezier(0.3, 1.6, 0.5, 1);
}

.glyph {
  font-size: 30px;
  font-weight: 700;
  line-height: 1;
}

.big {
  padding: 13px 26px;
  font-size: 1.05rem;
  border-radius: 12px;
  margin-top: 6px;
}

.paths {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0;
  margin-top: 26px;
  width: 100%;
  text-align: left;
}

.path {
  gap: 6px;
  padding: 4px 28px;
  align-items: flex-start;
}

.path + .path {
  border-left: 1px solid var(--line);
}

.path p {
  min-height: 2.6em;
}

.tag {
  font-size: 0.74rem;
  font-weight: 600;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  color: var(--accent);
}

.help {
  margin-left: -10px;
  color: var(--muted);
}

.help-list {
  margin: 4px 0 0;
  padding: 14px 18px 14px 34px;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 6px;
  border-radius: 12px;
  background: var(--panel);
  max-width: 620px;
}

.virtual {
  gap: 12px;
  padding-top: 20px;
  border-top: 1px solid var(--line);
}

.virtual .row {
  flex-wrap: wrap;
  gap: 6px 12px;
}

.brand strong {
  color: var(--text);
  letter-spacing: 0.04em;
}

.demos {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.demo {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 16px 8px 10px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: none;
  color: var(--muted);
  font-size: 0.9rem;
  cursor: pointer;
  transition:
    transform 0.2s var(--ease),
    border-color 0.2s,
    color 0.2s;
  animation: arrive 0.5s var(--ease) backwards;
}

.demo:hover {
  transform: translateY(-2px);
  border-color: var(--accent);
  color: var(--text);
}

.preview {
  width: 92px;
  height: 40px;
  display: grid;
  place-items: center;
}

.preview :deep(svg) {
  max-height: 40px;
}

.found-list {
  gap: 10px;
}

.found-row {
  gap: 14px;
  padding: 12px 16px;
  text-align: left;
  width: 100%;
  cursor: pointer;
  transition:
    border-color 0.15s,
    transform 0.15s var(--ease);
}

.found-row .due {
  color: var(--accent);
}

.found-row:hover {
  border-color: var(--accent);
  transform: translateX(3px);
}

.found-row .col {
  gap: 2px;
}

.status {
  flex: none;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--signal);
  box-shadow: 0 0 0 4px var(--signal-soft);
}

.status.off {
  background: var(--muted);
  box-shadow: none;
}

.small {
  font-size: 0.85rem;
}

.waiting {
  color: var(--accent);
  animation: breathe 1.6s ease-in-out infinite;
}

@keyframes arrive {
  from {
    opacity: 0;
    transform: translateY(18px);
  }
}

@keyframes ring {
  0% {
    opacity: 0.55;
    transform: scale(1);
  }
  100% {
    opacity: 0;
    transform: scale(2.1);
  }
}

@keyframes land {
  from {
    transform: scale(0.5);
  }
}

@keyframes breathe {
  50% {
    opacity: 0.45;
  }
}

@media (max-width: 640px) {
  .paths {
    grid-template-columns: 1fr;
    gap: 20px;
  }
  .path + .path {
    border-left: none;
  }
}
</style>
