// The state of a first-time setup, shared by the wizard and its steps. The
// wizard creates it once; each step reads it with useWizard().
import { computed, inject, onBeforeUnmount, onMounted, provide, reactive, ref, watch, type InjectionKey } from 'vue'
import type { PinRole } from '../../components/BoardDiagram.vue'
import type { PictureBoard } from '../../components/SplitPicture.vue'
import { app, attempt, benchOf, pairUp, partnerOf, relink, toast } from '../../lib/app'
import { boardsFor, chipLabel, findBoard, genericBoard, pinLabel, pinsOfAnyShape, shapeFromPins, wirablePins } from '../../lib/boards'
import type { BootDrive } from '../../lib/desktop'
import { localPositions, parseDefinition, type Definition } from '../../lib/definition'
import { arrivals as allArrivals, installArrival, installOnBoard, updateDue, updateFirmware } from '../../lib/firmware'
import { chooseLink, findWires, likelyHalf } from '../../lib/cable'
import { KeyCollector, KnobFinder } from '../../lib/collector'
import { acknowledge } from '../../lib/sound'
import { inferWiring } from '../../lib/infer'
import { moreWiringLimit } from '../../lib/client'
import { bounds, hasKey, NO_KEY, UNIT } from '../../lib/layout'
import { ALPHAS, letterActions, rowLayout, splitRows } from '../../lib/starter'
import type { Action, Contact, EncoderConfig, HardwareConfig, KeyGeometry, Pin } from '../../lib/protocol'
import { LIMITS } from '../../lib/protocol'
import { addFoundTrackpads, applyDefinition, canKeepLetterRows, canLinkAnyPins, canShareWire, hasRadio, linkFor, radioLink, isConfigured, knobSpot, linkPins, pinsInUse, reserveBoardPins, splitOffset, needsRestart, restart, save, setHardware, setLayout, setMeta, SPLIT_PROTOCOL, starterLayout, type Session } from '../../lib/session'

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
}
const kept = new Map<string, Kept>()

