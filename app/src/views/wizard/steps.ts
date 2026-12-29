// The steps of the wizard: the page each one shows, and the dot it belongs to
// in the line of dots at the top (SetupGuide.vue).
import type { Component } from 'vue'
import BoardStep from './BoardStep.vue'
import BuildStep from './BuildStep.vue'
import CableStep from './CableStep.vue'
import ConnectOtherHalfStep from './ConnectOtherHalfStep.vue'
import ResultStep from './ResultStep.vue'
import TrackpadStep from './TrackpadStep.vue'

/** The steps on the way through the setup. */
export type MainStep = 'findKeys' | 'arrangeRows' | 'suggestKeyboard' | 'placeLetters' | 'setUpTrackpad'
/** The pages that open from the step that finds the keys. */
export type PageBesideFindKeys = 'findCable' | 'chooseBoard' | 'connectOtherHalf' | 'explainProblem'
/** What can be on the screen. */
export type View = MainStep | PageBesideFindKeys
/** What the wizard can go to: all but the cable's page, which shows up by itself. */
export type Step = Exclude<View, 'findCable'>
/** The dots. The first two are done before the wizard opens. */
export type Dot = 'plug' | 'firmware' | 'cable' | 'keys' | 'rows' | 'keyboard' | 'trackpad'

/** What the steps need to know about the keyboard that is set up. */
export interface KeyboardNeeds {
  /** Its rows are not known from its wiring. */
  needsRows: boolean
  /** What its keys are filled from: a suggested keyboard, or letters placed by hand. */
  keymapFrom: 'suggestion' | 'letters' | undefined
  hasTrackpad: boolean
}

/**
 * Steps ordered chronologically. The order matters: Next and Back follow it,
 * and it decides which way the pages slide. Steps with the same page keep it
 * on the screen between them.
 */
export const MAIN_STEPS: Record<MainStep, { page: Component; dot: Dot; neededFor: (keyboard: KeyboardNeeds) => boolean }> = {
  findKeys: { page: BuildStep, dot: 'keys', neededFor: () => true },
  arrangeRows: { page: BuildStep, dot: 'rows', neededFor: (keyboard) => keyboard.needsRows },
  suggestKeyboard: { page: BuildStep, dot: 'keyboard', neededFor: (keyboard) => keyboard.keymapFrom === 'suggestion' },
  placeLetters: { page: BuildStep, dot: 'keyboard', neededFor: (keyboard) => keyboard.keymapFrom === 'letters' },
  setUpTrackpad: { page: TrackpadStep, dot: 'trackpad', neededFor: (keyboard) => keyboard.hasTrackpad },
}

/** Pages that open from the step that finds the keys, and lead back there. */
export const PAGES_BESIDE_FIND_KEYS: Record<PageBesideFindKeys, { page: Component; dot: Dot }> = {
  // Takes the place of the keys while the app searches for the cable, and goes
  // away by itself. The wizard is on `findKeys` all the while.
  findCable: { page: CableStep, dot: 'cable' },
  // Which controller it is, and pins to protect.
  chooseBoard: { page: BoardStep, dot: 'keys' },
  // The other half of a split keyboard, and how the halves are linked.
  connectOtherHalf: { page: ConnectOtherHalfStep, dot: 'keys' },
  // Only when the wiring could not be read.
  explainProblem: { page: ResultStep, dot: 'keys' },
}

/**
 * Everything that can be on the screen, to look up its page and its dot. The
 * pages beside `findKeys` come last, so that they slide in forwards and out
 * backwards.
 */
export const VIEWS: Record<View, { page: Component; dot: Dot }> = { ...MAIN_STEPS, ...PAGES_BESIDE_FIND_KEYS }

/** Whether a step comes after another one. */
export function isAfter(step: Step, other: Step): boolean {
  const order = Object.keys(VIEWS)
  return order.indexOf(step) > order.indexOf(other)
}
