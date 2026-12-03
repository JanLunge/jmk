<script setup lang="ts">
// How far a keyboard has got on its way into the app, as one picture that
// changes shape instead of being swapped. With nothing plugged in it offers
// both kinds of keyboard to choose from; then it shows the one thing to do
// next where it is done: the cable between the halves, a USB plug waiting
// over its socket, the firmware filling the keys.
import { computed } from 'vue'

export interface PictureBoard {
  label: string
  /** absent: not seen yet. new: seen, no firmware. old: firmware too old for this. */
  state: 'absent' | 'new' | 'installing' | 'old' | 'ready' | 'unplugged'
  /** A line under the board; a default per state otherwise. */
  note?: string
  progress?: number
}

const props = defineProps<{
  /** The boards that are plugged in, at most two. */
  boards: PictureBoard[]
  /** What is being set up, where the boards alone do not say: one board may be the first half of two. */
  kind?: 'single' | 'split'
  /** What to do next, shown where it is done: join the halves, or plug in the next USB cable. */
  prompt?: 'join' | 'usb'
  /** Point out the BOOT button of the board that is waited for. */
  boot?: boolean
  /** The cable between two boards: not looked for, being looked for, found, or looked for in vain. */
  cable?: 'idle' | 'searching' | 'found' | 'none'
  /** The halves talk by Bluetooth: waves between them in place of a cable. */
  radio?: boolean
  progress?: number
}>()
const emit = defineEmits<{ choose: [kind: 'single' | 'split'] }>()

const NOTES: Record<PictureBoard['state'], string> = {
  absent: '',
  new: 'found · no firmware yet',
  installing: 'installing the firmware…',
  old: 'firmware needs an update',
  ready: 'firmware is running',
  unplugged: 'unplugged',
}

const W = 780
const MID = W / 2
const BOARD = 190
/** The top edge of a board, and of the controller that sticks out over it. */
const TOP = 96
const PORT = TOP - 12
const COMPUTER = 34
const count = computed(() => props.boards.length)
/** Nothing says yet which kind of keyboard this is: both are offered. */
const layout = computed(() => (count.value > 1 || props.kind === 'split' ? 'split' : count.value === 1 || props.kind === 'single' ? 'single' : 'choose'))
/** How far each end of the cable has grown towards the middle, 0 to 100. */
const reach = computed(() => Math.round(Math.min(1, Math.max(0.04, props.progress ?? 0)) * 100))

interface Slot {
  id: 'single' | 'first' | 'second'
  x: number
  shown: boolean
  /** Where on the board its controller sits, and where its USB cable meets the computer. */
  port: number
  socket: number
  board: PictureBoard
  /** Which corner the tick sits on. */
  tick: number
}

const ghost: PictureBoard = { label: '', state: 'absent' }
// The same three boards are always there; only where they stand and whether
// they show changes, so a change of state is a movement.
const slots = computed<Slot[]>(() => {
  const [a, b] = props.boards
  if (layout.value === 'choose') {
    return [
      { id: 'single', x: 30, shown: true, port: 95, socket: MID - 50, board: ghost, tick: 0 },
      { id: 'first', x: 304, shown: true, port: 150, socket: MID, board: ghost, tick: 0 },
      { id: 'second', x: 560, shown: true, port: 40, socket: MID + 50, board: ghost, tick: BOARD },
    ]
  }
  if (layout.value === 'single') {
    // One board is the keyboard in one piece until something says otherwise:
    // that picture moves to the middle, and the two halves step back. They
    // wait behind it, so that a second board unfolds from where the first stands.
    const x = MID - BOARD / 2
    return [
      { id: 'single', x, shown: true, port: 95, socket: MID, board: a ?? ghost, tick: 0 },
      { id: 'first', x, shown: false, port: 95, socket: MID, board: ghost, tick: 0 },
      { id: 'second', x, shown: false, port: 95, socket: MID, board: ghost, tick: BOARD },
    ]
  }
  return [
    { id: 'single', x: MID - 45 - BOARD, shown: false, port: 150, socket: MID - 40, board: ghost, tick: 0 },
    { id: 'first', x: MID - 45 - BOARD, shown: true, port: 150, socket: MID - 40, board: a ?? ghost, tick: 0 },
    { id: 'second', x: MID + 45, shown: true, port: 40, socket: MID + 40, board: b ?? ghost, tick: BOARD },
  ]
})
const first = computed(() => slots.value[1])
const second = computed(() => slots.value[2])
const live = (slot: Slot) => slot.board.state !== 'absent' && slot.board.state !== 'unplugged'
/** The board whose USB cable is asked for: the first one that is shown and not there yet. */
const awaited = computed(() => (props.prompt === 'usb' ? slots.value.find((slot) => slot.shown && slot.board.state === 'absent')?.id : undefined))
/** A plug that is asked for hangs over its socket; one that is in sits on it. */
const plugY = (slot: Slot) => (live(slot) ? PORT - 9 : PORT - 34)
/** How far a plug that is asked for dips towards its socket. */
const DIP = 13
/**
 * The USB cable hangs from the computer and ends in the plug. With the plug
 * lower by `dip` it is drawn out with it: the plug's end follows all the
 * way, the bend above it most of the way, the end at the computer stays.
 */
