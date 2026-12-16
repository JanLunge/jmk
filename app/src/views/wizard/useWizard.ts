// The state of a first-time setup, shared by the wizard and its steps. The
// wizard creates it once; each step reads it with useWizard().
import { computed, inject, onBeforeUnmount, onMounted, provide, reactive, ref, watch, type InjectionKey } from 'vue'
import type { PinRole } from '../../components/BoardDiagram.vue'
import type { PictureBoard } from '../../components/SplitPicture.vue'
import { app, attempt, benchOf, cabled, pairUp, partnerOf, relink, toast } from '../../lib/app'
import { boardsFor, chipFamily, chipLabel, findBoard, genericBoard, pinLabel, pinsOfAnyShape, shapeFromPins, wirablePins } from '../../lib/boards'
import type { BootDrive } from '../../lib/desktop'
import { localPositions, type Definition } from '../../lib/definition'
import { openKeyboardFiles } from '../../lib/import'
import { arrivals as allArrivals, installArrival, installOnBoard, updateDue, updateFirmware } from '../../lib/firmware'
import { chooseLink, findWires, likelyHalf } from '../../lib/cable'
import { KeyCollector, KnobFinder } from '../../lib/collector'
import { acknowledge } from '../../lib/sound'
import { inferWiring } from '../../lib/infer'
import { moreWiringLimit } from '../../lib/client'
import { bounds, hasKey, NO_KEY, UNIT } from '../../lib/layout'
import { ALPHA_ROW_LENGTH, ALPHAS, letterActions, NUMBER_ROW, rowFrom, rowLayout, splitRows, suggestSplit } from '../../lib/starter'
import { pictureOf, suggestions, type SuggestOptions } from '../../lib/suggest'
import { keyboardsOf } from '../../lib/catalogue'
import { setModel } from '../../lib/model'
import { morph, setBoardIds } from '../../lib/morph'
import type { Action, Contact, EncoderConfig, HardwareConfig, KeyGeometry, Pin } from '../../lib/protocol'
import { LIMITS } from '../../lib/protocol'
import { addFoundTrackpads, applyDefinition, canKeepLetterRows, canLinkAnyPins, canShareWire, hasRadio, linkFor, radioLink, isConfigured, knobSpot, linkPins, pinsInUse, reserveBoardPins, splitOffset, needsRestart, restart, save, setHardware, setLayerCount, setLayout, setMeta, SPLIT_PROTOCOL, starterLayout, type Session } from '../../lib/session'

// Where each keyboard's setup had got to, so it carries on there when the
// keyboard drops off for a firmware update and comes back.
const resume = new Map<string, { step: 'board' | 'shape' | 'keys'; boardId: string }>()
/** Halves whose setup runs from the other half's wizard: their id, and the id of the half showing it. */
const led = new Map<string, string>()

interface HalfSetup {
  collector: KeyCollector
  encoders: EncoderConfig[]
  finder?: KnobFinder
}

/**
 * One side of the keyboard as the setup shows it. Two controllers have one
 * bank per board; one controller with two halves has two banks in one board,
 * split at a point in the order the keys were pressed.
 */
export interface Bank {
  id: string
  session: Session
  /** First key in the session's press order. */
  from: number
  /** End of the run, or undefined for all of the session's keys. */
  to?: number
  side: 'left' | 'right' | 'single'
}

/**
 * What a setup has found out so far, by the id of the board showing it. A
 * board that is unplugged in the middle comes back to its keys.
 */
interface Kept {
  setups: Map<string, HalfSetup>
  /** The pins the keys were found on. */
  probed: string
  firstId?: string
  secondId?: string
  cables: Map<string, { tx: Pin; rx: Pin }>
  /** Halves that are to talk by Bluetooth instead. */
  radios: Map<string, { main: boolean }>
  /** The half chosen as the main one of two that talk by Bluetooth; without a choice, the first half. */
  mainId?: string
  /** The half of each key found, oldest first, for taking the last one back. */
  history: string[]
  /** A split with one controller: the sides, where the second starts, and whether the sides are swapped. */
  oneController?: { active: boolean; at?: number; swapped: boolean }
}
const kept = new Map<string, Kept>()
/** The least time two halves with a radio are shown reaching for each other. */
const RADIO_SHOWN_MS = 1500
/** How long two halves get to find each other by radio before the setup says they did not. */
const RADIO_WAIT_MS = 20_000

