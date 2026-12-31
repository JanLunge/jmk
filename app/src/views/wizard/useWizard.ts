// The state of a first-time setup, shared by the wizard and its steps. The
// wizard creates it once; each step reads it with useWizard().
import { computed, inject, onBeforeUnmount, onMounted, provide, reactive, ref, shallowRef, watch, type InjectionKey } from 'vue'
import type { PinRole } from '../../components/BoardDiagram.vue'
import type { PictureBoard } from '../../components/SplitPicture.vue'
import { app, attempt, benchOf, cabled, pairUp, partnerOf, relink, toast } from '../../lib/app'
import { boardsFor, chipFamily, chipLabel, findBoard, genericBoard, pinLabel, pinsOfAnyShape, shapeFromPins, wirablePins } from '../../lib/boards'
import type { BootDrive } from '../../lib/desktop'
import { localPositions, type Definition } from '../../lib/definition'
import { openKeyboardFiles } from '../../lib/import'
import { arrivals as allArrivals, installArrival, installOnBoard, updateDue, updateFirmware } from '../../lib/firmware'
import { chooseLink, findWires, likelyHalf } from '../../lib/cable'
import { encoderContacts, encoderPins, KeyCollector, KnobFinder, pinsOf, SETTLE_MS } from '../../lib/collector'
import { acknowledge } from '../../lib/sound'
import { inferWiring, type KeySignature } from '../../lib/infer'
import { displayPins, HEIGHT_TEST_PICTURE, NO_PICTURE } from '../../lib/display'
import { isTrackpad, pointerPins } from '../../lib/pointers'
import { NEVER, withSetting } from '../../lib/pointerSettings'
import { RENEW_MS } from '../../lib/smoothscroll'
import { AS_THE_CHIP, directionsFrom, isClear, type Directions, type Swipe } from '../../lib/swipes'
import { ENCODERS_PROTOCOL, moreWiringLimit } from '../../lib/client'
import { bounds, hasKey, NO_KEY, UNIT } from '../../lib/layout'
import { ALPHA_ROW_LENGTH, ALPHAS, letterActions, NUMBER_ROW, rowFrom, rowLayout, splitRows } from '../../lib/starter'
import { pictureOf, shapeOf, suggestions, type Suggestion, type SuggestOptions } from '../../lib/suggest'
import { keyboardsOf } from '../../lib/catalogue'
import { applyKnownMatch, knownKeys, knownPicture, matchKnown, swapConfirmedMatch, type KnownKeyboard, type Match } from '../../lib/known'
import { setModel } from '../../lib/model'
import { morph, setBoardIds } from '../../lib/morph'
import type { Action, Contact, Encoder, HardwareConfig, KeyGeometry, Pin } from '../../lib/protocol'
import { LIMITS } from '../../lib/protocol'
import { addFoundDisplay, addFoundTrackpads, applyDefinition, canLinkAnyPins, canShareWire, canStyleDisplay, changePointer, hasRadio, linkFor, radioLink, isConfigured, knobSpot, linkPins, pinsInUse, reserveBoardPins, splitOffset, needsRestart, restart, save, setActions, setDisplay, setDisplayLook, setDisplayPicture, setHardware, setLayerCount, setLayout, setLetterRows, setMeta, SPLIT_PROTOCOL, starterLayout, type Session } from '../../lib/session'

// Where each keyboard's setup had got to, so it carries on there when the
// keyboard drops off for a firmware update and comes back.
const resume = new Map<string, { step: 'board' | 'shape' | 'keys'; boardId: string }>()
/** Halves whose setup runs from the other half's wizard: their id, and the id of the half showing it. */
const led = new Map<string, string>()

interface FoundKnob extends Encoder {
  /** The key that pressing the knob is. */
  press?: KeySignature
}

/** A press that told which key a knob's press is: undo takes it back. */
interface KnobPress {
  half: string
  knob: FoundKnob
  /** Knobs this key was the press of before, which it no longer is. */
  displaced: FoundKnob[]
  /** Whether the press was a key not found before, which undo takes back too. */
  added: boolean
}