const wire = (slot: Slot, dip = 0) => {
  const x = slot.x + slot.port
  const y = plugY(slot) - 9 + dip
  return `M${x},${y} C${x},${y - 18 - dip * 0.35} ${slot.socket},${COMPUTER + 22 + dip * 0.5} ${slot.socket},${COMPUTER}`
}
/** At rest, and drawn down with a plug that dips: the two shapes the cable moves between. */
const wireStyle = (slot: Slot) => ({ d: `path('${wire(slot)}')`, '--rest': `path('${wire(slot)}')`, '--drawn': `path('${wire(slot, DIP)}')` })
const wired = (slot: Slot) => slot.shown && layout.value !== 'choose' && (live(slot) || awaited.value === slot.id || slot.board.state === 'unplugged')

/** The cable runs between the inner edges of the two halves. */
const span = computed(() => {
  const from = first.value.x + BOARD
  const to = second.value.x
  const middle = (from + to) / 2
  const y = TOP + 62
  const sag = Math.min(26, (to - from) / 4)
  return {
    whole: `M${from},${y} C${from + sag},${y + sag} ${to - sag},${y + sag} ${to},${y}`,
    left: `M${from},${y} C${from + sag / 2},${y + sag / 2} ${middle - sag / 2},${y + sag * 0.75} ${middle},${y + sag * 0.75}`,
    right: `M${to},${y} C${to - sag / 2},${y + sag / 2} ${middle + sag / 2},${y + sag * 0.75} ${middle},${y + sag * 0.75}`,
    middle,
    low: y + sag * 0.75,
  }
})
/** Radio waves leaving the inner edge of each half, towards the other one. */
const waves = computed(() => {
  const from = first.value.x + BOARD
  const to = second.value.x
  const y = TOP + 62
  const far = Math.min(40, (to - from) / 2 - 16)
  return [0.4, 0.7, 1].flatMap((part, step) => {
    const r = far * part
    const dx = r * 0.72
    const dy = r * 0.69
    return [
      { step, d: `M${from + 5 + dx},${y - dy} A${r},${r} 0 0 1 ${from + 5 + dx},${y + dy}` },
      { step, d: `M${to - 5 - dx},${y - dy} A${r},${r} 0 0 0 ${to - 5 - dx},${y + dy}` },
    ]
  })
})
const KEYS = 15
const keys = [...Array(KEYS).keys()].map((n) => ({ x: 13 + (n % 5) * 34, y: TOP + 22 + Math.floor(n / 5) * 30 }))
/** The firmware fills the keys one by one, as far as the copy has got. */
const filled = (slot: Slot, n: number) => slot.board.state === 'installing' && (slot.board.progress ?? 0) * KEYS > n
/** Copying with no word on how far it is: the keys run a wave instead. */
const busy = (slot: Slot) => slot.board.state === 'installing' && slot.board.progress === undefined
const percent = (slot: Slot) => Math.round(Math.min(1, slot.board.progress ?? 0) * 100)
const noteOf = (slot: Slot) =>
  slot.board.note ?? (slot.board.state === 'installing' && slot.board.progress !== undefined && slot.board.progress < 1 ? `installing the firmware… ${percent(slot)}%` : NOTES[slot.board.state])
