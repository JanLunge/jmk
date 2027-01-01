// The one way to change a keyboard's settings.
//
// A change shows in the app at once and then goes to the keyboard. Changes
// are sent one after the other, in the order they were made; of several to
// the same setting that are still waiting, only the newest is sent.
//
// Changes are saved by themselves, so there is no "revert". Instead the
// manager remembers all settings as they were after each change, and can go
// back to those, for as long as the app stays open. Another computer that
// edits the same keyboard has its own list.

import { reactive } from 'vue'
import { localPositions } from './definition'
import type { Action, HardwareConfig } from './protocol'
import {
  canColorLayers,
  canLightKeys,
  canLightLayers,
  canKeepLetterRows,
  canNameMacros,
  guessFound,
  positionCount,
  readFound,
  readLights,
  readSettings,
  touch,
  type Session,
  type Settings,
} from './session'

/** All settings as they were after a change, each as text: later changes in place cannot reach it. */
type Snapshot = Record<SettingName, string>

export type SettingName = keyof Settings

/** An object with its fields in the order of their names. */
const sorted = (value: object) => Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
/** To compare by. The keyboard may answer with the same fields in another order than the app sent, so they are sorted. */
const text = (value: unknown) =>
  JSON.stringify(value, (_, part) => (part && typeof part === 'object' && !Array.isArray(part) ? sorted(part) : part))

const copyOf = <Value>(value: Value): Value => JSON.parse(JSON.stringify(value))

/** Sends one setting; `before` is what the keyboard has now. */
type Setter<Name extends SettingName> = (session: Session, wanted: Settings[Name], before: Settings[Name]) => Promise<void>

/**
 * How each setting is sent, in this order. The wiring comes first, as the
 * keys are counted by it.
 */
const setters: { [Name in SettingName]: Setter<Name> } = {
  hardware: (session, hardware) => session.client.setHardware(hardware),
  meta: (session, meta) => session.client.setMeta(meta),
  layout: (session, layout) => session.client.setLayout(layout),
  layers: sendLayers,
  layerColors: async (session, colors) => {
    if (canColorLayers(session)) await session.client.setLayerColors(colors)
  },
  layersWith: (session, masks) => session.client.setLayersWith(masks),
  layerLights: async (session, lights) => {
    if (canLightLayers(session)) await session.client.setLayerLights(lights)
  },
  lightsOff: async (session, off) => {
    if (canLightKeys(session)) await session.client.setLightsOff(off)
  },
  profiles: (session, profiles, before) => sendEach(profiles, before, session.client.setProfile),
  combos: (session, combos) => session.client.setCombos(combos),
  macros: (session, macros, before) => sendEach(macros, before, (index, steps) => session.client.setMacro(index, steps)),
  macroNames: async (session, names, before) => {
    if (canNameMacros(session)) await sendEach(names, before, session.client.setMacroName)
  },
  tapDances: (session, dances, before) => sendEach(dances, before, session.client.setTapDance),
  letterRows: async (session, rows) => {
    if (canKeepLetterRows(session)) await session.client.setLetterRows(rows)
  },
  lighting: (session, lighting) => session.client.setLighting(lighting),
  indicators: (session, indicators) => session.client.setIndicators(indicators),
  lightPower: (session, pin) => session.client.setLightPower(pin),
  power: (session, power) => session.client.setPower(power),
  pointers: (session, pointers) => session.client.setPointers(pointers),
  display: (session, display) => session.client.setDisplay(display),
  displayLook: (session, look) => session.client.setDisplayLook(look),
  displayPicture: (session, picture) => session.client.setDisplayPicture(picture),
}
const settingNames = Object.keys(setters) as SettingName[]

/** What each part is without its pins. The keys keep theirs, as they are sent before everything else. */
const withoutPins: { [Name in SettingName]?: (before: Settings[Name]) => Settings[Name] } = {
  lighting: (lighting) => ({ ...lighting, pin: null }),
  indicators: (indicators) => ({ ...indicators, pin: null }),
  lightPower: () => null,
  power: (power) => ({ ...power, battery: 'None' }),
  pointers: () => [],
  display: () => null,
}

/** For a list whose entries are sent one by one: send those that differ. */
async function sendEach<Entry>(wanted: Entry[], before: Entry[], send: (index: number, entry: Entry) => Promise<void>): Promise<void> {
  for (const [index, entry] of wanted.entries()) {
    if (text(before[index]) !== text(entry)) await send(index, entry)
  }
}

