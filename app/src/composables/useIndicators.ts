// Lights that show a state: which light shows which states, in which colour.
// The list is edited grouped by light; see `LightGroup`.
import { computed, type Ref } from 'vue'
import { attempt, toast } from '../lib/app'
import { INDICATOR_LEVELS_PROTOCOL, indicatorLimit, RADIO_LIGHTS_PROTOCOL } from '../lib/client'
import { changedGroup, firstLight, groupsOf, indicatorStates, layerSwatch as swatchOf, lightAdded, lightMoved, listOf, ruleAdded, ruleMoved, ruleRemoved, ruleSet, type LightGroup } from '../lib/indicators'
import { legend } from '../lib/keycodes'
import { layerColor } from '../lib/layers'
import { lightNames, lightUnder } from '../lib/lighting'
import type { Indicator, Indicators, LightingConfig } from '../lib/protocol'
import { PLAIN_LIGHT } from '../lib/protocol'
import { hasRadio, setIndicators, type Session } from '../lib/session'

export function useIndicators(options: {
  session: () => Session
  lighting: Ref<LightingConfig>
  /** The light whose indicators are being given a new place by clicking its key in the picture, by its place in `groups`. */
  picking: Ref<number | undefined>
}) {
  const { session, lighting, picking } = options

  const indicators = computed(() => session().settings.indicators)
  const indicate = (patch: Partial<Indicators>) => attempt(() => setIndicators(session(), { ...indicators.value, ...patch }))

  /** A key's label on the first layer, to name the light under it. */
  function keyName(pos: number): string | undefined {
    const action = session().settings.layers[0]?.[pos]
    if (action === undefined) return undefined
    const shown = legend(action)
    return shown.kind === 'empty' ? undefined : (shown.word ?? shown.main)
  }
  const lightName = computed(() => lightNames(lighting.value.leds, keyName))
  const indicatorLights = computed(() => [
    ...lighting.value.leds.map((_, index) => ({ led: index, name: lightName.value[index] })),
    ...(indicators.value.pin === null ? [] : [{ led: PLAIN_LIGHT, name: 'The single-colour LED' }]),
  ])

  function pickAt(pos: number) {
    const index = picking.value
    if (index === undefined) return
    const led = lightUnder(lighting.value.leds, pos)
    if (led === undefined) return toast('No light sits under that key. Click a key with a light under it.')
    picking.value = undefined
    return setLight(index, led)
  }

  /** Firmware with a brightness per indicator and the top layer's colour. */
  const levels = computed(() => session().info.protocol >= INDICATOR_LEVELS_PROTOCOL)
  const STATES = computed(() => indicatorStates(levels.value, session().settings.layers.length, hasRadio(session()) && session().info.protocol >= RADIO_LIGHTS_PROTOCOL))

  const groups = computed<LightGroup[]>(() => groupsOf(indicators.value.list))
  const setGroups = (to: LightGroup[]) => indicate({ list: listOf(to) })
  const changeGroup = (index: number, change: (group: LightGroup) => LightGroup | undefined) => setGroups(changedGroup(groups.value, index, change))
  const full = computed(() => indicators.value.list.length >= indicatorLimit(session().info.protocol))
  /** Move a light's indicators to another light; onto one that has its own they go first. */
  const setLight = (index: number, led: number) => setGroups(lightMoved(groups.value, index, led))
  /** A new light, under the Caps Lock key if it has none yet, showing Caps Lock in white. */
  const addLight = () =>
    setGroups(
      lightAdded(
        groups.value,
        firstLight(session().settings.layers[0] ?? [], lighting.value.leds, indicators.value.pin !== null),
        indicatorLights.value.map((light) => light.led),
      ),
    )
  /** Another state for a light, after the ones it has: one it does not show yet. */
  const addRule = (index: number) => changeGroup(index, (group) => ruleAdded(group, STATES.value))
  const setRule = (index: number, at: number, patch: Partial<Indicator>) => changeGroup(index, (group) => ruleSet(group, at, patch))
  const moveRule = (index: number, at: number, by: -1 | 1) => changeGroup(index, (group) => ruleMoved(group, at, by))
  function removeRule(index: number, at: number) {
    if (groups.value[index]?.rules.length === 1) picking.value = undefined
    return changeGroup(index, (group) => ruleRemoved(group, at))
  }
  function removeLight(index: number) {
    picking.value = undefined
    return changeGroup(index, () => undefined)
  }
  /** The colours of the layers above the base, for a light that shows them. */
  const layerSwatch = computed(() => swatchOf(session().settings.layers.slice(1).map((_, index) => layerColor(session(), index + 1) ?? '#888')))

  return { indicators, indicate, indicatorLights, pickAt, levels, STATES, groups, full, setLight, addLight, addRule, setRule, moveRule, removeRule, removeLight, layerSwatch }
}