const path = (d: string) => ({ d: `path('${d}')` })
</script>

<template>
  <svg
    class="picture"
    :class="['layout-' + layout, 'count-' + count, 'cable-' + (cable ?? 'idle'), { joining: prompt === 'join' }]"
    :viewBox="`0 0 ${W} 262`"
    role="img"
    data-test="split-picture"
    :data-layout="layout"
  >
    <!-- The computer and the USB cables to it only appear once it is clear what is plugged into it. -->
    <g class="fade" :class="{ gone: layout === 'choose' }">
      <rect class="computer" :x="MID - 96" y="6" width="192" :height="COMPUTER - 6" rx="8" />
      <text class="small" :x="MID" y="24" text-anchor="middle">this computer</text>
    </g>

    <path v-for="slot in slots" :key="'w' + slot.id" class="wire usb" :class="{ off: !live(slot), gone: !wired(slot) }" :style="wireStyle(slot)" />

    <!-- The cable between the halves, and the search for it growing in from both ends. -->
    <path class="wire cable" :class="{ gone: layout === 'single' || radio, found: cable === 'found' && layout === 'split', ask: prompt === 'join' }" :style="path(span.whole)" />
    <path class="wire reach" :class="{ gone: cable !== 'searching' || radio }" pathLength="100" :style="{ ...path(span.left), strokeDashoffset: 100 - reach }" />
    <path class="wire reach" :class="{ gone: cable !== 'searching' || radio }" pathLength="100" :style="{ ...path(span.right), strokeDashoffset: 100 - reach }" />
    <g class="waves fade" :class="{ gone: !radio || count !== 2, found: cable === 'found' }" data-test="picture-radio">
      <path v-for="(wave, index) in waves" :key="index" class="wave-arc" :style="{ animationDelay: wave.step * 0.22 + 's' }" :d="wave.d" />
    </g>
    <g class="tick fade" :class="{ gone: !(cable === 'found' && count === 2) }" :style="{ transform: `translate(${span.middle}px, ${radio ? TOP + 62 : span.low}px)` }" data-test="picture-cable-found" :data-found="cable === 'found' && count === 2">
      <circle r="11" />
      <path d="M-5,0 l3.5,3.5 l6,-7" />
    </g>
    <text class="small fade" :class="{ gone: !(cable === 'none' && count === 2) }" :x="MID" :y="span.low + 22" text-anchor="middle">no cable found</text>
    <text class="small ask-label fade" :class="{ gone: prompt !== 'join' }" :x="span.middle" :y="span.low + 24" text-anchor="middle">their cable</text>

    <g
      v-for="slot in slots"
      :key="slot.id"
      class="board"
      :class="[slot.board.state, { gone: !slot.shown, awaited: awaited === slot.id, busy: busy(slot), restarting: slot.board.state === 'installing' && (slot.board.progress ?? 0) >= 1 }]"
      :style="{ transform: `translateX(${slot.x}px)` }"
      :data-test="'picture-board-' + slot.id"
      :data-state="slot.shown ? slot.board.state : 'hidden'"
    >
      <rect class="case" x="0" :y="TOP" :width="BOARD" height="118" rx="14" />
      <g class="controller" :style="{ transform: `translateX(${slot.port}px)` }">
        <rect class="chip" x="-22" :y="PORT" width="44" height="26" rx="4" />
        <rect class="socket" x="-8" :y="PORT - 3" width="16" height="7" rx="2" />
        <!-- The button that puts a board without firmware into the mode in which it takes one. -->
        <g class="boot fade" :class="{ gone: !(boot && awaited === slot.id) }">
          <circle class="ring" cx="13" :cy="PORT + 16" r="5" />
          <circle class="button" cx="13" :cy="PORT + 16" r="3.5" />
          <text class="small tag" x="30" :y="PORT + 20">BOOT</text>
        </g>
      </g>
      <g v-for="(key, n) in keys" :key="n" class="key" :class="{ filled: filled(slot, n) }" :style="{ '--n': n }">
        <rect class="dot" :x="key.x" :y="key.y" width="28" height="24" rx="5" />
        <rect class="face" :x="key.x + 2" :y="key.y + 1" width="24" height="18" rx="4" />
      </g>
      <!-- The USB plug: over its socket while it is asked for, on it once the board is there. -->
      <g class="plug" :class="{ gone: !wired(slot), off: !live(slot) }" :style="{ transform: `translate(${slot.port}px, ${plugY(slot)}px)` }">
        <g class="bob">
          <rect class="shell" x="-11" y="-9" width="22" height="14" rx="3" />
          <rect class="tip" x="-6" y="5" width="12" height="5" rx="1.5" />
        </g>
      </g>
      <g class="tick fade" :class="{ gone: slot.board.state !== 'ready' }" :style="{ transform: `translate(${slot.tick}px, ${TOP}px)` }">
        <circle r="11" />
        <path d="M-5,0 l3.5,3.5 l6,-7" />
      </g>
      <text class="name" :x="BOARD / 2" y="236" text-anchor="middle">{{ slot.board.label }}</text>
      <text class="small" :x="BOARD / 2" y="253" text-anchor="middle">{{ noteOf(slot) }}</text>
    </g>

    <!-- With nothing plugged in: the two kinds of keyboard, to pick from. -->
    <g class="fade choices" :class="{ gone: layout !== 'choose' }">
      <text class="name" x="125" y="240" text-anchor="middle">One piece</text>
      <text class="small" x="262" y="160" text-anchor="middle">or</text>
      <text class="name" x="527" y="240" text-anchor="middle">Two halves and their cable</text>
      <rect class="pick" x="14" y="70" width="222" height="184" rx="16" role="button" :tabindex="layout === 'choose' ? 0 : -1" aria-label="One piece" data-test="pick-single" @click="emit('choose', 'single')" @keydown.enter.space.prevent="emit('choose', 'single')" />
      <rect class="pick" x="288" y="70" width="478" height="184" rx="16" role="button" :tabindex="layout === 'choose' ? 0 : -1" aria-label="Two halves and their cable" data-test="pick-split" @click="emit('choose', 'split')" @keydown.enter.space.prevent="emit('choose', 'split')" />
    </g>
  </svg>