async function sendLayers(session: Session, layers: Action[][], before: Action[][]): Promise<void> {
  if (before.length !== layers.length) await session.client.setLayerCount(layers.length)
  for (const [index, wanted] of layers.entries()) {
    const have = before[index] ?? []
    // Positions of keys that are gone are left empty.
    const actions: Action[] = [...wanted, ...have.slice(wanted.length).map((): Action => 'Transparent')]
    // Runs of keys that differ, so one changed key is one short message.
    for (let pos = 0; pos < actions.length; pos++) {
      if (text(have[pos]) === text(actions[pos])) continue
      let end = pos + 1
      while (end < actions.length && text(have[end]) !== text(actions[end])) end++
      await session.client.setActions(index, pos, actions.slice(pos, end))
      pos = end
    }
  }
}

/**
 * The halves of a split count their keys one after the other and may only be
 * reached through their link, so a change to either cannot be taken back on
 * one half alone.
 */
function affectsOtherHalf(before: HardwareConfig, after: HardwareConfig): boolean {
  if (text(before.split) !== text(after.split)) return true
  return after.split !== 'None' && localPositions(before) !== localPositions(after)
}

/** A trackpad or display takes a moment to be set up; only then can it be asked for. */
const SET_UP_MS = 400
/** Changes closer together than this are one step to undo: a slider being dragged, a row of keys assigned at once. */
const SETTLE_MS = 400
/** A light key on a knob changes the lights many times in a row; they are read once it rests this long. */
const LIGHTS_REST_MS = 100
const MAX_STEPS = 100

export class SettingsManager {
  /** What the undo and redo buttons show. */
  readonly steps = reactive({ undo: 0, redo: 0, busy: false })

  private queue: Promise<unknown> = Promise.resolve()
  /** Changes that show in the app and wait to be sent. */
  private waiting: Partial<Settings> = {}
  /** The settings as the keyboard has them. */
  private onKeyboard: Settings

  /** Oldest first; empty during the setup, while the keyboard is still being put together. */
  private snapshots: Snapshot[] = []
  /** The snapshot the settings are at. Undo goes to the one before, redo to the one after. */
  private at = 0
  private maxSteps = MAX_STEPS
  private settling?: ReturnType<typeof setTimeout>
  private readingLights?: ReturnType<typeof setTimeout>

  constructor(private readonly session: Session) {
    this.onKeyboard = copyOf(session.settings)
  }

  // --- Changing settings --------------------------------------------------------

  /**
   * Change one setting. Resolves when the keyboard has it, and fails when it
   * refuses: then the app shows what the keyboard really has.
   */
  async set<Name extends SettingName>(name: Name, value: Settings[Name]): Promise<void> {
    await this.changeTogether({ [name]: value } as unknown as Partial<Settings>)
  }

  /** Change what counts the keys by the same numbers: their wiring, their places, what they do, and what names them. */
  async setKeys(keys: Pick<Settings, 'hardware'> & Partial<Pick<Settings, 'layout' | 'layers' | 'combos' | 'letterRows' | 'lighting'>>): Promise<void> {
    await this.changeTogether(keys)
  }

  // --- Undo and redo ------------------------------------------------------------

  /** Call when the editor opens: steps count from what it shows first. */
  startHistory(maxSteps = MAX_STEPS): void {
    this.maxSteps = maxSteps
    if (!this.snapshots.length) this.forgetSteps()
  }

  /** Forget every step and start from the settings as they are now. */
  forgetSteps(): void {
    clearTimeout(this.settling)
    this.settling = undefined
    this.snapshots = this.session.setup ? [] : [this.takeSnapshot()]
    this.at = 0
    this.showSteps()
  }

  /** Take the last change back. Resolves to false when there was none. */
  undo(): Promise<boolean> {
    return this.step(-1)
  }

  /** Make the change that was taken back again. */
  redo(): Promise<boolean> {
    return this.step(1)
  }

  private async step(by: -1 | 1): Promise<boolean> {
    if (this.steps.busy || !this.snapshots.length) return false
    this.steps.busy = true
    try {
      // Changes still on their way are steps of their own.
      await this.inTurn(async () => {})
      this.settle()
      const target = this.snapshots[this.at + by]
      if (!target) return false
      this.at += by
      this.showSteps()
      await this.changeTogether(Object.fromEntries(settingNames.map((name) => [name, JSON.parse(target[name])])))
      return true
    } catch (error) {
      // Half written; what the keyboard holds now is the new start.
      this.forgetSteps()
      throw error
    } finally {
      this.steps.busy = false
    }
  }

  private takeSnapshot(): Snapshot {
    return Object.fromEntries(settingNames.map((name) => [name, text(this.session.settings[name])])) as Snapshot
  }

  private settleSoon(): void {
    clearTimeout(this.settling)
    this.settling = setTimeout(() => this.settle(), SETTLE_MS)
  }