interface HalfSetup {
  collector: KeyCollector
  encoders: FoundKnob[]
  finder?: KnobFinder
  /** The knob just found, while the user is asked to press it. */
  pressing?: FoundKnob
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
  /** The half of each key found, or a knob's press told, oldest first, for taking the last one back. */
  history: (string | KnobPress)[]
  /** The known keyboard the user said this is, kept like the keys, so that a board unplugged after it comes back to it. */
  known?: {
    match: Match
    /** The keys as pressed before it was confirmed, by half: undo goes back to them. */
    pressed: Map<string, KeySignature[]>
    /** Which half was first before it was confirmed, so undo puts it back too. */
    first?: string
  }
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
  const STEPS = ['board', 'shape', 'keys', 'rows', 'suggest', 'letters', 'trackpad', 'display', 'result'] as const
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
  const boardId = ref(resumed?.boardId || props.session.settings.meta.controller || (shapes.length > 1 || openEnded ? AUTO : boards.value[0].id))
  const usedPins = computed(() =>
    [...mine.setups.values()].flatMap((setup) => [
      ...setup.collector.keys.flatMap((key) => (key.kind === 'link' ? [key.driven, key.sensed] : [key.pin])),
      ...setup.encoders.flatMap(encoderPins),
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
  const reserved = reactive(new Set<Pin>(props.session.settings.hardware.reserved_pins))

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
  const nameOf = (s: Session) => s.settings.meta.name || s.demo?.label || `${s.transport.label} …${serial(s)}`
  const isUsb = props.session.transport.kind === 'usb'
  const canSplit = (s: Session) => s.info.protocol >= SPLIT_PROTOCOL
  /** The app carries newer firmware than this board runs, and can install it here. */
  const stale = (s: Session) => !canSplit(s) || updateDue(s)
  /** The cable pins known for a half: just found, or set up before. */
  const cableOf = (s: Session) => s.cable ?? linkPins(s.settings.hardware)
  /** A half that is to talk to the other one by Bluetooth: just chosen, or set up before. */
  const radioOf = (s: Session) => s.radio ?? radioLink(s.settings.hardware)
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
  const alone = ref(false)
  const cable = reactive({ state: 'idle' as 'idle' | 'searching' | 'found' | 'none' | 'failed', progress: 0, problem: '' })
  const halves = computed<Session[]>(() => (second.value ? [props.session, second.value] : [props.session]))
  const isSplit = computed(() => halves.value.length === 2)
  /** A half of a split keyboard whose other half is not plugged into the computer. */
  const lonelyHalf = computed(
    () => !isSplit.value && !alone.value && (intended.value || props.session.settings.hardware.split !== 'None') && cable.state !== 'searching',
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
    if (session.settings.lighting.pin !== null) taken.add(session.settings.lighting.pin)
    attachmentPins(session).forEach((pin) => taken.add(pin))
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
    const before = pair.map((half) => half.settings.hardware)
    for (const half of pair) heard[half.id] = false
    const wasProbing = probing
    await stopProbing()
    let joinedNow = false
    try {
      for (const [index, half] of pair.entries()) {
        await setHardware(half, { ...half.settings.hardware, split: { Half: { link: { Ble: { main: index === 0 } }, offset: 0 } } })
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
  const pressingKnob = computed(() => halves.value.some((half) => setupOf(half).pressing))
  const bump = ref(0)
  /** The half whose key was pressed first: its keys come first and are drawn on the left. */
  const firstId = ref(mine.firstId)
  watch(firstId, (id) => (mine.firstId = id))
  /** The half that was pressed last; its board is the one drawn. */
  const shownId = ref(props.session.id)
  const ordered = computed(() => {
    const list = halves.value
    return list.length === 2 && firstId.value === list[1].id ? [list[1], list[0]] : list
  })
  const shown = computed(() => halves.value.find((half) => half.id === shownId.value) ?? props.session)
  const sideName = (half: Session) => (!isSplit.value ? '' : ordered.value[0] === half ? 'Left half' : 'Right half')

  /** The half that is unplugged right now, as far as its keys are known. */
  const awayKeys = computed(() => (intended.value && !second.value ? (setups.get(secondId.value!)?.collector.keys.length ?? 0) : undefined))
  /** Halves usually have the same number of keys; a difference may be a key not pressed yet. */
  const unequal = computed(() => {
    if (!isSplit.value) return undefined
    const [left, right] = ordered.value.map((half) => setupOf(half).collector.keys.length)
    return left !== right && Math.max(left, right) >= 4 ? { left, right, more: Math.abs(left - right), on: left > right ? 'right' : 'left' } : undefined
  })

  // --- Which keyboard it is, by its wiring -------------------------------------
  /** How many candidate keyboards to show at once while narrowing down. */
  const MAX_KNOWN_GUESSES = 5
  /** Known keyboards wired like the keys pressed so far, the likeliest first. */
  const knownMatches = computed(() => (keyTotal.value ? matchKnown(ordered.value.map((half) => setupOf(half).collector.keys), ordered.value.map((half) => half.info.mcu)) : []))
  /** The suggestion a known keyboard is drawn as, the one the setup ends with when it is confirmed. */
  const knownSuggestion = (keyboard: KnownKeyboard): Suggestion | undefined => shapeOf(keyboard)
  /**
   * Up to `MAX_KNOWN_GUESSES` likeliest matching keyboards, each drawn whole
   * with the keys pressed so far lit, narrowing down with each press.
   */
  const knownGuesses = computed(() => {
    const shown = knownMatches.value.slice(0, MAX_KNOWN_GUESSES)
    if (!shown.length) return []
    const pressed = ordered.value.map((half) => setupOf(half).collector.keys)
    const countOf = (keyboard: KnownKeyboard) => keyboard.halves.reduce((sum, half) => sum + half.rows.flat().length, 0)
    const sameNameAndCount = (keyboard: KnownKeyboard) =>
      shown.filter((other) => other.keyboard.name === keyboard.name && countOf(other.keyboard) === countOf(keyboard)).length > 1
    return shown.map((match) => {
      const shape = knownSuggestion(match.keyboard)
      const picture = shape && knownPicture(match, pressed, pictureOf(shape))
      const unpressed = picture ? [...picture.layout.keys()].filter((pos) => !picture.lit.includes(pos)) : []
      const keys = countOf(match.keyboard)
      const detail = sameNameAndCount(match.keyboard) ? match.keyboard.id : `${keys} keys`
      const needsOtherHalf = ordered.value.length < match.keyboard.halves.length || lonelyHalf.value
      // Each half's own keys show its wiring and controller: one not pressed on yet is not known.
      const needsKeyOnEach = !needsOtherHalf && pressed.some((keys) => !keys.length)
      const canSkip = match.settled && !needsOtherHalf && !needsKeyOnEach && onUsablePins(match, pressed)
      return { id: match.keyboard.id, name: match.keyboard.name, detail, picture, unpressed, match, canSkip, needsOtherHalf, needsKeyOnEach }
    })
  })
  /**
   * Every key the match fills in is on a pin this half's keys may be on:
   * not one kept for the board, the cable or the lights. One that is would be
   * wiring the firmware does not take; the keys are then pressed as usual.
   */
  function onUsablePins(match: Match, pressed: KeySignature[][]): boolean {
    const keys = knownKeys(match, pressed)
    return (
      !!keys &&
      keys.every((half, at) => {
        const usable = new Set(candidatesOf(ordered.value[at]))
        return half.every((key) => (key.kind === 'link' ? usable.has(key.driven) && usable.has(key.sensed) : usable.has(key.pin)))
      })
    )
  }
  /** How many more matching keyboards are hidden beyond `MAX_KNOWN_GUESSES`. */
  const knownMore = computed(() => Math.max(0, knownMatches.value.length - MAX_KNOWN_GUESSES))
  /** The known keyboard the user said this is: its rows are the rows. */
  const confirmedKnown = ref<Match | undefined>(mine.known?.match)
  watch(confirmedKnown, (match) => {
    if (match && mine.known) mine.known.match = match
  })
  /**
   * It is the keyboard guessed: every key it has counts as pressed, and its
   * rows are known. One that can have knobs stays to have them turned;
   * any other goes on at once (`afterKeys`).
   */
  function confirmKnown(chosen: Match) {
    if (lonelyHalf.value) return
    const halvesNow = ordered.value
    const pressed = halvesNow.map((half) => setupOf(half).collector.keys)
    if (!onUsablePins(chosen, pressed)) return
    const applied = applyKnownMatch(chosen, halvesNow.map((half, at) => ({ id: half.id, keys: pressed[at] })))
    if (!applied) return
    // A keyboard picked from the catalogue before is not this one.
    modelId.value = undefined
    mine.known = { match: applied.match, pressed: new Map(halvesNow.map((half, at) => [half.id, [...pressed[at]]])), first: firstId.value }
    for (const half of halvesNow) {
      ensure(half)
      const collector = setupOf(half).collector
      collector.keys = applied.keysByHalf.get(half.id)!
      collector.last = undefined
    }
    if (halvesNow.length === 2 && applied.order[0] !== halvesNow[0].id) firstId.value = applied.order[0]
    confirmedKnown.value = applied.match
    rowEnds.value = {}
    bump.value++
    if (!mayHaveKnobs.value) afterKeys()
  }
  /** The confirmed keyboard can have rotary knobs: the keys step asks for them to be turned. */
  const mayHaveKnobs = computed(() => !!confirmedKnown.value?.keyboard.halves.some((half) => half.knobs?.length))
  /**
   * On from the keys: for a confirmed keyboard whose keys are still its own,
   * to the finished keyboard, as its rows are known; else to the rows.
   */
  function afterKeys() {
    const match = confirmedKnown.value
    const shape = match && knownSuggestion(match.keyboard)
    if (
      problem.value ||
      !match ||
      !shape ||
      ordered.value.length !== match.keyboard.halves.length ||
      !ordered.value.every((half) => knownRowsOf(half))
    ) {
      return allPressed()
    }
    suggestionId.value = shape.id
    afterRows()
  }
  /** Back to the keys as they were pressed before the keyboard was confirmed. */
  function unconfirmKnown() {
    for (const [id, keys] of mine.known?.pressed ?? []) {
      const collector = setups.get(id)?.collector
      if (collector) collector.keys = keys
    }
    firstId.value = mine.known?.first
    mine.known = undefined
    confirmedKnown.value = undefined
    bump.value++
  }
  /** The confirmed keyboard's row lengths for a half, while its keys are still the keyboard's. */
  function knownRowsOf(half: Session): number[] | undefined {
    const match = confirmedKnown.value
    const at = ordered.value.indexOf(half)
    const own = match && at >= 0 && at < match.halves.length ? match.keyboard.halves[match.halves[at]] : undefined
    if (!own || own.rows.flat().length !== setupOf(half).collector.keys.length) return undefined
    return own.rows.map((row) => row.length)
  }

  function swapSides() {
    if (ordered.value.length === 2) {
      firstId.value = ordered.value[1].id
      if (confirmedKnown.value) confirmedKnown.value = swapConfirmedMatch(confirmedKnown.value)
    }
  }

  /** Take back the key found last; right after a keyboard was confirmed, take back that. */
  function undoLast() {
    if (mine.known) return unconfirmKnown()
    for (let entry = mine.history.pop(); entry; entry = mine.history.pop()) {
      const setup = setups.get(typeof entry === 'string' ? entry : entry.half)
      if (typeof entry !== 'string' && setup && unpress(setup, entry)) break
      if (typeof entry !== 'string' && !entry.added) continue
      const collector = setup?.collector
      if (!collector?.keys.length) continue
      collector.remove(collector.keys.length - 1)
      break
    }
    if (keyTotal.value === 0) firstId.value = undefined
    bump.value++
  }

  /** The pins of a half's trackballs, trackpads and display. The keyboard refuses to look for keys or a cable there. */
  function attachmentPins(half: Session): Pin[] {
    const { pointers, display } = half.settings
    return [...pointers.flatMap(pointerPins), ...(display ? displayPins(display) : [])]
  }

  const candidatesOf = (half: Session) => {
    const link = isSplit.value ? cableOf(half) : undefined
    const attachments = attachmentPins(half)
    // The light chain's pin is driven by the firmware and never part of the key wiring.
    return reachable(half).filter((pin) => !reserved.has(pin) && !attachments.includes(pin) && pin !== link?.tx && pin !== link?.rx && pin !== half.settings.lighting.pin)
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
      // Older firmware can only be told of knobs that connect pins to ground.
      const anyWiring = half.info.protocol >= ENCODERS_PROTOCOL
      const found = setup.finder.update(contacts.filter((contact) => anyWiring || 'Ground' in contact))
      if (found) {
        const [a, b] = found
        setup.encoders.push({ a, b, steps_per_detent: 4 })
        setup.pressing = setup.encoders.at(-1)
        setup.collector.setKnobContacts(knobContactsOf(setup))
        if (keyTotal.value === 0) firstId.value = undefined
        halves.value.forEach((each) => (setupOf(each).finder = undefined))
        bump.value++
      }
      return
    }
    if (findingKnob.value) return
    if (step.value === 'rows') return onRowPress(half, contacts)
    const before = setup.collector.last
    const count = setup.collector.keys.length
    const presses = setup.collector.presses
    setup.collector.update(contacts)
    const added = setup.collector.keys.length > count
    let knobPress: KnobPress | undefined
    if (setup.collector.presses > presses) {
      acknowledge(added ? 'new' : 'known')
      knobPress = notePress(half, setup, added)
    }
    if (setup.collector.keys.length > count || setup.collector.last !== before) {
      firstId.value ??= half.id
      shownId.value = half.id
    }
    if (knobPress) mine.history.push(knobPress)
    else if (added) mine.history.push(half.id)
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
  function guessedEnds(half: Session): number[] {
    void bump.value
    const count = setupOf(half).collector.keys.length
    // Each half on its own: the other one's keys may not be pressed yet, and the halves of a split are usually alike.
    const index = Math.max(0, results.value.findIndex((each) => each.half === half))
    const likely = suggestions(isSplit.value ? [count, count] : [count])
    // The confirmed keyboard's own rows; else the shape picked on the rows screen, where several keyboards
    // have this many keys; the likeliest until then.
    const rows = knownRowsOf(half) ?? (likely.find((each) => each.id === guessId.value) ?? likely[0])?.halves[isSplit.value ? index : 0]?.rows
    if (!rows) return []
    let at = 0
    // The last row ends where the keys do, which needs no mark.
    return rows.slice(0, -1).map((length) => (at += length) - 1)
  }
  /** A row end that is the app's guess and not the user's doing. */
  const isGuessedEnd = (half: Session, n: number) => endsOf(half).includes(n) && !rowEnds.value[half.id]?.set.includes(n)
  /**
   * Where the rows probably end while keys are still being pressed: as
   * guessed for this many keys, and until there is a guess, after every
   * fifth key of a split's half, whose rows are five keys more often than not.
   */
  function likelyEnds(half: Session): number[] {
    const guessed = guessedEnds(half)
    if (guessed.length || !isSplit.value) return guessed
    const count = setupOf(half).collector.keys.length
    return [...Array(Math.floor(count / 5)).keys()].map((row) => row * 5 + 4)
  }
  function endsOf(half: Session): number[] {
    const own = rowEnds.value[half.id]
    const guessed = guessedEnds(half)
    if (!own) return guessed
    return [...new Set([...own.set, ...guessed.filter((end) => !own.dropped.includes(end))])].sort((a, b) => a - b)
  }
  /** The rows are as the app guessed them, not as the user set them. */
  const rowsGuessed = computed(() => halves.value.every((half) => !rowEnds.value[half.id]) && halves.value.some((half) => guessedEnds(half).length > 0))
  const rowsOf = (half: Session) => splitRows(setupOf(half).collector.keys.length, endsOf(half))
  const rowsMarked = computed(() => halves.value.some((half) => endsOf(half).length > 0))
  /** A key pressed here that was not pressed before: it joins the others, at the end. */
  const strayKey = ref(false)
  /** A name for a key that stays its own from step to step, whatever its place in the order. */
  function morphId(half: Session, n: number): string | undefined {
    const key = setupOf(half).collector.keys[n]
    if (!key) return undefined
    const pins = key.kind === 'link' ? `l${key.driven}-${key.sensed}` : `${key.kind[0]}${key.pin}`
    return `${halves.value.indexOf(half)}:${pins}${key.inverted ? 'i' : ''}`
  }
  /** Drag a key to another place in the order it was pressed in. */
  function moveKey(half: Session, from: number, to: number) {
    setupOf(half).collector.move(from, to)
    shownId.value = half.id
    bump.value++
  }
  /** A click on a key of the rows screen: it ends its row, or stops ending it. */
  function toggleRowEnd(half: Session, n: number) {
    const { set, dropped } = rowEnds.value[half.id] ?? { set: [], dropped: [] }
    const without = (list: number[]) => list.filter((end) => end !== n)
    const next = set.includes(n)
      ? { set: without(set), dropped: [...dropped, n] }
      : endsOf(half).includes(n)
        ? { set, dropped: [...dropped, n] }
        : { set: [...set, n], dropped: without(dropped) }
    rowEnds.value = { ...rowEnds.value, [half.id]: next }
    shownId.value = half.id
  }
  /**
   * A key pressed on the keyboard, on the rows screen: its row ends there,
   * for sure. Pressed again, it does not. The rows are pressed from the top,
   * so a guessed end before this one that was not pressed itself is wrong
   * and goes; the guesses after it stay until their rows are reached.
   */
  function pressRowEnd(half: Session, n: number) {
    const { set, dropped } = rowEnds.value[half.id] ?? { set: [], dropped: [] }
    if (set.includes(n)) return toggleRowEnd(half, n)
    const passed = guessedEnds(half).filter((end) => end < n && !set.includes(end))
    rowEnds.value = { ...rowEnds.value, [half.id]: { set: [...set, n], dropped: [...new Set([...dropped.filter((end) => end !== n), ...passed])] } }
    shownId.value = half.id
  }
  function onRowPress(half: Session, contacts: Contact[]) {
    const collector = setupOf(half).collector
    const [count, presses] = [collector.keys.length, collector.presses]
    collector.update(contacts)
    if (collector.keys.length > count) {
      // A key that was missed before. It goes to the end, and is dragged from there to where it belongs.
      mine.history.push(half.id)
      shownId.value = half.id
      strayKey.value = true
    } else if (collector.presses > presses && collector.last !== undefined) {
      strayKey.value = false
      pressRowEnd(half, collector.last)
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

  // --- Trackpads ------------------------------------------------------------------
  /** The trackpads of the halves in play: each its half, and its place among the pointers there. */
  const allTrackpads = computed(() =>
    halves.value.flatMap((half) => half.settings.pointers.flatMap((pointer, index) => (isTrackpad(pointer) ? [{ half, index }] : []))),
  )
  /** The trackpad the page is about. */
  const trackpadShown = shallowRef<{ half: Session; index: number }>()
  /** The part of the page: asking for one of the swipes, or its settings, to try it with. */
  const trackpadPart = ref<'down' | 'right' | 'settings'>('down')
  /** The last swipe did not tell anything. */
  const swipeUnclear = ref(false)
  /** A pause this long ends a swipe. */
  const SWIPE_END_MS = 400
  /** What ends a part of the page: both swipes, its big button, the wish to swipe again, or leaving the page. */
  type PartEnd = Directions | 'next' | 'again' | 'left'
  let endPart: (end: PartEnd) => void = () => {}
  const partEnds = () => new Promise<PartEnd>((resolve) => (endPart = resolve))

  /** Ask for a swipe down and one to the right, and end the part with them. Returns how to stop. */
  function listenForSwipes(): () => void {
    let swipe: Swipe = { x: 0, y: 0 }
    let down: Swipe = swipe
    let pause: ReturnType<typeof setTimeout> | undefined
    trackpadPart.value = 'down'
    swipeUnclear.value = false

    function swipeEnds() {
      const done = swipe
      swipe = { x: 0, y: 0 }
      swipeUnclear.value = !isClear(done)
      if (swipeUnclear.value) return
      if (trackpadPart.value === 'down') {
        down = done
        trackpadPart.value = 'right'
        return
      }
      const directions = directionsFrom(down, done)
      if (directions) return endPart(directions)
      // Both went the same way, and nobody knows which one was wrong.
      trackpadPart.value = 'down'
      swipeUnclear.value = true
    }

    // On a split that was set up before, the half that types sends the scrolling of both.
    const listening = halves.value.map((half) => ({ half, onScroll: half.client.onScroll }))
    const addToSwipe = (x: number, y: number) => {
      swipe = { x: swipe.x + x, y: swipe.y + y }
      clearTimeout(pause)
      pause = setTimeout(swipeEnds, SWIPE_END_MS)
    }
    for (const { half } of listening) half.client.onScroll = addToSwipe
    // A keyboard sends its scrolling here only while it is asked to.
    const ask = () => {
      for (const { half } of listening) if (!half.closed) half.client.hostScroll(true).catch(() => {})
    }
    ask()
    const renewing = setInterval(ask, RENEW_MS)
    return () => {
      clearInterval(renewing)
      clearTimeout(pause)
      for (const { half, onScroll } of listening) {
        half.client.onScroll = onScroll
        if (!half.closed) half.client.hostScroll(false).catch(() => {})
      }
    }
  }

  /** Ask which way a trackpad sits, and set it up by that. Skipped, it stays as it was. */
  async function askDirections(half: Session, index: number): Promise<PartEnd> {
    const pointer = half.settings.pointers[index]
    const ended = partEnds()
    // Its movement comes here as scrolling, so that the mouse pointer stays
    // still. A tap must not click either, and a glide would only take time.
    const noGlide = withSetting(pointer, 'GlideSpeedThreshold', NEVER)
    const noGlideOrTaps = withSetting({ ...pointer, settings: noGlide }, 'TapMs', 0)
    await changePointer(half, index, { ...AS_THE_CHIP, scroll: true, settings: noGlideOrTaps })
    const stopListening = listenForSwipes()
    trackpadShown.value = { half, index }
    const end = await ended
    stopListening()
    if (!half.closed) await changePointer(half, index, typeof end === 'object' ? { ...pointer, ...end } : pointer)
    return end
  }

  /** Let the user try the trackpad with its settings beside it. */
  function showSettings(): Promise<PartEnd> {
    trackpadPart.value = 'settings'
    return partEnds()
  }

  /** One trackpad after the other, then on to the displays. */
  let settingUp = Promise.resolve()
  async function setUpTrackpads() {
    for (const { half, index } of allTrackpads.value) {
      trackpadPart.value = 'down'
      let end: PartEnd = 'again'
      while (end === 'again') {
        end = (await attempt(() => askDirections(half, index))) ?? 'left'
        // The page may have been left while the trackpad was set up.
        if (step.value !== 'trackpad') end = 'left'
        if (end !== 'left') end = await showSettings()
      }
      trackpadShown.value = undefined
      if (end === 'left') return
    }
    afterTrackpads()
  }

  // Unplugged: it is set up again with the keys once it is back.
  watch(
    () => trackpadShown.value?.half.closed,
    (closed) => closed && go('keys'),
  )

  // --- Displays -------------------------------------------------------------------
  /** The halves in play that have a display. */
  const allDisplays = computed(() => halves.value.filter((half) => half.settings.display && canStyleDisplay(half)))
  /** The half whose display shows the test picture, until the user says what they see. */
  const displayAsked = shallowRef<Session>()
  /** The rows the display has, something else than the pictures on the page, or leaving the page. */
  type DisplayAnswer = 32 | 64 | 'other' | 'left'
  let answerDisplay: (answer: DisplayAnswer) => void = () => {}

  /** Have the display show the test picture, ask what the user sees, and set its height by that. */
  async function askDisplayHeight(half: Session): Promise<DisplayAnswer> {
    const display = half.settings.display!
    const answered = new Promise<DisplayAnswer>((resolve) => (answerDisplay = resolve))
    await setDisplayPicture(half, HEIGHT_TEST_PICTURE)
    await setDisplayLook(half, { ...half.settings.displayLook, portrait: false, picture_after_s: 0 })
    await setDisplay(half, { ...display, height: 64 })
    displayAsked.value = half
    const answer = await answered
    displayAsked.value = undefined
    if (!half.closed) {
      await setDisplay(half, typeof answer === 'number' ? { ...display, height: answer } : display)
      await setDisplayLook(half, { ...half.settings.displayLook, picture_after_s: null })
      await setDisplayPicture(half, NO_PICTURE)
    }
    return answer
  }

  /** One display after the other, then the keyboard is saved. */
  async function setUpDisplays() {
    for (const half of allDisplays.value) {
      const answer = (await attempt(() => askDisplayHeight(half))) ?? 'left'
      // The page may have been left while the display was set up.
      if (answer === 'left' || step.value !== 'display') return
    }
    saveKeyboard()
  }

  // Unplugged: it is set up again with the keys once it is back.
  watch(
    () => displayAsked.value?.closed,
    (closed) => closed && go('keys'),
  )

  /** Set up the trackpads and display of each half before the keys are looked for: their pins would look like keys. */
  async function prepareAttachments() {
    for (const half of halves.value) {
      // It still listens for keys if the app was closed during a setup, and does not search then.
      await attempt(() => half.client.stopProbe())
      await attempt(() => addFoundTrackpads(half))
      if (!half.settings.display) await attempt(() => addFoundDisplay(half))
      // The setup went on to something else meanwhile.
      if (!probing) return
    }
  }

  let probing = false
  let preparing = Promise.resolve()
  /** How long a screen of the setup takes to come up. */
  const SCREEN_MS = 300
  /** Whether a key press counts by now. Until then the page says what the app does, not what to press. */
  const hearsKeys = ref(false)
  let hearing: ReturnType<typeof setTimeout> | undefined
  const allCandidates = () => halves.value.map((half) => half.id + ':' + candidatesOf(half).join(',')).join(';')
  async function startProbing() {
    probing = true
    clearTimeout(hearing)
    hearsKeys.value = false
    preparing = prepareAttachments()
    await preparing
    // The setup went on to something else meanwhile.
    if (!probing) return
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
          if (!used.every((pin) => looked.has(pin))) collector.remove(index)
        }
      }
      for (const id of [...setups.keys()]) if (id !== props.session.id && id !== secondId.value) setups.delete(id)
      if (keyTotal.value === 0) firstId.value = undefined
    }
    mine.probed = pins
    for (const half of halves.value) {
      ensure(half)
      // Nothing counts as a press until the screen has been there for a moment.
      setupOf(half).collector.rest(SCREEN_MS)
      half.client.onProbe = (contacts) => onProbe(half, contacts)
      await attempt(() => half.client.startProbe(candidatesOf(half)))
    }
    // Left already.
    if (!probing) return
    clearTimeout(hearing)
    hearing = setTimeout(() => (hearsKeys.value = true), SCREEN_MS + SETTLE_MS)
  }

  async function stopProbing() {
    if (!probing) return
    probing = false
    clearTimeout(hearing)
    hearsKeys.value = false
    await preparing
    for (const half of halves.value) {
      setupOf(half).finder = undefined
      half.client.onProbe = () => {}
      await half.client.stopProbe().catch(() => {})
    }
  }

  const knobContactsOf = (setup: HalfSetup) => setup.encoders.flatMap(encoderContacts)
  /** Which key pressing a knob is, by its place among the keys found, or -1. */
  const pressIndex = (setup: HalfSetup, knob: FoundKnob) => (knob.press ? setup.collector.find(knob.press) : -1)
  /** The key pressed last is the press of the knob that the user was asked to press. */
  function notePress(half: Session, setup: HalfSetup, added: boolean): KnobPress | undefined {
    const { pressing, collector } = setup
    if (!pressing || collector.last === undefined) return undefined
    // A key is under one knob only.
    const displaced = setup.encoders.filter((knob) => knob !== pressing && pressIndex(setup, knob) === collector.last)
    for (const knob of displaced) knob.press = undefined
    pressing.press = { ...collector.keys[collector.last] }
    setup.pressing = undefined
    return { half: half.id, knob: pressing, displaced, added }
  }
  /**
   * Take back what a knob's press told, and ask for it again: the key goes
   * back to the knobs it was the press of. A key the press added is taken
   * back by the caller. False when the knob is gone by now.
   */
  function unpress(setup: HalfSetup, { knob, displaced, added }: KnobPress): boolean {
    if (!setup.encoders.includes(knob)) return false
    const press = knob.press
    knob.press = undefined
    for (const other of displaced) if (setup.encoders.includes(other)) other.press = press && { ...press }
    if (added && setup.collector.keys.length) setup.collector.remove(setup.collector.keys.length - 1)
    // A search for another knob would take the press for its own.
    cancelKnob()
    skipPress()
    setup.pressing = knob
    return true
  }
  const skipPress = () => halves.value.forEach((half) => (setupOf(half).pressing = undefined))
  function findKnob() {
    skipPress()
    for (const half of halves.value) {
      const setup = setupOf(half)
      // The keys found so far are not left out: one of them may be this knob, turned too early.
      // But a pin of the matrix cannot also connect a knob to ground.
      const matrixPins = setup.collector.keys.flatMap((key) => (key.kind === 'link' ? [key.driven, key.sensed] : []))
      setup.finder = new KnobFinder([...matrixPins.map((pin): Contact => ({ Ground: pin })), ...knobContactsOf(setup)])
    }
  }
  function removeKnob(half: Session, index: number) {
    const setup = setupOf(half)
    skipPress()
    setup.encoders.splice(index, 1)
    setup.collector.setKnobContacts(knobContactsOf(setup))
    bump.value++
  }
  const cancelKnob = () => halves.value.forEach((half) => (setupOf(half).finder = undefined))

  // The keyboard reports its contacts while keys are found and while the row ends are pressed.
  const listens = (at: Step) => at === 'keys' || at === 'rows'
  watch(step, async (now) => {
    if (now !== 'keys') skipPress()
    // The trackpad and display work as before again, before anything else starts.
    endPart('left')
    answerDisplay('left')
    await settingUp
    if (step.value !== now) return
    if (listens(now) && !probing) await startProbing()
    else if (!listens(now) && now !== 'result') await stopProbing()
    if (step.value === 'trackpad') settingUp = setUpTrackpads()
    if (step.value === 'display') settingUp = setUpDisplays()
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
    // It lost power, and with it the trackpads and display that were set up: start over with those.
    await stopProbing()
    await startProbing()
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
  onBeforeUnmount(() => {
    endPart('left')
    answerDisplay('left')
    return stopProbing()
  })

  // --- Result ------------------------------------------------------------------
  const results = computed(() =>
    ordered.value.map((half) => ({
      half,
      result: inferWiring(setupOf(half).collector.keys, moreWiringLimit(half.info.protocol) + 1, setupOf(half).collector.stuck, knobContactsOf(setupOf(half))),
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
      const { settle_us = 0, drive_idle_high = false } = half.settings.hardware.scan ?? {}
      const { inverted } = result.wiring
      const hardware: HardwareConfig = {
        matrix: result.wiring.matrix,
        more: result.wiring.more.length ? result.wiring.more : undefined,
        doubles: result.wiring.doubles.length ? result.wiring.doubles : undefined,
        scan: inverted.length || settle_us || drive_idle_high ? { inverted, settle_us, drive_idle_high } : undefined,
        reserved_pins: [...reserved],
        debounce_ms: 5,
        encoders: setupOf(half).encoders.map(({ a, b, steps_per_detent }) => ({ a, b, steps_per_detent })),
        split: !isSplit.value
          ? 'None'
          : radio
            ? { Half: { link: { Ble: { main: half.id === mainId.value } }, offset } }
            : link
              ? { Half: { link: linkFor(link), offset } }
              : 'None',
      }
      hardware.reserved_pins = reserveBoardPins(hardware.reserved_pins, boardOf(half), pinsInUse({ settings: { ...half.settings, hardware } }))
      const plan = { half, hardware, positions: result.wiring.positions, offset }
      offset += localPositions(hardware)
      return plan
    })
  })

  const roles = computed(() => {
    const map = new Map<Pin, PinRole>()
    const half = step.value === 'keys' ? shown.value : props.session
    if (step.value === 'keys') candidatesOf(half).forEach((pin) => map.set(pin, 'candidate'))
    reserved.forEach((pin) => map.set(pin, 'reserved'))
    const link = isSplit.value ? cableOf(half) : undefined
    if (link) [link.tx, link.rx].forEach((pin) => map.set(pin, 'link'))
    setupOf(half).encoders.flatMap(encoderPins).forEach((pin) => map.set(pin, 'encoder'))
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
    return suggestions(results.value.map(({ half }) => setupOf(half).collector.keys.length))
  })
  const suggestionId = ref<string>()
  /** The user said none of the suggestions is their keyboard. */
  const byHand = ref(false)
  /** The suggestions whose rows are the rows as they stand now, guessed or set. */
  const fitting = computed(() =>
    offered.value.filter((each) =>
      each.halves.every((part, index) => {
        const half = results.value[index]?.half
        return !!half && rowsOf(half).map((row) => row.length).join() === part.rows.join()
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
    const picked = alike.find((card) => card.key === modelId.value)
    if (picked) return picked
    // A keyboard found by its wiring is that keyboard, not another of its shape: the catalogue's card
    // of its name, or none where the catalogue does not have it.
    const known = confirmedKnown.value?.keyboard
    if (known) return alike.find((card) => card.keyboard?.name === known.name)
    return alike.length === 1 ? alike[0] : undefined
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
    else afterKeyboard()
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
      const shift = layout.length ? Math.round(bounds(layout.filter(hasKey)).w + 2 * UNIT) : 0
      let own: KeyGeometry[]
      const part = suggested?.halves[index]
      if (part) {
        own = Array.from({ length: localPositions(hardware) - 2 * hardware.encoders.length }, () => ({ ...NO_KEY }))
        positions.forEach((pos, n) => (own[pos] = part.layout[n] ?? { ...NO_KEY }))
        hardware.encoders.forEach(() => own.push(knobSpot(own), { ...NO_KEY }))
      } else if (endsOf(half).length) {
        // Rows as they were pressed. The left half of a split keeps its short rows at the inner edge.
        const rows = rowsOf(half).map((row) => row.map((n) => positions[n]))
        own = rowLayout(rows, localPositions(hardware) - 2 * hardware.encoders.length, isSplit.value && index === 0 ? 'right' : 'left')
        hardware.encoders.forEach(() => own.push(knobSpot(own), { ...NO_KEY }))
      } else {
        own = starterLayout(hardware, positions)
      }
      const firstKnob = own.length - 2 * hardware.encoders.length
      // A knob in the same place as a key is drawn as one with it.
      for (const [index, knob] of setupOf(half).encoders.entries()) {
        const key = own[positions[pressIndex(setupOf(half), knob)]]
        if (hasKey(key)) own[firstKnob + 2 * index] = { ...key }
      }
      layout.push(...own.map((key) => (hasKey(key) ? { ...key, x: key.x + shift } : key)))
      // Keys start empty; the letters step, or the keymap editor later, fills them.
      const mine: Action[] = Array(own.length).fill('Transparent')
      for (const pos of positions) mine[pos] = { Basic: 'None' }
      for (const knob of hardware.encoders.keys()) {
        mine[firstKnob + 2 * knob] = { Basic: { Consumer: 0xea } }
        mine[firstKnob + 2 * knob + 1] = { Basic: { Consumer: 0xe9 } }
      }
      while (actions.length < offset) actions.push('Transparent')
      keys.push(...positions.map((pos) => offset + pos))
      positions.forEach((pos, n) => (ids[offset + pos] = morphId(half, n)))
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
        // Again: firmware without the retry can miss a trackpad in the search before the keys.
        trackpads += (await addFoundTrackpads(half)) ?? 0
        await setActions(half, 0, [...actions.entries()])
        // A suggestion fills the layers above the first too, as far as the keyboard has them.
        const wanted = Math.min(draft.suggested?.layers.length ?? 0, half.info.max_layers)
        if (wanted > half.settings.layers.length) await setLayerCount(half, wanted)
        for (const [layer, filled] of (draft.suggested?.layers ?? []).entries()) {
          if (layer === 0 || layer >= half.settings.layers.length) continue
          await setActions(half, layer, [...filled.entries()])
        }
        // Kept on the keyboard, so another arrangement can be put on the same keys later.
        // The keyboard remembers the three letter rows; a number row is only filled in.
        const placed = draft.suggested?.letterRows ?? letterRows.value.slice(0, 3)
        await setLetterRows(half, placed)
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
  const name = ref(props.session.settings.meta.name || (props.session.demo && !props.session.demo.link ? props.session.demo.label : ''))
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
  const offersKeyboard = computed(() => {
    const onLetters = view.value === 'letters' || ((view.value === 'trackpad' || view.value === 'display') && finishedOn.value === 'letters')
    return !!suggestion.value && !(byHand.value && onLetters)
  })
  /** The halves in play talk by Bluetooth, or are about to. */
  const wireless = computed(() => byRadio.value || !!radioOf(props.session) || radioBoth.value)
  const guideSteps = computed(() => [...(splitFlow.value ? ['Plug in', 'Firmware', wireless.value ? 'Join the halves' : 'Find the cable'] : ['Plug in', 'Firmware']), 'Find the keys', 'Rows', ...(offersKeyboard.value ? ['Your keyboard'] : fitsLetters.value ? ['Letters'] : []), ...(allTrackpads.value.length ? ['Trackpad'] : []), ...(allDisplays.value.length ? ['Display'] : [])])
  const guideAt = computed(() => {
    // Saving comes after every step, whichever page shows it.
    if (applying.value) return guideSteps.value.length - 1
    if (view.value === 'cable') return 2
    const keysAt = guideSteps.value.indexOf('Find the keys')
    if (view.value === 'rows') return keysAt + 1
    if (view.value === 'letters' || view.value === 'suggest') return keysAt + 2
    if (view.value === 'trackpad') return guideSteps.value.indexOf('Trackpad')
    if (view.value === 'display') return guideSteps.value.indexOf('Display')
    return keysAt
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
    const link = isSplit.value ? cableOf(shown.value) : undefined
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
      // A knob can rest with a contact closed or tied to supply; once it is found, that is no stuck key.
      const knobs = new Set(knobContactsOf(setupOf(half)).flatMap((contact) => ('Link' in contact ? [] : pinsOf(contact))))
      return setupOf(half).collector.stuck.some((contact) => {
        // A connection between two pins at rest can be a sensor key that
        // opens when pressed; the result step tells about those.
        if ('Link' in contact) return false
        const pin = 'Ground' in contact ? contact.Ground : contact.Supply
        return !knobs.has(pin) && !ambiguous.has(pin)
      })
    })
  })

  const canContinue = computed(() => {
    if (cable.state === 'searching' || flashing.value !== 'idle') return false
    if (step.value === 'keys') {
      return !lonelyHalf.value && !findingKnob.value && halves.value.every((half) => setupOf(half).collector.keys.length > 0)
    }
    return true
  })

  /** Whether the explanation of how keys are found is open. */
  const explaining = ref(false)

  function next() {
    if (step.value === 'keys') afterKeys()
    else if (step.value === 'rows') afterRows()
    else if (step.value === 'trackpad') {
      if (trackpadShown.value) endPart('next')
      else afterTrackpads()
    }
    else if (step.value === 'display') {
      if (displayAsked.value) answerDisplay('other')
      else saveKeyboard()
    }
    else if (step.value === 'suggest') afterKeyboard()
    else if (step.value === 'letters') afterKeyboard()
    else go('keys')
  }
  /**
   * On from the rows, or from the keys of a keyboard whose rows are known, to
   * the finished keyboard: a suggestion, or letters placed by hand.
   */
  function afterRows() {
    byHand.value = false
    suggestLayer.value = 0
    if (suggestion.value) go('suggest')
    else if (fitsLetters.value) go('letters')
    else afterKeyboard()
  }
  /** The step the keyboard was finished on, before the trackpads and displays. */
  const finishedOn = ref<'rows' | 'suggest' | 'letters'>('rows')
  /** On from the finished keyboard: to the trackpads and displays, if there are any. */
  function afterKeyboard() {
    if (!allTrackpads.value.length && !allDisplays.value.length) return apply()
    finishedOn.value = step.value === 'suggest' || step.value === 'letters' ? step.value : 'rows'
    if (allTrackpads.value.length) go('trackpad')
    else go('display')
  }
  function afterTrackpads() {
    if (allDisplays.value.length) go('display')
    else saveKeyboard()
  }
  /** The keyboard is saved on the step it was finished on, so that its keys travel into the editor. */
  function saveKeyboard() {
    // The rows would listen for keys again.
    if (finishedOn.value !== 'rows') go(finishedOn.value)
    apply()
  }
  function back() {
    if (step.value === 'display' && allTrackpads.value.length) return go('trackpad')
    if (step.value === 'trackpad' || step.value === 'display') {
      // A suggestion that was declined is offered again.
      if (finishedOn.value === 'suggest') byHand.value = false
      return go(finishedOn.value)
    }
    // A keyboard confirmed by its wiring skipped the rows: back from its suggestion is back to the keys.
    if (step.value === 'letters') return go('rows')
    if (step.value === 'suggest') return go(confirmedKnown.value ? 'keys' : 'rows')
    go('keys')
  }
  const nextLabel = computed(() => {
    if (applying.value) return 'Saving…'
    if (view.value === 'keys' || view.value === 'cable') return "That's all of them"
    if (view.value === 'suggest') return 'This is my keyboard'
    if (view.value === 'rows') return rowsMarked.value ? (allTrackpads.value.length || allDisplays.value.length || suggestion.value || fitsLetters.value ? 'Continue' : 'Finish') : 'Skip'
    if (view.value === 'trackpad') return trackpadPart.value === 'settings' ? 'Continue' : 'Skip'
    if (view.value === 'display') return 'Skip'
    if (view.value === 'letters') return !lettersPlaced.value ? 'Skip' : allTrackpads.value.length || allDisplays.value.length ? 'Continue' : 'Finish'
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
    hearsKeys,
    keyTotal,
    findingKnob,
    pressingKnob,
    pressIndex,
    skipPress,
    removeKnob,
    bump,
    firstId,
    ordered,
    shown,
    sideName,
    awayKeys,
    unequal,
    knownGuesses,
    knownMore,
    confirmKnown,
    confirmedKnown,
    mayHaveKnobs,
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
    displayAsked,
    answerDisplay: (answer: DisplayAnswer) => answerDisplay(answer),
    trackpadShown,
    trackpadPart,
    swipeAgain: () => endPart('again'),
    swipeUnclear,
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
