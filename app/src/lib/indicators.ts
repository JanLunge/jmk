// Lights that show a state, as the Lighting tab edits them: grouped by light,
// each light's states in the order they win. Pure, so it can be tested.

import { lightUnder } from './lighting'
import type { Action, Indicator, Led, Shows } from './protocol'
import { PLAIN_LIGHT } from './protocol'

/**
 * The indicators by light, in the order the lights first come, each light's
 * first: the one that wins when several are on. The keyboard lets the last one
 * of a light win, so each light's list is kept the other way round.
 */
export interface LightGroup {
  led: number
  rules: Indicator[]
}

export interface IndicatorState {
  shows: Shows
  name: string
}

export function groupsOf(list: Indicator[]): LightGroup[] {
  const found: LightGroup[] = []
  for (const rule of list) {
    const group = found.find((each) => each.led === rule.led)
    if (group) group.rules.unshift(rule)
    else found.push({ led: rule.led, rules: [rule] })
  }
  return found
}

/** The keyboard's list for `groups`: each light's rules the other way round, so its first wins. */
export const listOf = (groups: LightGroup[]): Indicator[] => groups.flatMap((group) => [...group.rules].reverse().map((rule) => ({ ...rule, led: group.led })))

/** `groups` with the one at `index` changed; undefined from `change` drops it. */
export const changedGroup = (groups: LightGroup[], index: number, change: (group: LightGroup) => LightGroup | undefined): LightGroup[] =>
  groups.flatMap((group, at) => (at === index ? (change(group) ?? []) : [group]))

/** Move a light's indicators to another light; onto one that has its own they go first. */
export function lightMoved(groups: LightGroup[], index: number, led: number): LightGroup[] {
  const moved = groups[index]
  const rest = groups.filter((_, at) => at !== index)
  if (!rest.some((group) => group.led === led)) rest.splice(index, 0, { led, rules: [] })
  return rest.map((group) => (group.led === led ? { led, rules: [...moved.rules, ...group.rules] } : group))
}

/** A new light, on `first` if it has none yet, else the first of `lights` without any, showing Caps Lock in white. */
export function lightAdded(groups: LightGroup[], first: number, lights: number[]): LightGroup[] {
  const used = new Set(groups.map((group) => group.led))
  const led = used.has(first) ? (lights.find((light) => !used.has(light)) ?? first) : first
  return [...groups, { led, rules: [{ led, shows: 'CapsLock', hue: 0, sat: 0, level: 255 }] }]
}

export const sameShows = (a: Shows, b: Shows) => JSON.stringify(a) === JSON.stringify(b)

/** Another state for a light, after the ones it has: one it does not show yet. */
export function ruleAdded(group: LightGroup, states: IndicatorState[]): LightGroup {
  const shows = states.find((state) => !group.rules.some((rule) => sameShows(rule.shows, state.shows)))?.shows ?? 'CapsLock'
  return { ...group, rules: [...group.rules, { led: group.led, shows, hue: 170, sat: 255, level: 255 }] }
}

export const ruleSet = (group: LightGroup, at: number, patch: Partial<Indicator>): LightGroup => ({
  ...group,
  rules: group.rules.map((rule, each) => (each === at ? { ...rule, ...patch } : rule)),
})

/** Rule `at` swapped with the one above (-1) or below (1). */
export function ruleMoved(group: LightGroup, at: number, by: -1 | 1): LightGroup {
  const rules = [...group.rules]
  ;[rules[at], rules[at + by]] = [rules[at + by], rules[at]]
  return { ...group, rules }
}

/** Rule `at` taken away; the light goes too if it was its last. */
export const ruleRemoved = (group: LightGroup, at: number): LightGroup | undefined =>
  group.rules.length > 1 ? { ...group, rules: group.rules.filter((_, each) => each !== at) } : undefined

/** The states a light can show. `levels`: firmware with a brightness per indicator and the top layer's colour. */
export const indicatorStates = (levels: boolean, layerCount: number, radio = false): IndicatorState[] => [
  { shows: 'CapsLock', name: 'Caps Lock' },
  { shows: 'NumLock', name: 'Num Lock' },
  { shows: 'ScrollLock', name: 'Scroll Lock' },
  ...(levels && layerCount > 1 ? [{ shows: 'TopLayer' as const, name: 'Current layer' }] : []),
  // Layer 0 is always on.
  ...[...Array(Math.max(0, layerCount - 1)).keys()].map((index) => ({ shows: { Layer: index + 1 }, name: `Layer ${index + 1}` })),
  // `radio`: a keyboard with Bluetooth whose firmware has lights for it.
  ...(radio
    ? [
        ...[0, 1, 2, 3].map((profile) => ({ shows: { Profile: profile }, name: `Bluetooth profile ${profile + 1} in use` })),
        { shows: 'Connected' as const, name: 'Bluetooth connected' },
        { shows: 'Unpaired' as const, name: 'Bluetooth ready to pair' },
        { shows: 'Reaching' as const, name: 'Bluetooth device not in reach' },
      ]
    : []),
]

/** The colours of the layers above the base, for a light that shows them. */
export const layerSwatch = (colors: string[]) => (colors.length > 1 ? `linear-gradient(135deg, ${colors.join(', ')})` : (colors[0] ?? '#888'))

/** A brightness as people say it. */
export const percent = (level: number | undefined) => `${Math.round(((level ?? 255) * 100) / 255)} %`

export const isCapsLock = (action: Action) => action !== 'Transparent' && 'Basic' in action && typeof action.Basic === 'object' && 'Key' in action.Basic && action.Basic.Key === 0x39

/** The light a new indicator starts on: under the Caps Lock key if there is one, else the single-colour LED, else the first light. */
export function firstLight(base: (Action | undefined)[], leds: Led[], plainLight: boolean): number {
  const caps = base.findIndex((action) => action !== undefined && isCapsLock(action))
  const under = caps < 0 ? undefined : lightUnder(leds, caps)
  return under ?? (plainLight ? PLAIN_LIGHT : 0)
}