</template>

<style scoped>
.picture {
  --move: 0.55s cubic-bezier(0.3, 0.8, 0.2, 1);
  width: 100%;
  max-width: 1000px;
  height: auto;
  display: block;
  overflow: visible;
}

.computer {
  fill: var(--bg);
  stroke: var(--line);
  stroke-width: 1.5;
}

.small {
  fill: var(--muted);
  font-size: 11.5px;
}

.name {
  fill: var(--text);
  font-size: 13.5px;
  font-weight: 600;
}

.fade,
.wire,
.board,
.plug,
.controller {
  transition:
    opacity 0.35s var(--ease),
    transform var(--move),
    d var(--move),
    stroke 0.3s var(--ease);
}

.gone {
  opacity: 0;
  pointer-events: none;
}

.wire {
  fill: none;
  stroke: var(--muted);
  stroke-width: 3;
  stroke-linecap: round;
}

.wire.off,
.wire.cable {
  stroke: var(--line);
  stroke-dasharray: 4 7;
}

.wire.usb.off {
  stroke: var(--accent);
  stroke-dasharray: none;
  opacity: 0.75;
}

.wire.usb.off.gone {
  opacity: 0;
}

/* The cable of a plug that is asked for is drawn down with it, and springs back. */
.wire.usb.off:not(.gone) {
  animation: draw 1.5s var(--ease) infinite;
}

.wire.cable.found {
  stroke: var(--signal);
  stroke-dasharray: none;
}

/* Asked for: the cable between the halves runs towards the middle. */
.wire.cable.ask {
  stroke: var(--accent);
  stroke-width: 3.5;
  stroke-dasharray: 7 7;
  animation: run 0.9s linear infinite;
}

.ask-label {
  fill: var(--accent);
  font-weight: 600;
}

.wire.reach {
  stroke: var(--accent);
  stroke-width: 4;
  stroke-dasharray: 100;
  transition:
    stroke-dashoffset 0.25s linear,
    opacity 0.35s var(--ease),
    d var(--move);
}