  /** Changes have come to rest: they are a new snapshot, in place of those that were undone. */
  private settle(): void {
    clearTimeout(this.settling)
    this.settling = undefined
    const now = this.takeSnapshot()
    if (text(now) === text(this.snapshots[this.at])) return
    this.snapshots = [...this.snapshots.slice(0, this.at + 1), now].slice(-(this.maxSteps + 1))
    this.at = this.snapshots.length - 1
    this.showSteps()
  }

  private showSteps(): void {
    this.steps.undo = this.at
    this.steps.redo = Math.max(0, this.snapshots.length - 1 - this.at)
  }

  // --- Sending them to the keyboard ---------------------------------------------

  /** Do something with the keyboard when all changes made so far are sent. */
  inTurn<Result>(work: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(work)
    this.queue = result.catch(() => {})
    return result
  }

  /** All settings were just read from the keyboard. */
  wereRead(settings: Settings): void {
    this.onKeyboard = copyOf(settings)
  }

  /** A light key changed the lights on the keyboard: show that here, as a step like one made in the app. */
  lightsChanged(): void {
    const { session } = this
    const read = async () => {
      if (session.closed) return
      const lights = await readLights(session)
      Object.assign(this.onKeyboard, copyOf(lights))
      Object.assign(session.settings, lights, this.waiting)
      touch(session)
      if (!session.setup) this.settleSoon()
    }
    clearTimeout(this.readingLights)
    // One that fails is made up for by the next key, or when the keyboard is opened again.
    this.readingLights = setTimeout(() => void this.inTurn(read).catch(() => {}), LIGHTS_REST_MS)
  }

  /** Change these settings; the others stay as they are. */
  private async changeTogether(wanted: Partial<Settings>): Promise<void> {
    const { session } = this
    guessFound(session, wanted)
    Object.assign(session.settings, wanted)
    Object.assign(this.waiting, wanted)
    session.unsaved = true
    const sent = await this.inTurn(() => this.send(Object.keys(wanted) as SettingName[]))
    if (sent.includes('pointers') || sent.includes('display')) {
      // Outside the queue, so that other changes need not wait for it.
      await new Promise((resolve) => setTimeout(resolve, SET_UP_MS))
      await this.inTurn(() => readFound(session))
    }
  }

  /** Send what is waiting for these settings. Returns those that differed. */
  private async send(names: SettingName[]): Promise<SettingName[]> {
    const { session, waiting } = this
    // One that is missing here went along with an earlier change.
    const newest = Object.fromEntries(names.filter((name) => name in waiting).map((name) => [name, waiting[name]])) as Partial<Settings>
    for (const name of names) delete waiting[name]
    // Something else may have read the keyboard since.
    Object.assign(session.settings, newest)

    const differing = settingNames.filter((name) => name in newest && text(newest[name]) !== text(this.onKeyboard[name]))
    let startOver = !!newest.hardware && affectsOtherHalf(this.onKeyboard.hardware, newest.hardware)
    try {
      await this.releasePins(differing)
      for (const name of differing) {
        await this.sendOne(name, newest[name]!)
        if (name === 'hardware' || name === 'layout') await this.fillLayers()
      }
    } catch (error) {
      startOver = false
      await readSettings(session).catch(() => {})
      Object.assign(session.settings, waiting)
      throw error
    } finally {
      touch(session)
      if (session.setup || startOver) this.forgetSteps()
      else this.settleSoon()
    }
    return differing
  }

  private async sendOne<Name extends SettingName>(name: Name, value: Settings[Name]): Promise<void> {
    const wanted = copyOf(value)
    await setters[name](this.session, wanted, this.onKeyboard[name])
    this.onKeyboard[name] = wanted
  }

  /** When several parts change, one may be on a pin that another gets, so they give up their pins first. */
  private async releasePins(differing: SettingName[]): Promise<void> {
    const onPins = differing.filter((name) => name === 'hardware' || name in withoutPins)
    if (onPins.length < 2) return
    for (const name of onPins) await this.releaseOne(name)
  }

  private async releaseOne<Name extends SettingName>(name: Name): Promise<void> {
    const without = withoutPins[name]
    if (without) await this.sendOne(name, without(this.onKeyboard[name]))
  }

  /** New wiring or a new layout can add keys: every layer gets an entry for each. */
  private async fillLayers(): Promise<void> {
    const { session } = this
    const positions = Math.max(positionCount(session), session.settings.layout.length)
    for (const [index, layer] of this.onKeyboard.layers.entries()) {
      if (layer.length >= positions) continue
      const actions = await session.client.actions(index, positions)
      this.onKeyboard.layers[index] = actions
      const shown = session.settings.layers[index]
      if (shown) shown.push(...copyOf(actions).slice(shown.length))
    }
  }
}