/** Set up the wizard for a board, and hand it to the steps. Called once from the wizard's setup. */
export function createWizard(props: { session: Session }) {
  // Pressing the keys is the setup. The controller and the split pages are
  // side trips for boards that need them; 'result' only shows when the
  // wiring could not be read.
  const STEPS = ['board', 'shape', 'keys', 'rows', 'suggest', 'letters', 'result'] as const
  type Step = (typeof STEPS)[number]
  const resumed = resume.get(props.session.id)
  const mine: Kept = kept.get(props.session.id) ?? { setups: reactive(new Map()), probed: '', cables: new Map(), radios: reactive(new Map()), history: [] }
  kept.set(props.session.id, mine)
  const step = ref<Step>(resumed?.step ?? 'keys')
  const stepIndex = computed(() => STEPS.indexOf(step.value))
  const direction = ref<'forward' | 'back'>('forward')

  /** Steps that show the keys: between them the keys travel, and the page does not slide. */
  const KEY_STEPS: Step[] = ['keys', 'rows', 'suggest', 'letters']
  /** Steps that share one stage: the keys stay on screen and move by themselves. */
  const STAGE_STEPS: Step[] = ['keys', 'rows', 'suggest', 'letters']
  const morphing = ref(false)
  function go(to: Step) {
    direction.value = STEPS.indexOf(to) > stepIndex.value ? 'forward' : 'back'
    if (!KEY_STEPS.includes(to) || !KEY_STEPS.includes(step.value) || (STAGE_STEPS.includes(to) && STAGE_STEPS.includes(step.value))) {
      step.value = to
      return
    }
    morphing.value = true
    void morph(() => {
      step.value = to
    }, 6).finally(() => (morphing.value = false))
  }

  // --- Board -----------------------------------------------------------------
  const info = props.session.info
  const boards = computed(() => [...boardsFor(info.mcu), genericBoard(info.mcu, info.usable_pins)])
  /**
   * A chip that comes on boards of more than one shape does not say which it
   * is on. Until the pins in use tell, the smaller shape is drawn and the
   * pins of every shape are looked at.
   */
  const AUTO = 'auto'
  const shapes = boardsFor(info.mcu)
  /**
   * nRF52840 boards come in many more shapes than the catalogue knows, and
   * whole keyboards (the Glove80) carry the chip on their own board: until
   * the user picks one, every usable pin is looked at.
   */
  const openEnded = info.mcu === 'Nrf52840'
  const boardId = ref(resumed?.boardId || props.session.meta.controller || (shapes.length > 1 || openEnded ? AUTO : boards.value[0].id))
  const usedPins = computed(() =>
    [...mine.setups.values()].flatMap((setup) => [
      ...setup.collector.keys.flatMap((key) => (key.kind === 'link' ? [key.driven, key.sensed] : [key.pin])),
      ...setup.encoders.flatMap((encoder) => [encoder.a, encoder.b]),
    ]),
  )
  const settledShape = computed(() => shapeFromPins(usedPins.value))
  const resolvedId = computed(() => (boardId.value === AUTO ? (settledShape.value ?? 'generic') : boardId.value))
  /** Both halves of a split are taken to be built on the same controller. */
  const boardOf = (session: Session) => findBoard(resolvedId.value, session.info.mcu, session.info.usable_pins)
  /** Pins of a board that could carry wiring. */
  const reachable = (session: Session) =>
    boardId.value === AUTO
      ? openEnded
        ? wirablePins(genericBoard(session.info.mcu, session.info.usable_pins), session.info.usable_pins)
        : pinsOfAnyShape(session.info.mcu, session.info.usable_pins)
      : wirablePins(boardOf(session), session.info.usable_pins)
  const board = computed(() => boardOf(props.session))
  const boardName = computed(() => (boardId.value === AUTO && !settledShape.value ? `${chipLabel(info.mcu)} controller` : board.value.name))
  const reserved = reactive(new Set<Pin>(props.session.hardware.reserved_pins))

  watch(
    [step, boardId],
    () => {
      const at = step.value === 'board' || step.value === 'shape' ? step.value : 'keys'
      resume.set(props.session.id, { step: at, boardId: boardId.value })
    },
    { immediate: true },
  )

  // --- One piece or two halves ---------------------------------------------------
  const serial = (s: Session) => s.info.uid.slice(-2).map((byte) => byte.toString(16).padStart(2, '0')).join('')
  const nameOf = (s: Session) => s.meta.name || s.demo?.label || `${s.transport.label} …${serial(s)}`
  const isUsb = props.session.transport.kind === 'usb'
  const canSplit = (s: Session) => s.info.protocol >= SPLIT_PROTOCOL
  /** The app carries newer firmware than this board runs, and can install it here. */
  const stale = (s: Session) => !canSplit(s) || updateDue(s)
  /** The cable pins known for a half: just found, or set up before. */
  const cableOf = (s: Session) => s.cable ?? linkPins(s.hardware)
  /** A half that is to talk to the other one by Bluetooth: just chosen, or set up before. */
  const radioOf = (s: Session) => s.radio ?? radioLink(s.hardware)
  /** How a half reaches the other one is known. */
  const joined = (s: Session) => !!cableOf(s) || !!radioOf(s)
  /** A board that is new or in its setup: looking for a cable on it interrupts nothing. */
  const isFresh = (s: Session) => !isConfigured(s) || s.setup

  /** Other open keyboards that could be the second half. */
  const others = computed(() =>
    app.sessions.filter((s) => {
      if (s === props.session || s.closed || s.transport.kind !== props.session.transport.kind) return false
      // Virtual boards belong together only if they lie on the same bench.
      if (benchOf(s) !== benchOf(props.session)) return false
      // A half that another board's setup has taken is not free.
      const leader = led.get(s.id)
      return leader === undefined || leader === props.session.id
    }),
  )
  const otherId = ref<string>()
  /**
   * New boards with a radio, when this one has one too: the halves of a
   * Bluetooth split, found among however many keyboards are plugged in.
   */
  const radioCandidates = computed(() => (hasRadio(props.session) ? others.value.filter((s) => hasRadio(s) && isFresh(s)) : []))
  /** Other open keyboards that are new or in their setup: a keyboard in use beside them is not looked at unasked. */
  const freshOthers = computed(() => others.value.filter(isFresh))
  const other = computed(() =>
    likelyHalf(others.value, others.value.find((s) => s.id === otherId.value), partnerOf(props.session), radioCandidates.value, isFresh),
  )

  /** The other half, once a cable to it is known. With it the setup covers both. */
  const secondId = ref(mine.secondId)
  watch(secondId, (id) => (mine.secondId = id))
  /** Undefined while that half is unplugged; it rejoins when it is back. */
  const second = computed(() => app.sessions.find((s) => s.id === secondId.value && !s.closed))
  /** This is the setup of a split keyboard, whether or not both halves are here right now. */
  const intended = computed(() => !!secondId.value)
  /** The user said this board is to be set up alone, whatever it was before. */
  const alone = ref(mine.oneController?.active ?? false)
  const cable = reactive({ state: 'idle' as 'idle' | 'searching' | 'found' | 'none' | 'failed', progress: 0, problem: '' })
  const halves = computed<Session[]>(() => (second.value ? [props.session, second.value] : [props.session]))
  const isSplit = computed(() => halves.value.length === 2)
  /** A half of a split keyboard whose other half is not plugged into the computer. */
  const lonelyHalf = computed(
    () => !isSplit.value && !alone.value && (intended.value || props.session.hardware.split !== 'None') && cable.state !== 'searching',
  )

  function adopt(half: Session) {
    for (const each of [props.session, half]) if (each.cable) mine.cables.set(each.id, each.cable)
    for (const each of [props.session, half]) if (each.radio) mine.radios.set(each.id, each.radio)
    secondId.value = half.id
    led.set(half.id, props.session.id)
    pairUp(props.session, half)
    cable.state = 'found'
  }

  function setUpAlone() {
    if (secondId.value) led.delete(secondId.value)
    secondId.value = undefined
    alone.value = true
    cable.state = 'idle'
  }

  /** Pins of a half that a cable wire could be on. */
  function cablePins(session: Session): Pin[] {
    const taken = new Set<Pin>(reserved)
    if (session.lighting.pin !== null) taken.add(session.lighting.pin)
    return reachable(session).filter((pin) => !taken.has(pin))
  }

  async function findCable(quiet = false) {
    const candidate = other.value
    if (!candidate || cable.state === 'searching') return
    byRadio.value = false
    cable.state = 'searching'
    cable.progress = 0
    cable.problem = ''
    alone.value = false
    const wasProbing = probing
    await stopProbing()
    try {
      const wires = await findWires(props.session, candidate, cablePins(props.session), cablePins(candidate), undefined, (done, total) => (cable.progress = done / total))
      const choice = chooseLink(wires, info.mcu, candidate.info.mcu, (half, pin) =>
        half === 'a' ? `${pinLabel(board.value, pin)} on this board` : `${pinLabel(boardOf(candidate), pin)} on the other board`,
        canShareWire(props.session) && canShareWire(candidate),
        canLinkAnyPins(props.session) && canLinkAnyPins(candidate),
      )
      if (choice.ok) {
        props.session.cable = choice.a
        candidate.cable = choice.b
        adopt(candidate)
        // Let the tick on the cable be seen before the keys take over.
        found.value = true
        setTimeout(() => (found.value = false), 1400)
      } else if (wires.length === 0 && quiet) {
        // Two boards that have nothing to do with each other.
        cable.state = 'none'
      } else {
        cable.state = 'failed'
        cable.problem = choice.problem
      }
    } catch (error) {
      cable.state = 'failed'
      const text = error instanceof Error ? error.message : String(error)
      cable.problem = text.includes('could not read the request')
        ? 'One of the boards runs older firmware that cannot do this. Update the firmware of both, then try again.'
        : text
    }
    if (wasProbing && step.value === 'keys' && !probing) await startProbing()
  }

  /** The cable was found a moment ago. */
  const found = ref(false)
  /**
   * Two fresh boards are about to be checked for a cable: the search starts
   * once this page is up, and the page opens on it rather than on the keys.
   */
  const aboutToSearch = ref(false)

  /** What the guide is busy with: a firmware copy takes a while and must not be started twice. */
  const flashing = ref<'idle' | 'this' | 'other' | 'new'>('idle')
  const flashProblem = ref('')

  async function flash(which: 'this' | 'other' | 'new', work: () => Promise<void>) {
    if (flashing.value !== 'idle') return
    flashing.value = which
    flashProblem.value = ''
    try {
      await work()
      if (which === 'new') toast('Firmware installed. The board shows up here in a moment.')
    } catch (error) {
      flashProblem.value = error instanceof Error ? error.message : String(error)
    }
    flashing.value = 'idle'
  }
  const updateThis = () => flash('this', () => updateFirmware(props.session))
  /** The halves being set up that run older firmware than the app carries. */
  const behind = computed(() => halves.value.filter((half) => updateDue(half)))
  /** Update every half that is behind, one after the other; each comes back as a new connection. */
  const updateBehind = () =>
    flash('this', async () => {
      for (const id of behind.value.map((half) => half.id)) {
        const half = app.sessions.find((each) => each.id === id && !each.closed)
        if (half && updateDue(half)) await updateFirmware(half)
      }
    })
  const updateOther = () => other.value && flash('other', () => updateFirmware(other.value!))
  /** Boards without firmware that could be this keyboard's other half: on the same bench if it is virtual, on USB if it is real. */
  const arrivals = computed(() => {
    const bench = benchOf(props.session)
    return allArrivals.value.filter((arrival) => (bench ? arrival.virtual?.bench === bench : !arrival.virtual))
  })
  const installNew = (drive?: BootDrive) => flash('new', () => installOnBoard(drive))
  /** Boards in update mode, the virtual ones included. */
  const installWaiting = () => flash('new', () => Promise.all(arrivals.value.map(installArrival)).then(() => {}))

  /** The boards and the cable as a picture, once there is more to this than one board. */
  const picture = computed<{ boards: PictureBoard[]; cable: 'idle' | 'searching' | 'found' | 'none' } | undefined>(() => {
    const arrival = arrivals.value[0]
    // Another keyboard on the desk is only a likely other half while it is new
    // or known to belong to this one. A keyboard in use is a keyboard of its own.
    const candidate = other.value && !other.value.closed ? other.value : undefined
    const near = candidate && (isFresh(candidate) || partnerOf(props.session) === candidate) ? candidate : undefined
    const partner = second.value ?? (alone.value || intended.value ? undefined : near)
    if (!intended.value && !partner && !arrival && cable.state !== 'searching') return undefined
    const here: PictureBoard = {
      label: isSplit.value && firstId.value ? sideName(props.session).toLowerCase() : 'this board',
      state: canSplit(props.session) ? 'ready' : 'old',
    }
    const there: PictureBoard = partner
      ? { label: isSplit.value && firstId.value ? sideName(partner).toLowerCase() : 'the other board', state: canSplit(partner) ? 'ready' : 'old' }
      : intended.value
        ? { label: 'the other half', state: 'unplugged', note: 'unplugged · its keys are kept' }
        : arrival
          ? { label: 'new board', state: arrival.progress !== undefined || flashing.value === 'new' ? 'installing' : 'new', progress: arrival.progress }
          : { label: 'the other board', state: 'absent' }
    const state = isSplit.value || intended.value ? 'found' : cable.state === 'searching' ? 'searching' : cable.state === 'idle' ? 'idle' : 'none'
    return { boards: [here, there], cable: state }
  })

  /** Both boards are here and their firmware knows about halves. */
  const bothReady = computed(() => !!other.value && canSplit(props.session) && canSplit(other.value))
  /** Both boards have a radio: they can do without a cable. */
  const radioBoth = computed(() => !!other.value && hasRadio(props.session) && hasRadio(other.value))

  /**
   * Make the other board this one's second half, talking by Bluetooth. Which
   * of the two is the main half, the one computers connect to, is settled
   * when the setup ends (see `mainId`).
   */
  function linkByRadio() {
    const candidate = other.value
    if (!candidate) return
    props.session.cable = candidate.cable = undefined
    props.session.radio = { main: true }
    candidate.radio = { main: false }
    adopt(candidate)
  }

  /** The search on screen is for the other half's radio, not for a cable. */
  const byRadio = ref(false)
  /** Which halves hear the other one over the radio right now, by id. */
  const heard = reactive<Record<string, boolean>>({})
  /**
   * Join two halves with a radio for real, and watch it happen: each is told
   * its part, the main half looks for the other, they pair, and each says
   * whose radio it hears. Only when both name each other are they taken as
   * joined. The firmware keeps the pairing in flash from that moment; which
   * half is the main one is saved with the rest when the setup ends.
   */
  async function joinByRadio() {
    const candidate = other.value
    if (!candidate || cable.state === 'searching') return
    byRadio.value = true
    cable.state = 'searching'
    cable.progress = 0
    cable.problem = ''
    alone.value = false
    const pair = [props.session, candidate]
    const before = pair.map((half) => half.hardware)
    for (const half of pair) heard[half.id] = false
    const wasProbing = probing
    await stopProbing()
    let joinedNow = false
    try {
      for (const [index, half] of pair.entries()) {
        await setHardware(half, { ...half.hardware, split: { Half: { link: { Ble: { main: index === 0 } }, offset: 0 } } })
      }
      const started = Date.now()
      while (Date.now() - started < RADIO_WAIT_MS && !pair.some((half) => half.closed)) {
        await new Promise((done) => setTimeout(done, 250))
        for (const half of pair) half.split = await half.client.splitStatus()
        heard[pair[0].id] = cabled(pair[0], pair[1])
        heard[pair[1].id] = cabled(pair[1], pair[0])
        cable.progress = (Date.now() - started) / RADIO_WAIT_MS
        // Long enough on screen to be seen, also where the radios are quick.
        if (heard[pair[0].id] && heard[pair[1].id] && Date.now() - started >= RADIO_SHOWN_MS) {
          joinedNow = true
          break
        }
      }
    } catch (error) {
      cable.problem = error instanceof Error ? error.message : String(error)
    }
    if (joinedNow) {
      linkByRadio()
      // Let the tick between the halves be seen before the keys take over.
      found.value = true
      setTimeout(() => (found.value = false), 1400)
    } else {
      // Not joined: neither half keeps waiting for the other.
      for (const [index, half] of pair.entries()) if (!half.closed) await attempt(() => setHardware(half, before[index]))
      cable.state = 'failed'
      cable.problem ||= 'The halves did not find each other by Bluetooth. Keep them close together and switched on.'
    }
    if (wasProbing && step.value === 'keys' && !probing) await startProbing()
  }

  /** The half chosen as the main one; until there is a choice, the half whose keys come first. */
  const chosenMain = ref(mine.mainId)
  watch(chosenMain, (id) => (mine.mainId = id))
  const mainId = computed(() => (chosenMain.value && halves.value.some((half) => half.id === chosenMain.value) ? chosenMain.value : ordered.value[0].id))
  const mainHalf = computed(() => halves.value.find((half) => half.id === mainId.value))
  const setMain = (half: Session) => (chosenMain.value = half.id)
  /** Make the other one of the two halves the main one. */
  const toggleMain = () => setMain(halves.value.find((half) => half.id !== mainId.value) ?? props.session)

  // A second board that is clearly new is checked for a cable without asking,
  // as long as no key has been pressed yet. A keyboard that is in use is only
  // touched when the user says so: it cannot type while the search runs.
  const joinUnasked = computed(
    () =>
      !isSplit.value &&
      !alone.value &&
      cable.state === 'idle' &&
      bothReady.value &&
      // One new board beside this one, however many keyboards in use are plugged in too.
      freshOthers.value.length === 1 &&
      other.value === freshOthers.value[0] &&
      (step.value === 'shape' || step.value === 'keys'),
  )
  const searchUnasked = computed(() => joinUnasked.value && !radioBoth.value)
  /**
   * Two new boards with a radio each are joined by Bluetooth the same way,
   * without asking, also next to other keyboards that are set up already:
   * nothing is searched on those.
   */
  const radioUnasked = computed(
    () =>
      !isSplit.value &&
      !alone.value &&
      cable.state === 'idle' &&
      bothReady.value &&
      radioBoth.value &&
      radioCandidates.value.length === 1 &&
      other.value === radioCandidates.value[0] &&
      (step.value === 'shape' || step.value === 'keys'),
  )

  // --- Finding the keys --------------------------------------------------------
  const setups = mine.setups
  const ensure = (half: Session) => setups.has(half.id) || setups.set(half.id, { collector: new KeyCollector(), encoders: [] })
  const setupOf = (half: Session): HalfSetup => setups.get(half.id) ?? { collector: new KeyCollector(), encoders: [] }
  watch(halves, (list) => list.forEach(ensure), { immediate: true })
  const keyTotal = computed(() => halves.value.reduce((sum, half) => sum + setupOf(half).collector.keys.length, 0))
  const findingKnob = computed(() => halves.value.some((half) => setupOf(half).finder))
  const bump = ref(0)
  /** The half whose key was pressed first: its keys come first and are drawn on the left. */
  const firstId = ref(mine.firstId)
  watch(firstId, (id) => (mine.firstId = id))
  /** A split with one controller: one board, two banks of keys. */
  const oneControllerSplit = ref(mine.oneController?.active ?? false)
  const splitAt = ref(mine.oneController?.at)
  const swapped = ref(mine.oneController?.swapped ?? false)
  watch(
    [oneControllerSplit, splitAt, swapped],
    () => (mine.oneController = { active: oneControllerSplit.value, at: splitAt.value, swapped: swapped.value }),
  )
  const splitProblem = ref('')
  /** The bank that was pressed last; its board is the one drawn. */
  const shownId = ref(props.session.id)
  const ordered = computed(() => {
    const list = halves.value
    return list.length === 2 && firstId.value === list[1].id ? [list[1], list[0]] : list
  })
  const bankKeys = (bank: Bank) => setupOf(bank.session).collector.keys.slice(bank.from, bank.to)
  const bankCount = (bank: Bank) => bankKeys(bank).length
  const bankLast = (bank: Bank) => {
    const last = setupOf(bank.session).collector.last
    return last !== undefined && last >= bank.from && (bank.to === undefined || last < bank.to) ? last - bank.from : undefined
  }
  const banks = computed<Bank[]>(() => {
    if (oneControllerSplit.value) {
      const session = props.session
      const total = setupOf(session).collector.keys.length
      const at = Math.min(splitAt.value ?? total, total)
      const first: Bank = { id: `${session.id}:first`, session, from: 0, to: at, side: swapped.value ? 'right' : 'left' }
      const second: Bank = { id: `${session.id}:second`, session, from: at, to: total, side: swapped.value ? 'left' : 'right' }
      return swapped.value ? [second, first] : [first, second]
    }
    return ordered.value.map((half, index) => ({
      id: half.id,
      session: half,
      from: 0,
      to: undefined,
      side: halves.value.length === 2 ? (index === 0 ? 'left' : 'right') : 'single',
    }))
  })
  const shown = computed(() => banks.value.find((bank) => bank.id === shownId.value) ?? banks.value[0])
  const sideName = (at: Bank | Session) => {
    if ('session' in at) return at.side === 'left' ? 'Left half' : at.side === 'right' ? 'Right half' : ''
    return !isSplit.value ? '' : ordered.value[0] === at ? 'Left half' : 'Right half'
  }
  const canSwap = computed(() => banks.value.length > 1)
  const bankForIndex = (session: Session, index: number) =>
    banks.value.find((bank) => bank.session === session && index >= bank.from && (bank.to === undefined || index < bank.to))

  /** The half that is unplugged right now, as far as its keys are known. */
  const awayKeys = computed(() => (intended.value && !second.value ? (setups.get(secondId.value!)?.collector.keys.length ?? 0) : undefined))
  /** Halves usually have the same number of keys; a difference may be a key not pressed yet. */
  const unequal = computed(() => {
    const left = banks.value.find((bank) => bank.side === 'left')
    const right = banks.value.find((bank) => bank.side === 'right')
    if (!left || !right) return undefined
    const [l, r] = [bankCount(left), bankCount(right)]
    return l !== r && Math.max(l, r) >= 4 ? { left: l, right: r, more: Math.abs(l - r), on: l > r ? 'right' : 'left' } : undefined
  })

  function swapSides() {
    if (oneControllerSplit.value) swapped.value = !swapped.value
    else if (ordered.value.length === 2) firstId.value = ordered.value[1].id
  }

  /** Take back the key found last. */
  function undoLast() {
    for (let id = mine.history.pop(); id; id = mine.history.pop()) {
      const collector = setups.get(id)?.collector
      if (!collector?.keys.length) continue
      collector.remove(collector.keys.length - 1)
      if (splitAt.value !== undefined) splitAt.value = Math.min(splitAt.value, collector.keys.length)
      break
    }
    if (keyTotal.value === 0) firstId.value = undefined
    bump.value++
  }

  /** Take one key back on the side it was found. */
  function removeKey(bank: Bank, n: number) {
    const index = bank.from + n
    setupOf(bank.session).collector.remove(index)
    if (splitAt.value !== undefined && index < splitAt.value) splitAt.value--
    bump.value++
  }

  /** Take the other half out of the picture: this board is one keyboard with two banks of keys. */
  function startOneControllerSplit() {
    if (isSplit.value || oneControllerSplit.value) return
    oneControllerSplit.value = true
    splitAt.value = undefined
    swapped.value = false
    splitProblem.value = ''
    // No second board is coming: let go of one that was paired before.
    setUpAlone()
    shownId.value = `${props.session.id}:first`
    go('keys')
  }

  /** The left half has all its keys: the next ones pressed belong to the right half. */
  function finishLeftHalf() {
    if (!oneControllerSplit.value || splitAt.value !== undefined) return
    splitAt.value = setupOf(props.session).collector.keys.length
    splitProblem.value = ''
    shownId.value = `${props.session.id}:second`
  }

  function undoSplit() {
    if (!oneControllerSplit.value) return
    splitAt.value = undefined
    swapped.value = false
    splitProblem.value = ''
    shownId.value = `${props.session.id}:first`
  }

  function cancelOneControllerSplit() {
    if (!oneControllerSplit.value) return
    oneControllerSplit.value = false
    splitAt.value = undefined
    swapped.value = false
    splitProblem.value = ''
    shownId.value = props.session.id
  }

  /**
   * Work out where one bank ends and the other starts from the wiring, for
   * keys that were pressed in no particular order. The wiring has to make the
   * cut clear: each half on its own rows or its own columns.
   */
  function findSplit() {
    splitProblem.value = ''
    const setup = setupOf(props.session)
    const result = inferWiring(setup.collector.keys, moreWiringLimit(props.session.info.protocol) + 1, setup.collector.stuck)
    if (!result.ok) {
      splitProblem.value = result.problem
      return
    }
    const at = suggestSplit(result.wiring.positions, result.wiring.matrix)
    if (at === undefined) {
      splitProblem.value = 'The wiring does not make a clear cut. Press the left half, mark it done, then press the right half.'
      return
    }
    splitAt.value = at
    swapped.value = false
    shownId.value = `${props.session.id}:${at === 0 ? 'first' : 'second'}`
  }

  const candidatesOf = (half: Session) => {
    const link = isSplit.value ? cableOf(half) : undefined
    // The light chain's pin is driven by the firmware and never part of the key wiring.
    return reachable(half).filter((pin) => !reserved.has(pin) && pin !== link?.tx && pin !== link?.rx && pin !== half.lighting.pin)
  }

  /**
   * What the boards reported while looking for keys, each change with its
   * time: for finding out why a board reads a press oddly. Read it from the
   * developer console as `__pogProbeLog`.
   */
  const probeLog: { at: number; half: string; contacts: Contact[] }[] = []
  const lastReport = new Map<string, string>()
  ;(globalThis as { __pogProbeLog?: unknown }).__pogProbeLog = probeLog
  function noteProbe(half: Session, contacts: Contact[]) {
    const now = JSON.stringify(contacts)
    if (lastReport.get(half.id) === now) return
    lastReport.set(half.id, now)
    probeLog.push({ at: Math.round(performance.now()), half: half.id, contacts })
    if (probeLog.length > 2000) probeLog.shift()
  }

  function onProbe(half: Session, contacts: Contact[]) {
    noteProbe(half, contacts)
    const setup = setupOf(half)
    if (setup.finder) {
      const pins = setup.finder.update(contacts)
      if (pins) {
        setup.encoders.push({ a: pins[0], b: pins[1], steps_per_detent: 4 })
        // Turning a knob can look like key presses on its pins; drop those.
        const keys = setup.collector.keys
        for (let i = keys.length - 1; i >= 0; i--) {
          const key = keys[i]
          if (key.kind !== 'link' && pins.includes(key.pin)) {
            setup.collector.remove(i)
            if (half === props.session && splitAt.value !== undefined && i < splitAt.value) splitAt.value--
          }
        }
        halves.value.forEach((each) => (setupOf(each).finder = undefined))
      }
      return
    }
    if (findingKnob.value) return
    if (step.value === 'rows') return onRowPress(half, contacts)
    const encoderPins = new Set(setup.encoders.flatMap((e) => [e.a, e.b]))
    const relevant = contacts.filter((c) => !('Ground' in c && encoderPins.has(c.Ground)))
    const before = setup.collector.last
    const count = setup.collector.keys.length
    const presses = setup.collector.presses
    setup.collector.update(relevant)
    if (setup.collector.presses > presses) acknowledge(setup.collector.keys.length > count ? 'new' : 'known')
    if (setup.collector.keys.length > count || setup.collector.last !== before) {
      firstId.value ??= half.id
      const bank = setup.collector.last !== undefined ? bankForIndex(half, setup.collector.last) : undefined
      if (bank) shownId.value = bank.id
    }
    if (setup.collector.keys.length > count) mine.history.push(half.id)
    bump.value++
  }

  // --- Rows ----------------------------------------------------------------------
  // The keys were pressed row by row. Pressing the last key of each row once
  // more tells where the rows end, and the picture can be drawn from that.
  /** Per half, the keys (by their place in press order) that end a row. */
  /**
   * Per half, what the user did about the row ends: the keys they made one
   * (`set`), by their place in press order, and the guessed ones they took
   * back (`dropped`). A half without an entry has its rows as guessed.
   */
  const rowEnds = ref<Record<string, { set: number[]; dropped: number[] }>>({})
  /**
   * The row ends the app guesses from the number of keys: those of the
   * likeliest keyboard with that many. They stand until the user sets one.
   */
  /** The suggestion whose rows are the guess, once the user picked one. */
  const guessId = ref<string>()
  function guessedEnds(bank: Bank): number[] {
    void bump.value
    const count = bankCount(bank)
    // Each side on its own: the other one's keys may not be pressed yet, and the halves of a split are usually alike.
    const two = oneControllerSplit.value || isSplit.value
    const index = oneControllerSplit.value
      ? bank.side === 'right'
        ? 1
        : 0
      : Math.max(0, results.value.findIndex((each) => each.half === bank.session))
    const likely = suggestions(two ? [count, count] : [count])
    // The shape picked on the rows screen, where several keyboards have this many keys; the likeliest until then.
    const rows = (likely.find((each) => each.id === guessId.value) ?? likely[0])?.halves[two ? index : 0]?.rows
    if (!rows) return []
    let at = 0
    // The last row ends where the keys do, which needs no mark.
    return rows.slice(0, -1).map((length) => (at += length) - 1)
  }
  /** A row end that is the app's guess and not the user's doing. */
  const isGuessedEnd = (bank: Bank, n: number) => endsOf(bank).includes(n) && !rowEnds.value[bank.id]?.set.includes(n)
  /**
   * Where the rows probably end while keys are still being pressed: as
   * guessed for this many keys, and until there is a guess, after every
   * fifth key of a split's half, whose rows are five keys more often than not.
   */
  function likelyEnds(bank: Bank): number[] {
    const guessed = guessedEnds(bank)
    if (guessed.length || (!isSplit.value && !oneControllerSplit.value)) return guessed
    const count = bankCount(bank)
    return [...Array(Math.floor(count / 5)).keys()].map((row) => row * 5 + 4)
  }
  function endsOf(bank: Bank): number[] {
    const own = rowEnds.value[bank.id]
    const guessed = guessedEnds(bank)
    if (!own) return guessed
    return [...new Set([...own.set, ...guessed.filter((end) => !own.dropped.includes(end))])].sort((a, b) => a - b)
  }
  /** The rows are as the app guessed them, not as the user set them. */
  const rowsGuessed = computed(() => banks.value.every((bank) => !rowEnds.value[bank.id]) && banks.value.some((bank) => guessedEnds(bank).length > 0))
  const rowsOf = (bank: Bank) => splitRows(bankCount(bank), endsOf(bank))
  const rowsMarked = computed(() => banks.value.some((bank) => endsOf(bank).length > 0))
  /** A key pressed here that was not pressed before: it joins the others, at the end. */
  const strayKey = ref(false)
  /** A name for a key that stays its own from step to step, whatever its place in the order. */
  function morphId(bank: Bank, n: number): string | undefined {
    const key = setupOf(bank.session).collector.keys[bank.from + n]
    if (!key) return undefined
    const pins = key.kind === 'link' ? `l${key.driven}-${key.sensed}` : `${key.kind[0]}${key.pin}`
    // The pins, not the bank: a key dragged across the cut keeps its name.
    return `${bank.session.id}:${pins}${key.inverted ? 'i' : ''}`
  }
  /** Drag a key to another place in the order it was pressed in, across the cut too. */
  function moveKey(session: Session, from: number, to: number) {
    const total = setupOf(session).collector.keys.length
    if (from === to || from < 0 || to < 0 || from >= total || to >= total) return
    setupOf(session).collector.move(from, to)
    if (oneControllerSplit.value && splitAt.value !== undefined) {
      // A key that changes sides takes the cut with it, so the number of keys on each side stays right.
      if (from < splitAt.value && to >= splitAt.value) splitAt.value--
      else if (from >= splitAt.value && to < splitAt.value) splitAt.value++
    }
    const bank = bankForIndex(session, to)
    if (bank) shownId.value = bank.id
    bump.value++
  }
  /** A click on a key of the rows screen: it ends its row, or stops ending it. */
  function toggleRowEnd(bank: Bank, n: number) {
    const { set, dropped } = rowEnds.value[bank.id] ?? { set: [], dropped: [] }
    const without = (list: number[]) => list.filter((end) => end !== n)
    const next = set.includes(n)
      ? { set: without(set), dropped: [...dropped, n] }
      : endsOf(bank).includes(n)
        ? { set, dropped: [...dropped, n] }
        : { set: [...set, n], dropped: without(dropped) }
    rowEnds.value = { ...rowEnds.value, [bank.id]: next }
    shownId.value = bank.id
  }
  /**
   * A key pressed on the keyboard, on the rows screen: its row ends there,
   * for sure. Pressed again, it does not. The rows are pressed from the top,
   * so a guessed end before this one that was not pressed itself is wrong
   * and goes; the guesses after it stay until their rows are reached.
   */
  function pressRowEnd(bank: Bank, n: number) {
    const { set, dropped } = rowEnds.value[bank.id] ?? { set: [], dropped: [] }
    if (set.includes(n)) return toggleRowEnd(bank, n)
    const passed = guessedEnds(bank).filter((end) => end < n && !set.includes(end))
    rowEnds.value = { ...rowEnds.value, [bank.id]: { set: [...set, n], dropped: [...new Set([...dropped.filter((end) => end !== n), ...passed])] } }
    shownId.value = bank.id
  }
  function onRowPress(half: Session, contacts: Contact[]) {
    const collector = setupOf(half).collector
    const encoderPins = new Set(setupOf(half).encoders.flatMap((e) => [e.a, e.b]))
    const [count, presses] = [collector.keys.length, collector.presses]
    collector.update(contacts.filter((c) => !('Ground' in c && encoderPins.has(c.Ground))))
    if (collector.keys.length > count) {
      // A key that was missed before. It goes to the end, and is dragged from there to where it belongs.
      mine.history.push(half.id)
      const bank = collector.last !== undefined ? bankForIndex(half, collector.last) : undefined
      if (bank) shownId.value = bank.id
      strayKey.value = true
    } else if (collector.presses > presses && collector.last !== undefined) {
      const bank = bankForIndex(half, collector.last)
      if (bank) {
        strayKey.value = false
        pressRowEnd(bank, collector.last - bank.from)
      }
    }
    bump.value++
  }
  // Other keys, other rows.
  watch(keyTotal, () => {
    // A key added on the rows screen joins at the end: the rows set there stay.
    if (step.value === 'rows') return
    rowEnds.value = {}
    strayKey.value = false
  })

  let probing = false
  /** How long a screen of the setup takes to come up. */
  const SCREEN_MS = 300
  const allCandidates = () => halves.value.map((half) => half.id + ':' + candidatesOf(half).join(',')).join(';')
  async function startProbing() {
    // The keys found so far stay, except those on pins that are no longer
    // looked at (the cable's, say) and those of a board that left the setup.
    const pins = allCandidates()
    if (pins !== mine.probed) {
      for (const half of halves.value) {
        const looked = new Set(candidatesOf(half))
        const collector = setupOf(half).collector
        for (let index = collector.keys.length - 1; index >= 0; index--) {
          const key = collector.keys[index]
          const used = key.kind === 'link' ? [key.driven, key.sensed] : [key.pin]
          if (!used.every((pin) => looked.has(pin))) {
            collector.remove(index)
            // The cut counts keys in press order; taking one out before it moves it along.
            if (half === props.session && splitAt.value !== undefined && index < splitAt.value) splitAt.value--
          }
        }
      }
      for (const id of [...setups.keys()]) if (id !== props.session.id && id !== secondId.value) setups.delete(id)
      if (keyTotal.value === 0) firstId.value = undefined
    }
    mine.probed = pins
    probing = true
    for (const half of halves.value) {
      ensure(half)
      // Nothing counts as a press until the screen has been there for a moment.
      setupOf(half).collector.rest(SCREEN_MS)
      half.client.onProbe = (contacts) => onProbe(half, contacts)
      await attempt(() => half.client.startProbe(candidatesOf(half)))
    }
  }

  async function stopProbing() {
    if (!probing) return
    probing = false
    for (const half of halves.value) {
      setupOf(half).finder = undefined
      half.client.onProbe = () => {}
      await half.client.stopProbe().catch(() => {})
    }
  }

  function findKnob() {
    for (const half of halves.value) {
      const setup = setupOf(half)
      const used = new Set(setup.collector.keys.flatMap((key) => (key.kind === 'link' ? [key.driven, key.sensed] : [key.pin])))
      setup.finder = new KnobFinder(used)
    }
  }
  const cancelKnob = () => halves.value.forEach((half) => (setupOf(half).finder = undefined))

  // The keyboard reports its contacts while keys are found and while the row ends are pressed.
  const listens = (at: Step) => at === 'keys' || at === 'rows'
  watch(step, async (now) => {
    if (listens(now) && !probing) await startProbing()
    else if (!listens(now) && now !== 'result') await stopProbing()
  })
  watch(searchUnasked, (now) => now && findCable(true))
  watch(radioUnasked, (now) => now && joinByRadio())
  aboutToSearch.value = (searchUnasked.value || radioUnasked.value) && !led.has(props.session.id)
  // A half that was unplugged keeps its place and its keys. When it is back it
  // is a new connection to the same board: tell it again what to look at.
  watch(second, async (now, before) => {
    if (!now || now === before) return
    if (!now.cable && mine.cables.has(now.id)) now.cable = mine.cables.get(now.id)
    if (!now.radio && mine.radios.has(now.id)) now.radio = mine.radios.get(now.id)
    led.set(now.id, props.session.id)
    if (step.value !== 'keys' || !probing) return
    ensure(now)
    now.client.onProbe = (contacts) => onProbe(now, contacts)
    await attempt(() => now.client.startProbe(candidatesOf(now)))
  })

  onMounted(async () => {
    // This half's setup runs from the other half's page.
    const leader = app.sessions.find((s) => s.id === led.get(props.session.id) && !s.closed && s.setup)
    if (leader) {
      app.currentId = leader.id
      return
    }
    led.delete(props.session.id)
    if (!props.session.cable && mine.cables.has(props.session.id)) props.session.cable = mine.cables.get(props.session.id)
    if (!props.session.radio && mine.radios.has(props.session.id)) props.session.radio = mine.radios.get(props.session.id)
    // Halves that were paired before, with their cable known, need no search.
    const partner = partnerOf(props.session)
    if (partner && !partner.cable && mine.cables.has(partner.id)) partner.cable = mine.cables.get(partner.id)
    if (partner && !partner.radio && mine.radios.has(partner.id)) partner.radio = mine.radios.get(partner.id)
    if (partner && !partner.closed && joined(partner) && joined(props.session) && canSplit(partner) && canSplit(props.session)) adopt(partner)
    else if (radioUnasked.value) await joinByRadio()
    else if (searchUnasked.value) {
      aboutToSearch.value = false
      await findCable(true)
    }
    aboutToSearch.value = false
    if (step.value === 'keys' && !probing) await startProbing()
  })
  onBeforeUnmount(stopProbing)

  // --- Result ------------------------------------------------------------------
  const results = computed(() =>
    ordered.value.map((half) => ({
      half,
      result: inferWiring(setupOf(half).collector.keys, moreWiringLimit(half.info.protocol) + 1, setupOf(half).collector.stuck),
    })),
  )
  /** The first thing that could not be read, if any. */
  const problem = computed(() => {
    for (const { half, result } of results.value) {
      if (!result.ok) return (isSplit.value ? sideName(half) + ': ' : '') + result.problem
    }
    return ''
  })
  const result = computed(() => results.value[0].result)

  /** The wiring of every half, in keymap order. */
  const plans = computed(() => {
    let offset = 0
    return results.value.map(({ half, result }) => {
      if (!result.ok) return undefined
      const link = cableOf(half)
      const radio = radioOf(half)
      // How this board's sensors are driven stays as it was set.
      const { settle_us = 0, drive_idle_high = false } = half.hardware.scan ?? {}
      const { inverted } = result.wiring
      const hardware: HardwareConfig = {
        matrix: result.wiring.matrix,
        more: result.wiring.more.length ? result.wiring.more : undefined,
        doubles: result.wiring.doubles.length ? result.wiring.doubles : undefined,
        scan: inverted.length || settle_us || drive_idle_high ? { inverted, settle_us, drive_idle_high } : undefined,
        reserved_pins: [...reserved],
        debounce_ms: 5,
        encoders: [...setupOf(half).encoders],
        split: !isSplit.value
          ? 'None'
          : radio
            ? { Half: { link: { Ble: { main: half.id === mainId.value } }, offset } }
            : link
              ? { Half: { link: linkFor(link), offset } }
              : 'None',
      }
      hardware.reserved_pins = reserveBoardPins(hardware.reserved_pins, boardOf(half), pinsInUse({ ...half, hardware }))
      const plan = { half, hardware, positions: result.wiring.positions, offset }
      offset += localPositions(hardware)
      return plan
    })
  })

  const roles = computed(() => {
    const map = new Map<Pin, PinRole>()
    const half = step.value === 'keys' ? shown.value.session : props.session
    if (step.value === 'keys') candidatesOf(half).forEach((pin) => map.set(pin, 'candidate'))
    reserved.forEach((pin) => map.set(pin, 'reserved'))
    const link = isSplit.value ? cableOf(half) : undefined
    if (link) [link.tx, link.rx].forEach((pin) => map.set(pin, 'link'))
    setupOf(half).encoders.forEach((e) => [e.a, e.b].forEach((pin) => map.set(pin, 'encoder')))
    if (step.value === 'result' && result.value.ok) {
      for (const part of [result.value.wiring.matrix, ...result.value.wiring.more]) {
        if (part === 'None') continue
        if ('Direct' in part) part.Direct.pins.forEach((pin) => map.set(pin, 'direct'))
        else {
          part.Matrix.rows.forEach((pin) => map.set(pin, 'row'))
          part.Matrix.cols.forEach((pin) => map.set(pin, 'col'))
        }
      }
    }
    return map
  })

  // --- What it most likely is ---------------------------------------------------
  // The number of keys says a lot: the usual sizes each have a usual picture
  // and keymap. The setup offers them, so nobody has to mark rows or place
  // letters unless their keyboard is unlike the others.
  /** What a keyboard with these many keys usually is, the likeliest first. */
  const offered = computed(() => {
    void bump.value
    // One controller with two banks already is the picture the split suggestions describe; there is no one-half one.
    if (oneControllerSplit.value) return []
    return suggestions(results.value.map(({ half }) => setupOf(half).collector.keys.length))
  })
  const suggestionId = ref<string>()
  /** The user said none of the suggestions is their keyboard. */
  const byHand = ref(false)
  /** The suggestions whose rows are the rows as they stand now, guessed or set. */
  const fitting = computed(() =>
    offered.value.filter((each) =>
      each.halves.every((part, index) => {
        const bank = banks.value[index]
        return !!bank && rowsOf(bank).map((row) => row.length).join() === part.rows.join()
      }),
    ),
  )
  /** The suggestion shown, once the rows are settled. */
  const suggestion = computed(() => fitting.value.find((each) => each.id === suggestionId.value) ?? fitting.value[0])
  const forMac = ref(/Mac|iPhone|iPad/.test(navigator.platform))
  /** As chosen; until then, what the suggestion starts with. */
  const homeRowModsChosen = ref<boolean>()
  const homeRowMods = computed({
    get: () => homeRowModsChosen.value ?? suggestion.value?.homeRowMods ?? false,
    set: (on: boolean) => (homeRowModsChosen.value = on),
  })
  const suggestOptions = computed((): SuggestOptions => ({ alphas: alphasId.value, mac: forMac.value, homeRowMods: homeRowMods.value }))
  /** Back to the suggestions from marking rows by hand. */
  function useSuggestion(id: string) {
    suggestionId.value = id
    suggestLayer.value = 0
  }
  /**
   * The catalogue for this many keys: every keyboard known by name that has
   * them, and the shapes nobody is named for. Picking one takes its rows and
   * its keymap, and is remembered as what this keyboard is.
   */
  const catalogue = computed(() =>
    offered.value.flatMap((shape) => {
      const picture = pictureOf(shape)
      const named = keyboardsOf(shape.id)
      const cards = named.length ? named.map((keyboard) => ({ key: keyboard.id, name: keyboard.name, keyboard })) : [{ key: shape.id, name: shape.name, keyboard: undefined }]
      return cards.map((card) => ({ ...card, shape, picture }))
    }),
  )
  /** The keyboard of the catalogue that was picked, if one known by name was. */
  const modelId = ref<string>()
  /**
   * The card that stands for the keyboard on the stage: the one picked, or
   * the only keyboard there is of that shape. With several keyboards built
   * alike and none picked, it is the shape and no keyboard by name.
   */
  const pickedCard = computed(() => {
    const alike = catalogue.value.filter((card) => card.shape.id === suggestion.value?.id)
    return alike.find((card) => card.key === modelId.value) ?? (alike.length === 1 ? alike[0] : undefined)
  })
  function pickKeyboard(key: string) {
    const card = catalogue.value.find((each) => each.key === key)
    if (!card) return
    modelId.value = card.keyboard?.id
    // One with other rows than those marked takes its own.
    if (fitting.value.some((each) => each.id === card.shape.id)) useSuggestion(card.shape.id)
    else pickShape(card.shape.id)
    suggestLayer.value = 0
  }
  /** The layer of the suggested keymap that is shown. */
  const suggestLayer = ref(0)
  /** The suggested keyboard was taken: a moment to see it finished, before the editor opens. */
  const celebrating = ref(false)
  /**
   * The different ways keyboards with this many keys have their rows: one
   * suggestion for each, the likeliest first. More than one, and the rows
   * screen lets the user pick.
   */
  const rowShapes = computed(() => {
    const seen = new Set<string>()
    return offered.value.filter((each) => {
      const rows = each.halves.map((half) => half.rows.join()).join('|')
      return !seen.has(rows) && !!seen.add(rows)
    })
  })
  /** The shape whose rows are shown as the guess. */
  const rowShape = computed(() => rowShapes.value.find((each) => each.id === guessId.value) ?? rowShapes.value[0])
  /** Take another keyboard's rows as the guess; what was set by hand goes. */
  function pickShape(id: string) {
    guessId.value = id
    suggestionId.value = id
    rowEnds.value = {}
  }
  /** Back to the rows as the app guesses them. */
  function guessRows() {
    rowEnds.value = {}
  }
  /** Not the suggested keyboard: the rows stay, and the keys are filled by hand. */
  function arrangeByHand() {
    byHand.value = true
    if (fitsLetters.value) go('letters')
    else apply()
  }

  /**
   * One picture and one keymap for the whole keyboard: the first half's keys,
   * then the second half's to the right of them.
   */
  const drafted = computed(() => {
    const all = plans.value
    if (all.some((plan) => !plan)) return undefined
    const layout: KeyGeometry[] = []
    const actions: Action[] = []
    /** Positions that are a switch, not a knob. */
    const keys: number[] = []
    const suggested = step.value === 'suggest' ? suggestion.value : undefined
    /** The layers above the first, and the letter rows, where a suggestion fills them. */
    const more: Action[][] = suggested ? suggested.layerNames.map(() => []) : []
    const rows: number[][] = [[], [], []]
    /** Which key each position of the picture is, for its trip from the step before. */
    const ids: (string | undefined)[] = []
    for (const [index, plan] of all.entries()) {
      const { half, hardware, positions, offset } = plan!
      const count = localPositions(hardware) - 2 * hardware.encoders.length
      const planBanks = banks.value.filter((bank) => bank.session === half)
      const splitBanks = planBanks.length > 1
      const withRows = planBanks.length > 0 && planBanks.every((bank) => endsOf(bank).length > 0)
      let own: KeyGeometry[]
      const part = suggested?.halves[index]
      if (part) {
        own = Array.from({ length: count }, () => ({ ...NO_KEY }))
        positions.forEach((pos, n) => (own[pos] = part.layout[n] ?? { ...NO_KEY }))
        hardware.encoders.forEach(() => own.push(knobSpot(own), { ...NO_KEY }))
      } else if (splitBanks) {
        // Two banks on one board: each gets its own block, with a gap between them.
        // A bank with one row needs no marks; it still sits in its own block.
        own = Array.from({ length: count }, () => ({ ...NO_KEY }))
        let across = 0
        for (const bank of planBanks) {
          const rows = rowsOf(bank).map((row) => row.map((n) => positions[bank.from + n]))
          const block = rowLayout(rows, count, bank.side === 'left' ? 'right' : 'left')
          const width = bounds(block.filter(hasKey)).w
          block.forEach((key, pos) => {
            if (hasKey(key)) own[pos] = { ...key, x: key.x + across }
          })
          across += Math.round(width + 2 * UNIT)
        }
        hardware.encoders.forEach(() => own.push(knobSpot(own), { ...NO_KEY }))
      } else if (withRows) {
        const bank = planBanks[0]
        // Rows as they were pressed. The left half of a split keeps its short rows at the inner edge.
        const rows = rowsOf(bank).map((row) => row.map((n) => positions[bank.from + n]))
        own = rowLayout(rows, count, (isSplit.value || oneControllerSplit.value) && bank.side === 'left' ? 'right' : 'left')
        hardware.encoders.forEach(() => own.push(knobSpot(own), { ...NO_KEY }))
      } else {
        own = starterLayout(hardware, positions)
      }
      const shift = layout.length ? Math.round(bounds(layout.filter(hasKey)).w + 2 * UNIT) : 0
      layout.push(...own.map((key) => (hasKey(key) ? { ...key, x: key.x + shift } : key)))
      // Keys start empty; the letters step, or the keymap editor later, fills them.
      const mine: Action[] = Array(own.length).fill('Transparent')
      for (const pos of positions) mine[pos] = { Basic: 'None' }
      const firstKnob = own.length - 2 * hardware.encoders.length
      for (const knob of hardware.encoders.keys()) {
        mine[firstKnob + 2 * knob] = { Basic: { Consumer: 0xea } }
        mine[firstKnob + 2 * knob + 1] = { Basic: { Consumer: 0xe9 } }
      }
      while (actions.length < offset) actions.push('Transparent')
      keys.push(...positions.map((pos) => offset + pos))
      positions.forEach((pos, n) => {
        const bank = planBanks.find((each) => n >= each.from && (each.to === undefined || n < each.to))
        if (bank) ids[offset + pos] = morphId(bank, n - bank.from)
      })
      if (part) {
        const [first, ...others] = part.layers(suggestOptions.value)
        positions.forEach((pos, n) => (mine[pos] = first[n] ?? { Basic: 'None' }))
        for (const [layer, filled] of others.entries()) {
          const layerActions: Action[] = Array(own.length).fill('Transparent')
          positions.forEach((pos, n) => (layerActions[pos] = filled[n] ?? 'Transparent'))
          while (more[layer].length < offset) more[layer].push('Transparent')
          more[layer].push(...layerActions)
        }
        part.letterRows.forEach((row, line) => rows[line].push(...row.flatMap((n) => (n >= 0 && positions[n] !== undefined ? [offset + positions[n]] : []))))
      }
      actions.push(...mine)
    }
    return { layout, actions, keys, ids, suggested: suggested ? { layers: [actions, ...more], letterRows: rows, names: ['Letters', ...suggested.layerNames] } : undefined }
  })

  setBoardIds((pos) => drafted.value?.ids[pos])

  // --- Letters -------------------------------------------------------------------
  // The user shows where the three letter rows are; the letters of a known
  // arrangement go there, and the other keys stay empty for them to fill.
  const alphasId = ref(ALPHAS[0].id)
  const alphas = computed(() => ALPHAS.find((a) => a.id === alphasId.value) ?? ALPHAS[0])
  /** The key positions of the top, home and bottom letter row. */
  const letterRows = ref<number[][]>([[], [], []])
  const lettersPlaced = computed(() => letterRows.value.some((row) => row.length > 0))
  watch(rowEnds, () => (letterRows.value = [[], [], []]))
  /** What goes on each row that can be placed: the three letter rows, then the digits. */
  const rowTexts = computed(() => [...alphas.value.rows, NUMBER_ROW])
  /** The row the next drag on the stage fills: the first empty letter row, until the user picks another. */
  const paintAt = ref(0)
  /** The keys under the drag going on. */
  const stroke = ref<number[]>([])
  const keysOfRow = (row: number) => letterRows.value[row] ?? []
  /** Drag along a row of the stage to choose its keys; a click on one key takes it and those to its right. */
  function paintFrom(pos: number) {
    const draft = drafted.value
    if (!draft || !draft.keys.includes(pos)) return
    stroke.value = [pos]
    const posAt = (event: PointerEvent) => {
      const at = (document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-pos]') as HTMLElement | null)?.dataset.pos
      return at === undefined ? undefined : Number(at)
    }
    const move = (event: PointerEvent) => {
      const over = posAt(event)
      if (over !== undefined && draft.keys.includes(over) && !stroke.value.includes(over)) stroke.value = [...stroke.value, over]
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      const touched = stroke.value
      stroke.value = []
      const row =
        touched.length > 1
          ? [...touched].sort((a, b) => draft.layout[a].x - draft.layout[b].x).slice(0, ALPHA_ROW_LENGTH)
          : rowFrom(draft.layout, touched[0]).filter((each) => draft.keys.includes(each))
      // A key holds one character: it leaves the row it was in before.
      const next = [0, 1, 2, 3].map((index) => (index === paintAt.value ? row : keysOfRow(index).filter((key) => !row.includes(key))))
      letterRows.value = next[3].length ? next : next.slice(0, 3)
      const open = next.slice(0, 3).findIndex((keys) => !keys.length)
      if (open >= 0) paintAt.value = open
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  function clearLetters() {
    letterRows.value = [[], [], []]
    paintAt.value = 0
  }
  /**
   * Placing letter rows only makes sense on a keyboard that can hold the 26
   * letters. A macro pad goes from its rows straight to the editor.
   */
  const fitsLetters = computed(() => keyTotal.value >= 26)
  const letters = computed(() => letterActions(letterRows.value, alphas.value))
  /** The keymap the keyboard starts with. */
  const startActions = computed(() => {
    const draft = drafted.value
    if (!draft) return []
    const actions = [...draft.actions]
    if (draft.suggested) return actions
    for (const pos of draft.keys) actions[pos] = letters.value.get(pos) ?? { Basic: 'None' }
    return actions
  })

  const applying = ref(false)
  async function apply() {
    const all = plans.value
    const draft = drafted.value
    if (!draft) return
    applying.value = true
    const actions = startActions.value
    let trackpads = 0
    const done = await attempt(async () => {
      await stopProbing()
      for (const plan of all) {
        const { half, hardware } = plan!
        await setHardware(half, hardware)
        await setLayout(half, draft.layout)
        // With the keys' pins known, the search keeps off them.
        trackpads += (await addFoundTrackpads(half)) ?? 0
        await half.client.setActions(0, 0, actions)
        half.layers[0].splice(0, actions.length, ...actions)
        // A suggestion fills the layers above the first too, as far as the keyboard has them.
        const wanted = Math.min(draft.suggested?.layers.length ?? 0, half.info.max_layers)
        if (wanted > half.layers.length) await setLayerCount(half, wanted)
        for (const [layer, filled] of (draft.suggested?.layers ?? []).entries()) {
          if (layer === 0 || layer >= half.layers.length) continue
          await half.client.setActions(layer, 0, filled)
          half.layers[layer].splice(0, filled.length, ...filled)
        }
        // Kept on the keyboard, so another arrangement can be put on the same keys later.
        // The keyboard remembers the three letter rows; a number row is only filled in.
        const placed = draft.suggested?.letterRows ?? letterRows.value.slice(0, 3)
        if (canKeepLetterRows(half)) await half.client.setLetterRows(placed)
        half.letterRows = placed
        await setMeta(half, { name: name.value.trim().slice(0, LIMITS.nameLength), controller: board.value.id })
        // Which keyboard of the catalogue this is, where the suggestion was taken: later screens offer what belongs to it.
        setModel(half, step.value === 'suggest' || celebrating.value ? pickedCard.value?.keyboard?.id : undefined)
      }
      return true
    })
    if (done && trackpads) toast(`Found ${trackpads === 1 ? 'a trackpad' : `${trackpads} trackpads`} and set ${trackpads === 1 ? 'it' : 'them'} up. See the Hardware tab.`)
    // Saved and restarted, the keyboard opens in the editor: that is where it is tried and named.
    if (done && draft.suggested) {
      celebrating.value = true
      await new Promise((resolve) => setTimeout(resolve, 1500))
    }
    if (done) await finish()
    celebrating.value = false
    applying.value = false
  }

  /** Every key is pressed: with a wiring that makes sense, on to how the keys are arranged. */
  function allPressed() {
    go(problem.value ? 'result' : 'rows')
  }

  // --- Finish ------------------------------------------------------------------
  const name = ref(props.session.meta.name || (props.session.demo && !props.session.demo.link ? props.session.demo.label : ''))
  async function finish() {
    const all = [...ordered.value]
    const done = await attempt(async () => {
      for (const half of all) {
        await setMeta(half, { name: name.value.trim().slice(0, LIMITS.nameLength), controller: board.value.id })
        await save(half)
      }
      return true
    })
    if (!done) return
    // The keys travel on into the editor's picture of the keyboard.
    const ids = drafted.value?.ids ?? []
    setBoardIds((pos) => ids[pos])
    let leaving: Promise<void> | undefined
    await morph(() => void (leaving = leaveSetup(all)), 5, true)
    await leaving
  }

  /** The halves are set up: the editor takes over. */
  async function leaveSetup(all: Session[]) {
    for (const half of all) {
      resume.delete(half.id)
      led.delete(half.id)
      kept.delete(half.id)
      half.setup = false
    }
    relink()
    app.currentId = all[0].id
    // Older firmware only starts using the cable with its next start.
    for (const half of all) {
      if (needsRestart(half)) await attempt(() => restart(half))
    }
  }

  // --- Restore from a file ---------------------------------------------------------
  // A keyboard file saved before (Share → Save as file) puts wiring, layout and
  // keymap back at once, for a board that was wiped or flashed anew. So does a
  // keyboard brought over from QMK or POG v1; what did not come along is listed.
  const backup = ref<Definition>()
  const backupSource = ref<string>()
  const backupNotes = ref<string[]>([])
  const backupInput = ref<HTMLInputElement>()
  async function pickBackup(event: Event) {
    const input = event.target as HTMLInputElement
    const files = [...(input.files ?? [])]
    input.value = ''
    if (!files.length) return
    try {
      const opened = await openKeyboardFiles(files)
      const chosen = opened.definition
      if (chipFamily(chosen.mcu) !== chipFamily(info.mcu)) throw new Error(`This file is for a ${chipLabel(chosen.mcu)} controller.`)
      if (chosen.halves.length < halves.value.length) throw new Error('This file is for a keyboard in one piece, but two halves are being set up.')
      backup.value = chosen
      backupSource.value = opened.source
      backupNotes.value = opened.notes
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'error')
    }
  }
  /** The file's halves, first half first, the way the halves here are ordered. */
  const backupHalves = computed(() =>
    backup.value ? [...backup.value.halves.keys()].sort((a, b) => splitOffset(backup.value!.halves[a].hardware) - splitOffset(backup.value!.halves[b].hardware)) : [],
  )
  async function restoreBackup() {
    const chosen = backup.value
    if (!chosen) return
    backup.value = undefined
    applying.value = true
    await stopProbing()
    const all = [...ordered.value]
    const done = await attempt(async () => {
      for (const [index, half] of all.entries()) await applyDefinition(half, chosen, backupHalves.value[index] ?? index)
      return true
    })
    applying.value = false
    if (!done) {
      if (step.value === 'keys') await startProbing()
      return
    }
    toast(backupSource.value ? `Set up as ${chosen.name}` : `Restored ${chosen.name}`)
    await leaveSetup(all)
  }

  // --- What is on the screen -----------------------------------------------------
  const view = computed(() => (step.value === 'keys' && (cable.state === 'searching' || found.value || aboutToSearch.value) ? 'cable' : step.value))
  /** Two boards are in play, so finding their cable is a step of its own. */
  const splitFlow = computed(
    () => intended.value || view.value === 'cable' || arrivals.value.length > 0 || (!alone.value && !!other.value && !other.value.closed && isFresh(other.value)),
  )
  /** After the rows comes a suggested keyboard, unless the user declined it. */
  const offersKeyboard = computed(() => !!suggestion.value && !(byHand.value && view.value === 'letters'))
  /** The halves in play talk by Bluetooth, or are about to. */
  const wireless = computed(() => byRadio.value || !!radioOf(props.session) || radioBoth.value)
  const guideSteps = computed(() => [...(splitFlow.value ? ['Plug in', 'Firmware', wireless.value ? 'Join the halves' : 'Find the cable'] : ['Plug in', 'Firmware']), 'Find the keys', 'Rows', ...(offersKeyboard.value ? ['Your keyboard'] : fitsLetters.value ? ['Letters'] : [])])
  const guideAt = computed(() => {
    if (view.value === 'cable') return 2
    const keysAt = guideSteps.value.indexOf('Find the keys')
    return keysAt + (view.value === 'rows' ? 1 : view.value === 'letters' || view.value === 'suggest' ? 2 : 0)
  })
  /** The menu of things most keyboards do not have. */
  const menu = ref(false)
  /** The whole controller is shown, or the explanation of how keys are found. */
  const pins = ref(false)
  function showPins(explain: boolean) {
    explaining.value = explain
    pins.value = true
  }
  /** Pins of the board in front that are not looked at for keys. */
  const takenPins = computed(() => {
    const link = isSplit.value ? cableOf(shown.value.session) : undefined
    return [...reserved, ...(link ? [link.tx, link.rx] : [])]
  })
  /**
   * Connections that were there before any key was pressed, on pins the user
   * could have wired. Pins that only one shape of the board brings out are
   * busy with the board's own parts on the other shape and say nothing.
   */
  const stuckPins = computed(() => {
    const ambiguous = new Set(boardId.value === AUTO ? shapes.flatMap((shape) => shape.internal.map((i) => i.pin)) : [])
    return halves.value.some((half) => {
      // A knob can rest with a contact closed; once it is found, that is no stuck key.
      const knobs = new Set(setupOf(half).encoders.flatMap((e) => [e.a, e.b]))
      return setupOf(half).collector.stuck.some((contact) => {
        // A connection between two pins at rest can be a sensor key that
        // opens when pressed; the result step tells about those.
        if ('Link' in contact) return false
        const pin = 'Ground' in contact ? contact.Ground : contact.Supply
        return !('Ground' in contact && knobs.has(pin)) && !ambiguous.has(pin)
      })
    })
  })

  const canContinue = computed(() => {
    if (cable.state === 'searching' || flashing.value !== 'idle') return false
    if (step.value === 'keys') {
      if (findingKnob.value) return false
      if (oneControllerSplit.value) {
        return splitAt.value !== undefined && banks.value.length === 2 && banks.value.every((bank) => bankCount(bank) > 0)
      }
      return !lonelyHalf.value && halves.value.every((half) => setupOf(half).collector.keys.length > 0)
    }
    return true
  })

  /** Whether the explanation of how keys are found is open. */
  const explaining = ref(false)

  function next() {
    if (step.value === 'keys') allPressed()
    else if (step.value === 'rows') {
      byHand.value = false
      suggestLayer.value = 0
      if (suggestion.value) go('suggest')
      else if (fitsLetters.value) go('letters')
      else apply()
    }
    else if (step.value === 'suggest') apply()
    else if (step.value === 'letters') apply()
    else go('keys')
  }
  const back = () => go(step.value === 'letters' || step.value === 'suggest' ? 'rows' : 'keys')
  const nextLabel = computed(() => {
    if (applying.value) return 'Saving…'
    if (view.value === 'keys' || view.value === 'cable') return "That's all of them"
    if (view.value === 'suggest') return 'This is my keyboard'
    if (view.value === 'rows') return rowsMarked.value ? (suggestion.value || fitsLetters.value ? 'Continue' : 'Finish') : 'Skip'
    if (view.value === 'letters') return lettersPlaced.value ? 'Finish' : 'Skip'
    if (view.value === 'result') return 'Press the keys again'
    return isSplit.value ? 'Press the keys' : 'Continue'
  })
  const wizard = {
    session: computed(() => props.session),
    info,
    direction,
    go,
    boards,
    AUTO,
    shapes,
    boardId,
    boardOf,
    board,
    boardName,
    reserved,
    nameOf,
    isUsb,
    canSplit,
    stale,
    cableOf,
    radioOf,
    isFresh,
    others,
    otherId,
    other,
    second,
    intended,
    cable,
    halves,
    isSplit,
    oneControllerSplit,
    splitAt,
    splitProblem,
    startOneControllerSplit,
    finishLeftHalf,
    undoSplit,
    cancelOneControllerSplit,
    findSplit,
    banks,
    bankKeys,
    bankCount,
    bankLast,
    removeKey,
    canSwap,
    lonelyHalf,
    setUpAlone,
    findCable,
    flashing,
    flashProblem,
    updateThis,
    behind,
    updateBehind,
    updateOther,
    arrivals,
    installNew,
    installWaiting,
    picture,
    bothReady,
    radioBoth,
    linkByRadio,
    joinByRadio,
    heard,
    wireless,
    mainId,
    mainHalf,
    setMain,
    toggleMain,
    setupOf,
    keyTotal,
    findingKnob,
    bump,
    firstId,
    ordered,
    shown,
    sideName,
    awayKeys,
    unequal,
    swapSides,
    undoLast,
    endsOf,
    rowsOf,
    strayKey,
    toggleRowEnd,
    findKnob,
    cancelKnob,
    problem,
    roles,
    drafted,
    offered,
    suggestion,
    suggestionId,
    byHand,
    useSuggestion,
    arrangeByHand,
    guessRows,
    catalogue,
    pickedCard,
    pickKeyboard,
    rowShapes,
    rowShape,
    pickShape,
    suggestLayer,
    celebrating,
    isGuessedEnd,
    likelyEnds,
    rowsGuessed,
    fitting,
    morphing,
    morphId,
    moveKey,
    forMac,
    homeRowMods,
    alphasId,
    letterRows,
    lettersPlaced,
    letters,
    rowTexts,
    paintAt,
    stroke,
    keysOfRow,
    paintFrom,
    clearLetters,
    applying,
    backup,
    backupSource,
    backupNotes,
    backupInput,
    pickBackup,
    restoreBackup,
    view,
    guideSteps,
    guideAt,
    menu,
    pins,
    showPins,
    takenPins,
    stuckPins,
    canContinue,
    explaining,
    next,
    back,
    nextLabel,
  }
  provide(wizardKey, wizard)
  return wizard
}

type Wizard = ReturnType<typeof createWizard>
const wizardKey: InjectionKey<Wizard> = Symbol('wizard')

/** The wizard a step belongs to. */
export function useWizard(): Wizard {
  const wizard = inject(wizardKey)
  if (!wizard) throw new Error('A wizard step outside the wizard')
  return wizard
}