.case {
  fill: var(--panel);
  stroke: var(--line);
  stroke-width: 1.5;
  transition:
    stroke 0.3s var(--ease),
    fill 0.3s var(--ease);
}

.chip {
  fill: #3a3d42;
  stroke: #5a5e66;
}

.socket {
  fill: #17181a;
  stroke: #5a5e66;
}

.dot {
  fill: var(--bg);
  transition: fill 0.3s var(--ease);
}

.face {
  fill: var(--cap);
  transition: fill 0.3s var(--ease);
}

.board.ready .case {
  stroke: var(--ok);
}

.board.ready .face {
  fill: var(--cap-top);
}

.board.new .case,
.board.installing .case,
.board.old .case {
  stroke: var(--accent);
}

/* A board that has just been found lands. */
.board.new .case {
  animation: found 0.5s var(--ease);
}

/* The firmware fills the keys. */
.key.filled .face {
  fill: var(--accent);
}

.board.busy .face {
  animation: wave 1.2s ease-in-out infinite;
  animation-delay: calc(var(--n) * 0.06s);
}

.board.restarting .face {
  fill: var(--accent);
  animation: breathe 1.1s ease-in-out infinite;
}

.board.absent:not(.gone),
.board.unplugged:not(.gone) {
  opacity: 0.6;
}

.board.absent.awaited:not(.gone) {
  opacity: 0.95;
}

.board.absent .case,
.board.unplugged .case {
  stroke-dasharray: 5 6;
}

.shell {
  fill: #4a4e55;
  stroke: #6a6f78;
}

.tip {
  fill: #b9bcc2;
}

.plug.off .shell {
  fill: var(--accent);
  stroke: var(--accent);
}

/* Waiting to be plugged in: the plug dips towards its socket again and again. */
.plug.off:not(.gone) .bob {
  animation: dip 1.5s var(--ease) infinite;
}

.boot .button {
  fill: var(--accent);
}

.boot .ring {
  fill: none;
  stroke: var(--accent);
  stroke-width: 1.5;
  transform-box: fill-box;
  transform-origin: center;
  animation: ring 1.4s ease-out infinite;
}

.tag {
  fill: var(--accent);
  font-weight: 700;
  font-size: 10.5px;
  letter-spacing: 0.06em;
}

.tick circle {
  fill: var(--ok);
}

.tick path {
  fill: none;
  stroke: var(--accent-ink);
  stroke-width: 2.4;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* The two kinds to pick from: each lights up under the pointer. */
.pick {
  fill: transparent;
  stroke: transparent;
  stroke-width: 1.5;
  cursor: pointer;
  transition:
    fill 0.2s var(--ease),
    stroke 0.2s var(--ease);
}

.pick:focus-visible {
  outline: none;
  stroke: var(--accent);
}

.pick:hover {
  fill: var(--accent-soft);
  stroke: var(--accent);
}

.wave-arc {
  fill: none;
  stroke: var(--accent);
  stroke-width: 3;
  stroke-linecap: round;
  opacity: 0.15;
  animation: beam 1.3s var(--ease) infinite;
}

.waves.found .wave-arc {
  stroke: var(--signal);
  opacity: 0.9;
  animation: none;
  transition: opacity 0.35s var(--ease);
}

@keyframes beam {
  0%,
  100% {
    opacity: 0.15;
  }
  35% {
    opacity: 1;
  }
}

@keyframes run {
  to {
    stroke-dashoffset: -14;
  }
}

@keyframes dip {
  0%,
  100% {
    transform: translateY(0);
  }
  45%,
  60% {
    transform: translateY(13px);
  }
}

/* In step with the plug's dip. */
@keyframes draw {
  0%,
  100% {
    d: var(--rest);
  }
  45%,
  60% {
    d: var(--drawn);
  }
}

@keyframes ring {
  from {
    opacity: 0.9;
    transform: scale(1);
  }
  to {
    opacity: 0;
    transform: scale(3);
  }
}

@keyframes wave {
  50% {
    fill: var(--accent);
  }
}

@keyframes breathe {
  50% {
    opacity: 0.45;
  }
}

@keyframes found {
  from {
    stroke-width: 7;
  }
}
</style>
