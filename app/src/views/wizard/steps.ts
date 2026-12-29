// The steps of the wizard: the page each one shows, and the dot it belongs to
// in the line of dots at the top (SetupGuide.vue).
import type { Component } from 'vue'
import BoardStep from './BoardStep.vue'
import BuildStep from './BuildStep.vue'
import CableStep from './CableStep.vue'
import ResultStep from './ResultStep.vue'
import ShapeStep from './ShapeStep.vue'
import TrackpadStep from './TrackpadStep.vue'

/** What can be on the screen. */
export type View = 'cable' | 'keys' | 'rows' | 'suggest' | 'letters' | 'trackpad' | 'board' | 'shape' | 'result'
/** What the wizard can go to. The cable is searched for by itself, before the keys. */
export type Step = Exclude<View, 'cable'>
/** The dots. The first two are done before the wizard opens. */
export type Dot = 'plug' | 'firmware' | 'cable' | 'keys' | 'rows' | 'keyboard' | 'trackpad'

/**
 * Steps ordered chronologically. The order matters: it decides which way the
 * pages slide. Steps with the same page keep it on the screen between them.
 */
export const STEPS: Record<View, { page: Component; dot: Dot }> = {
  cable: { page: CableStep, dot: 'cable' },
  keys: { page: BuildStep, dot: 'keys' },
  rows: { page: BuildStep, dot: 'rows' },
  suggest: { page: BuildStep, dot: 'keyboard' },
  letters: { page: BuildStep, dot: 'keyboard' },
  trackpad: { page: TrackpadStep, dot: 'trackpad' },
  // Side pages, last: they open from the keys, and lead back there.
  board: { page: BoardStep, dot: 'keys' },
  shape: { page: ShapeStep, dot: 'keys' },
  // Only when the wiring could not be read.
  result: { page: ResultStep, dot: 'keys' },
}

/** Whether a step comes after another one. */
export function isAfter(step: Step, other: Step): boolean {
  const order = Object.keys(STEPS)
  return order.indexOf(step) > order.indexOf(other)
}
