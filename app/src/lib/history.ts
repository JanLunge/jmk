// Undo and redo for one keyboard, for as long as the app stays open.
//
// Changes go to the keyboard and its flash by themselves, so there is no
// "revert". Instead the app remembers all settings as they were after each
// change, and can write those back. The list lives in the app only: another
// computer that edits the same keyboard has its own, and neither can undo the
// other's work.

import { reactive } from 'vue'
import type { Action, HoldTapProfile, MacroStep, TapDance } from './protocol'
import {
  onChange,
  setCombos,
  setDisplay,
  setDisplayLook,
  setDisplayPicture,
  setHardware,
  setIndicators,
  setLayerColor,
  setLayerWith,
  setLayerCount,
  setLayout,
  setLetterRows,
  setLighting,
  setLightPower,
  setMacro,
  setMacroName,
  setMeta,
  setPointers,
  setPower,
  setProfile,
  setTapDance,
  touch,
  type Session,
} from './session'

/** What a session holds besides the keyboard's settings. */
type NotASetting =
  | 'id'
  | 'client'
  | 'transport'
  | 'demo'
  | 'info'
  | 'split'
  | 'batteries'
  | 'bootLightPin'
  | 'lights'
  | 'pressed'
  | 'layerAware'
  | 'activeLayers'
  | 'usedLayer'
  | 'cable'
  | 'radio'
  | 'bootLink'
  | 'lastKeyAt'
  | 'stale'
  | 'unsaved'
  | 'edits'
  | 'typed'
  | 'closed'
  | 'setup'
  | 'restarting'

/** Something new in `Session` is a setting, unless it is listed above. */
export type SettingName = Exclude<keyof Session, NotASetting>

/** All settings as they were after a change, each as text: later changes in place cannot reach it. */
type Snapshot = Record<SettingName, string>

/** An object with its fields in the order of their names. */
const sorted = (value: object) => Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
/** The keyboard may answer with the same fields in another order than the app sent, so they are sorted. */
const text = (value: unknown) =>
  JSON.stringify(value, (_, part) => (part && typeof part === 'object' && !Array.isArray(part) ? sorted(part) : part))

function takeSnapshot(session: Session): Snapshot {
  return {
    hardware: text(session.hardware),
    meta: text(session.meta),
    layout: text(session.layout),
    layers: text(session.layers),
    layerColors: text(session.layerColors),
    layersWith: text(session.layersWith),
    profiles: text(session.profiles),
    combos: text(session.combos),
    macros: text(session.macros),
    macroNames: text(session.macroNames),
    tapDances: text(session.tapDances),
    letterRows: text(session.letterRows),
    lighting: text(session.lighting),
    indicators: text(session.indicators),
    lightPower: text(session.lightPower),
    power: text(session.power),
    // Whether each of them answers is not a setting.
    pointers: text(session.pointers.map((status) => status.pointer)),
    display: text(session.display.config),
    displayLook: text(session.displayLook),
    displayPicture: text(session.displayPicture),
  }
}

interface History {
  /** What the buttons show. */
  state: { undo: number; redo: number; busy: boolean }
  /** Oldest first; empty while the keyboard has to be read afresh. */
  snapshots: Snapshot[]
  /** The snapshot the keyboard is at. Undo goes to the one before, redo to the one after. */
  at: number
  /** How many steps back are kept. */
  maxSteps: number
  timer?: ReturnType<typeof setTimeout>
}

/** Changes closer together than this are one step: a slider being dragged, a row of keys assigned at once. */
const SETTLE_MS = 400
const MAX_STEPS = 100

const histories = new WeakMap<Session, History>()

function of(session: Session): History {
  let history = histories.get(session)
  if (!history) {
    history = { state: reactive({ undo: 0, redo: 0, busy: false }), snapshots: [], at: 0, maxSteps: MAX_STEPS }
    histories.set(session, history)
  }
  return history
}

function show(history: History) {
  history.state.undo = history.at
  history.state.redo = Math.max(0, history.snapshots.length - 1 - history.at)
}

/** Forget every step and start from what the keyboard holds now. */
function reset(session: Session) {
  const history = of(session)
  clearTimeout(history.timer)
  history.timer = undefined
  // During the setup the keyboard is still being put together; the editor starts the list.
  history.snapshots = session.setup ? [] : [takeSnapshot(session)]
  history.at = 0
  show(history)
}

/** A change has come to rest: it is a new snapshot, in place of those that were undone. */
function settle(session: Session) {
  const history = of(session)
  clearTimeout(history.timer)
  history.timer = undefined
  const now = takeSnapshot(session)
  const current = history.snapshots[history.at]
  if (current && text(now) === text(current)) return
  history.snapshots = [...history.snapshots.slice(0, history.at + 1), now].slice(-(history.maxSteps + 1))
  history.at = history.snapshots.length - 1
  show(history)
}

onChange((session, kind) => {
  const history = of(session)
  if (history.state.busy) return
  if (kind === 'reset' || session.setup) return reset(session)
  clearTimeout(history.timer)
  history.timer = setTimeout(() => settle(session), SETTLE_MS)
})

/** The numbers behind the undo and redo buttons. */
export const historyOf = (session: Session) => of(session).state

/** Call when the editor opens: steps count from what it shows first. */
export function startHistory(session: Session, maxSteps = MAX_STEPS) {
  const history = of(session)
  history.maxSteps = maxSteps
  if (!history.snapshots.length) reset(session)
}

