// The Lighting tab's indicators, grouped by light: the keyboard lets the last
// rule of a light win, the page shows the winner first.
import { describe, expect, it } from 'vitest'
import { changedGroup, firstLight, groupsOf, indicatorStates, layerSwatch, lightAdded, lightMoved, listOf, percent, ruleAdded, ruleMoved, ruleRemoved, ruleSet } from '../../src/lib/indicators'
import type { Indicator, Shows } from '../../src/lib/protocol'
import { PLAIN_LIGHT, UNDERGLOW } from '../../src/lib/protocol'

const rule = (led: number, shows: Shows, hue = 0): Indicator => ({ led, shows, hue, sat: 255 })

describe('indicators by light', () => {
  it('groups the list by light, each light’s winner first, and writes it back the keyboard’s way', () => {
    const list = [rule(3, 'CapsLock'), rule(5, 'NumLock'), rule(3, { Layer: 1 })]
    const groups = groupsOf(list)
    expect(groups).toEqual([
      { led: 3, rules: [rule(3, { Layer: 1 }), rule(3, 'CapsLock')] },
      { led: 5, rules: [rule(5, 'NumLock')] },
    ])
    // Written back light by light, each light's winner last.
    expect(listOf(groups)).toEqual([rule(3, 'CapsLock'), rule(3, { Layer: 1 }), rule(5, 'NumLock')])
  })

  it('reorders a light’s states: moving one up makes it win', () => {
    const [group] = groupsOf([rule(0, 'CapsLock'), rule(0, 'NumLock'), rule(0, 'ScrollLock')])
    expect(group.rules.map((each) => each.shows)).toEqual(['ScrollLock', 'NumLock', 'CapsLock'])
    const up = ruleMoved(group, 2, -1)
    expect(up.rules.map((each) => each.shows)).toEqual(['ScrollLock', 'CapsLock', 'NumLock'])
    expect(ruleMoved(up, 0, 1).rules.map((each) => each.shows)).toEqual(['CapsLock', 'ScrollLock', 'NumLock'])
    // The keyboard gets the winner last.
    expect(listOf([up]).map((each) => each.shows)).toEqual(['NumLock', 'CapsLock', 'ScrollLock'])
  })

  it('adds a state the light does not show yet, and removes one', () => {
    const states = indicatorStates(true, 3)
    const group = { led: 2, rules: [rule(2, 'CapsLock')] }
    const added = ruleAdded(group, states)
    expect(added.rules[1]).toEqual({ led: 2, shows: 'NumLock', hue: 170, sat: 255, level: 255 })
    expect(ruleAdded(added, states).rules[2].shows).toBe('ScrollLock')
    expect(ruleRemoved(added, 0)?.rules).toEqual([added.rules[1]])
    // The last state taken away takes the light with it.
    expect(ruleRemoved(group, 0)).toBeUndefined()
    expect(changedGroup([group, added], 0, (each) => ruleRemoved(each, 0))).toEqual([added])
    expect(ruleSet(group, 0, { hue: 85 }).rules[0]).toEqual({ ...rule(2, 'CapsLock'), hue: 85 })
  })

  it('lists the states: the current layer only with firmware that has it, and every layer but the base', () => {
    expect(indicatorStates(false, 3).map((state) => state.name)).toEqual(['Caps Lock', 'Num Lock', 'Scroll Lock', 'Layer 1', 'Layer 2'])
    expect(indicatorStates(true, 3).map((state) => state.name)).toEqual(['Caps Lock', 'Num Lock', 'Scroll Lock', 'Current layer', 'Layer 1', 'Layer 2'])
    expect(indicatorStates(true, 1).map((state) => state.name)).toEqual(['Caps Lock', 'Num Lock', 'Scroll Lock'])
    expect(indicatorStates(true, 2)[4].shows).toEqual({ Layer: 1 })
  })

  it('moves a light’s states to another light, first onto one that has its own', () => {
    const groups = groupsOf([rule(1, 'CapsLock'), rule(4, 'NumLock')])
    expect(lightMoved(groups, 0, 7)).toEqual([{ led: 7, rules: [rule(1, 'CapsLock')] }, groups[1]])
    expect(lightMoved(groups, 0, 4)).toEqual([{ led: 4, rules: [rule(1, 'CapsLock'), rule(4, 'NumLock')] }])
  })

  it('adds a light on the Caps Lock key’s light, or the next free one', () => {
    expect(lightAdded([], 3, [0, 1, 2, 3])).toEqual([{ led: 3, rules: [{ led: 3, shows: 'CapsLock', hue: 0, sat: 0, level: 255 }] }])
    const taken = [{ led: 3, rules: [rule(3, 'CapsLock')] }]
    expect(lightAdded(taken, 3, [3, 0, 1])[1].led).toBe(0)
    expect(lightAdded(taken, 3, [3])[1].led).toBe(3)
  })

  it('starts a light under Caps Lock, else on the single-colour LED, else the first light', () => {
    const caps = { Basic: { Key: 0x39 } } as const
    const leds = [{ key: 0, x: 0, y: 0 }, { key: 2, x: 0, y: 0 }, { key: UNDERGLOW, x: 0, y: 0 }]
    expect(firstLight([{ Basic: { Key: 4 } }, undefined, caps], leds, true)).toBe(1)
    expect(firstLight([caps], leds.slice(1), true)).toBe(PLAIN_LIGHT)
    expect(firstLight([], leds, false)).toBe(0)
  })

  it('says a brightness in percent, and mixes the layers’ colours', () => {
    expect(percent(undefined)).toBe('100 %')
    expect(percent(128)).toBe('50 %')
    expect(layerSwatch([])).toBe('#888')
    expect(layerSwatch(['#f00'])).toBe('#f00')
    expect(layerSwatch(['#f00', '#00f'])).toBe('linear-gradient(135deg, #f00, #00f)')
  })
})

it('a keyboard with Bluetooth can show its profile and whether its device is there', () => {
  const plain = indicatorStates(true, 2).map((state) => state.name)
  expect(plain.some((name) => name.includes('Bluetooth'))).toBe(false)
  const radio = indicatorStates(true, 2, true)
  expect(radio.filter((state) => typeof state.shows === 'object' && 'Profile' in state.shows)).toHaveLength(4)
  expect(radio.map((state) => state.shows)).toEqual(expect.arrayContaining(['Connected', 'Unpaired', 'Reaching']))
})