/** Set up the wizard for a board, and hand it to the steps. Called once from the wizard's setup. */
export function createWizard(props: { session: Session }) {
  // Pressing the keys is the setup. The controller and the split pages are
  // side trips for boards that need them; 'result' only shows when the
  // wiring could not be read.
  const STEPS = ['board', 'shape', 'keys', 'rows', 'letters', 'result'] as const
  type Step = (typeof STEPS)[number]
  const resumed = resume.get(props.session.id)
  const mine: Kept = kept.get(props.session.id) ?? { setups: reactive(new Map()), probed: '', cables: new Map(), radios: reactive(new Map()), history: [] }
  kept.set(props.session.id, mine)
  const step = ref<Step>(resumed?.step ?? 'keys')
  const stepIndex = computed(() => STEPS.indexOf(step.value))
  const direction = ref<'forward' | 'back'>('forward')

  function go(to: Step) {
    direction.value = STEPS.indexOf(to) > stepIndex.value ? 'forward' : 'back'
    step.value = to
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
  const resolvedId = computed(() => (boardId.value === AUTO ? (settledShape.value ?? (openEnded ? 'generic' : shapes[shapes.length - 1].id)) : boardId.value))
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
  const alone = ref(false)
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

  function swapSides() {
    if (ordered.value.length === 2) firstId.value = ordered.value[1].id
  }

  /** Take back the key found last. */
  function undoLast() {
    for (let id = mine.history.pop(); id; id = mine.history.pop()) {
      const collector = setups.get(id)?.collector
      if (!collector?.keys.length) continue
      collector.remove(collector.keys.length - 1)
      break
    }
    if (keyTotal.value === 0) firstId.value = undefined
    bump.value++
  }

  const candidatesOf = (half: Session) => {
    const link = isSplit.value ? cableOf(half) : undefined
    // The light chain's pin is driven by the firmware and never part of the key wiring.
    return reachable(half).filter((pin) => !reserved.has(pin) && pin !== link?.tx && pin !== link?.rx && pin !== half.lighting.pin)
  }

  function onProbe(half: Session, contacts: Contact[]) {
    const setup = setupOf(half)
    if (setup.finder) {
      const pins = setup.finder.update(contacts)
      if (pins) {
        setup.encoders.push({ a: pins[0], b: pins[1], steps_per_detent: 4 })
        // Turning a knob can look like key presses on its pins; drop those.
        const keys = setup.collector.keys
        for (let i = keys.length - 1; i >= 0; i--) {
          const key = keys[i]
          if (key.kind !== 'link' && pins.includes(key.pin)) setup.collector.remove(i)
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
      shownId.value = half.id
    }
    if (setup.collector.keys.length > count) mine.history.push(half.id)
    bump.value++
  }

  // --- Rows ----------------------------------------------------------------------
  // The keys were pressed row by row. Pressing the last key of each row once
  // more tells where the rows end, and the picture can be drawn from that.
  /** Per half, the keys (by their place in press order) that end a row. */
  const rowEnds = ref<Record<string, number[]>>({})
  const endsOf = (half: Session) => rowEnds.value[half.id] ?? []
  const rowsOf = (half: Session) => splitRows(setupOf(half).collector.keys.length, endsOf(half))
  const rowsMarked = computed(() => halves.value.some((half) => endsOf(half).length > 0))
  /** A key pressed here that was not pressed before. */
  const strayKey = ref(false)
  function toggleRowEnd(half: Session, n: number) {
    const ends = endsOf(half)
    rowEnds.value = { ...rowEnds.value, [half.id]: ends.includes(n) ? ends.filter((end) => end !== n) : [...ends, n] }
    shownId.value = half.id
  }
  function onRowPress(half: Session, contacts: Contact[]) {
    const collector = setupOf(half).collector
    const encoderPins = new Set(setupOf(half).encoders.flatMap((e) => [e.a, e.b]))
    const [count, presses] = [collector.keys.length, collector.presses]
    collector.update(contacts.filter((c) => !('Ground' in c && encoderPins.has(c.Ground))))
    if (collector.keys.length > count) {
      // Not one of the keys found before: it has no place in the order yet.
      collector.remove(collector.keys.length - 1)
      strayKey.value = true
    } else if (collector.presses > presses && collector.last !== undefined) {
      strayKey.value = false
      toggleRowEnd(half, collector.last)
    }
    bump.value++
  }
  // Other keys, other rows.
  watch(keyTotal, () => {
    rowEnds.value = {}
    strayKey.value = false
  })

  let probing = false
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
          if (!used.every((pin) => looked.has(pin))) collector.remove(index)
        }
      }
      for (const id of [...setups.keys()]) if (id !== props.session.id && id !== secondId.value) setups.delete(id)
      if (keyTotal.value === 0) firstId.value = undefined
    }
    mine.probed = pins
    probing = true
    for (const half of halves.value) {
      ensure(half)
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
  watch(radioUnasked, (now) => now && linkByRadio())
  aboutToSearch.value = searchUnasked.value && !led.has(props.session.id)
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
    else if (radioUnasked.value) linkByRadio()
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
    const half = step.value === 'keys' ? shown.value : props.session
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
    for (const [index, plan] of all.entries()) {
      const { half, hardware, positions, offset } = plan!
      const shift = layout.length ? Math.round(bounds(layout.filter(hasKey)).w + 2 * UNIT) : 0
      let own: KeyGeometry[]
      if (endsOf(half).length) {
        // Rows as they were pressed. The left half of a split keeps its short rows at the inner edge.
        const rows = rowsOf(half).map((row) => row.map((n) => positions[n]))
        own = rowLayout(rows, localPositions(hardware) - 2 * hardware.encoders.length, isSplit.value && index === 0 ? 'right' : 'left')
        hardware.encoders.forEach(() => own.push(knobSpot(own), { ...NO_KEY }))
      } else {
        own = starterLayout(hardware, positions)
      }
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
      actions.push(...mine)
    }
    return { layout, actions, keys }
  })

  // --- Letters -------------------------------------------------------------------
  // The user shows where the three letter rows are; the letters of a known
  // arrangement go there, and the other keys stay empty for them to fill.
  const alphasId = ref(ALPHAS[0].id)
  const alphas = computed(() => ALPHAS.find((a) => a.id === alphasId.value) ?? ALPHAS[0])
  /** The key positions of the top, home and bottom letter row. */
  const letterRows = ref<number[][]>([[], [], []])
  const lettersPlaced = computed(() => letterRows.value.some((row) => row.length > 0))
  watch(rowEnds, () => (letterRows.value = [[], [], []]))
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
        // Kept on the keyboard, so another arrangement can be put on the same keys later.
        if (canKeepLetterRows(half)) await half.client.setLetterRows(letterRows.value)
        half.letterRows = letterRows.value
        half.layers[0].splice(0, actions.length, ...actions)
        await setMeta(half, { name: name.value.trim().slice(0, LIMITS.nameLength), controller: board.value.id })
      }
      return true
    })
    if (done && trackpads) toast(`Found ${trackpads === 1 ? 'a trackpad' : `${trackpads} trackpads`} and set ${trackpads === 1 ? 'it' : 'them'} up. See the Hardware tab.`)
    // Saved and restarted, the keyboard opens in the editor: that is where it is tried and named.
    if (done) await finish()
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
    await leaveSetup(all)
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
  // keymap back at once, for a board that was wiped or flashed anew.
  const backup = ref<Definition>()
  const backupInput = ref<HTMLInputElement>()
  async function pickBackup(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    try {
      const chosen = parseDefinition(await file.text())
      if (chosen.mcu !== info.mcu) throw new Error(`This file is for a ${chipLabel(chosen.mcu)} controller.`)
      if (chosen.halves.length < halves.value.length) throw new Error('This file is for a keyboard in one piece, but two halves are being set up.')
      backup.value = chosen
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
    toast(`Restored ${chosen.name}`)
    await leaveSetup(all)
  }

  // --- What is on the screen -----------------------------------------------------
  const view = computed(() => (step.value === 'keys' && (cable.state === 'searching' || found.value || aboutToSearch.value) ? 'cable' : step.value))
  /** Two boards are in play, so finding their cable is a step of its own. */
  const splitFlow = computed(
    () => intended.value || view.value === 'cable' || arrivals.value.length > 0 || (!alone.value && !!other.value && !other.value.closed && isFresh(other.value)),
  )
  const guideSteps = computed(() => [...(splitFlow.value ? ['Plug in', 'Firmware', 'Find the cable'] : ['Plug in', 'Firmware']), 'Find the keys', 'Rows', ...(fitsLetters.value ? ['Letters'] : [])])
  const guideAt = computed(() => {
    if (view.value === 'cable') return 2
    const keysAt = guideSteps.value.indexOf('Find the keys')
    return keysAt + (view.value === 'rows' ? 1 : view.value === 'letters' ? 2 : 0)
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
      return !lonelyHalf.value && !findingKnob.value && halves.value.every((half) => setupOf(half).collector.keys.length > 0)
    }
    return true
  })

  /** Whether the explanation of how keys are found is open. */
  const explaining = ref(false)

  function next() {
    if (step.value === 'keys') allPressed()
    else if (step.value === 'rows') {
      if (fitsLetters.value) go('letters')
      else apply()
    }
    else if (step.value === 'letters') apply()
    else go('keys')
  }
  const back = () => go(step.value === 'letters' ? 'rows' : 'keys')
  const nextLabel = computed(() => {
    if (applying.value) return 'Saving…'
    if (view.value === 'keys' || view.value === 'cable') return "That's all of them"
    if (view.value === 'rows') return rowsMarked.value ? (fitsLetters.value ? 'Continue' : 'Finish') : 'Skip'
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
    alphasId,
    letterRows,
    applying,
    backup,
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