/**
 * How each setting is written back, in this order. The wiring comes first,
 * as the keys are counted by it.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const setters: Record<SettingName, (session: Session, value: any) => Promise<void>> = {
  hardware: setHardware,
  meta: setMeta,
  layout: setLayout,
  layers: writeLayers,
  layerColors: writeLayerColors,
  layersWith: writeLayersWith,
  profiles: writeProfiles,
  combos: setCombos,
  macros: writeMacros,
  macroNames: writeMacroNames,
  tapDances: writeTapDances,
  letterRows: setLetterRows,
  lighting: setLighting,
  indicators: setIndicators,
  lightPower: setLightPower,
  power: setPower,
  pointers: setPointers,
  display: setDisplay,
  displayLook: setDisplayLook,
  displayPicture: setDisplayPicture,
}
const settingNames = Object.keys(setters) as SettingName[]

/** How each part gives up its pins. The keys keep theirs, as they are written back before everything else. */
const pinReleasers: Partial<Record<SettingName, (session: Session) => Promise<void>>> = {
  lighting: (session) => setLighting(session, { ...session.lighting, pin: null }),
  indicators: (session) => setIndicators(session, { ...session.indicators, pin: null }),
  lightPower: (session) => setLightPower(session, null),
  power: (session) => setPower(session, { ...session.power, battery: 'None' }),
  pointers: (session) => setPointers(session, []),
  display: (session) => setDisplay(session, null),
}

/** Write a snapshot back, touching only what differs. */
async function restore(session: Session, wanted: Snapshot): Promise<void> {
  await releasePins(session, wanted)
  for (const name of settingNames) {
    // Looked at again each time: new wiring can add keys to the layers.
    const now = takeSnapshot(session)
    if (now[name] !== wanted[name]) await setters[name](session, JSON.parse(wanted[name]))
  }
  touch(session)
}

/** When several parts change, one may be on a pin that another has to get back, so they give up their pins first. */
async function releasePins(session: Session, wanted: Snapshot): Promise<void> {
  const now = takeSnapshot(session)
  const changing = settingNames.filter((name) => now[name] !== wanted[name])
  const onPins = changing.filter((name) => name === 'hardware' || name in pinReleasers)
  if (onPins.length < 2) return
  for (const name of onPins) await pinReleasers[name]?.(session)
}

async function writeLayers(session: Session, layers: Action[][]): Promise<void> {
  if (session.layers.length !== layers.length) await setLayerCount(session, layers.length)
  for (const [index, wanted] of layers.entries()) {
    const have = session.layers[index]
    // Positions of keys that are gone again are left empty.
    const actions: Action[] = [...wanted, ...have.slice(wanted.length).map((): Action => 'Transparent')]
    // Runs of keys that differ, so one key taken back is one short message.
    for (let pos = 0; pos < actions.length; pos++) {
      if (text(have[pos]) === text(actions[pos])) continue
      let end = pos + 1
      while (end < actions.length && text(have[end]) !== text(actions[end])) end++
      const run = actions.slice(pos, end)
      await session.client.setActions(index, pos, run)
      have.splice(pos, run.length, ...run)
      pos = end
    }
    have.splice(wanted.length)
  }
}

async function writeLayerColors(session: Session, colors: number[]): Promise<void> {
  for (const layer of session.layers.keys()) {
    const color = colors[layer] ?? 0
    if ((session.layerColors[layer] ?? 0) !== color) await setLayerColor(session, layer, color)
  }
}

async function writeLayersWith(session: Session, masks: number[]): Promise<void> {
  for (const layer of session.layers.keys()) {
    const mask = masks[layer] ?? 0
    if ((session.layersWith[layer] ?? 0) !== mask) await setLayerWith(session, layer, mask)
  }
}

async function writeProfiles(session: Session, profiles: HoldTapProfile[]): Promise<void> {
  for (const [index, profile] of profiles.entries()) {
    if (text(session.profiles[index]) !== text(profile)) await setProfile(session, index, profile)
  }
}

async function writeMacros(session: Session, macros: MacroStep[][]): Promise<void> {
  for (const [index, steps] of macros.entries()) {
    if (text(session.macros[index]) !== text(steps)) await setMacro(session, index, steps)
  }
}

async function writeMacroNames(session: Session, names: string[]): Promise<void> {
  for (const [index, name] of names.entries()) {
    if (session.macroNames[index] !== name) await setMacroName(session, index, name)
  }
}

async function writeTapDances(session: Session, dances: TapDance[]): Promise<void> {
  for (const [index, dance] of dances.entries()) {
    if (text(session.tapDances[index]) !== text(dance)) await setTapDance(session, index, dance)
  }
}

async function step(session: Session, by: -1 | 1): Promise<boolean> {
  const history = of(session)
  if (history.state.busy) return false
  // A change made a moment ago is a step of its own.
  if (history.timer) settle(session)
  const target = history.snapshots[history.at + by]
  if (!target) return false
  history.state.busy = true
  try {
    await restore(session, target)
    history.at += by
    history.snapshots[history.at] = takeSnapshot(session)
  } catch (error) {
    // Half written; what the keyboard holds now is the new start.
    history.state.busy = false
    reset(session)
    throw error
  } finally {
    history.state.busy = false
    show(history)
  }
  return true
}

/** Take the last change back. Resolves to false when there was none. */
export const undo = (session: Session) => step(session, -1)
/** Make the change that was taken back again. */
export const redo = (session: Session) => step(session, 1)
