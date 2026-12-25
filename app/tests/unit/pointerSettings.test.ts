import { describe, expect, it } from 'vitest'
import { FRICTIONS, frictionNotch, frictionPercent, glideLength, NEVER, SETTING_DEFAULTS, settingOf, withSetting } from '../../src/lib/pointerSettings'
import { i2cTrackpadWiring, newPointer } from '../../src/lib/pointers'
import type { Pointer } from '../../src/lib/protocol'

const pad = (settings: Pointer['settings'] = []): Pointer => ({ ...newPointer(i2cTrackpadWiring(14, 15)), settings })

describe('a pointer setting', () => {
  it('is its default until it is set', () => {
    expect(settingOf(pad(), 'GlideFriction')).toBe(SETTING_DEFAULTS.GlideFriction)
    expect(settingOf(pad([{ TapMs: 150 }, { GlideFriction: 0 }]), 'GlideFriction')).toBe(0)
  })

  it('is set in its place, or added at the end', () => {
    const tuned = pad([{ TapMs: 150 }, { GlideFriction: 0 }, { TapTravel: 4 }])
    expect(withSetting(tuned, 'GlideFriction', 51)).toEqual([{ TapMs: 150 }, { GlideFriction: 51 }, { TapTravel: 4 }])
    expect(withSetting(tuned, 'TapDragMs', 0)).toEqual([{ TapMs: 150 }, { GlideFriction: 0 }, { TapTravel: 4 }, { TapDragMs: 0 }])
  })

  it('leaves the list when set back to its default, so only changes go to the keyboard', () => {
    const tuned = pad([{ TapMs: 150 }, { GlideFriction: 0 }])
    expect(withSetting(tuned, 'GlideFriction', SETTING_DEFAULTS.GlideFriction)).toEqual([{ TapMs: 150 }])
    expect(withSetting(pad(), 'TapMs', SETTING_DEFAULTS.TapMs)).toEqual([])
  })

  it('turns glide off with a speed no finger reaches', () => {
    expect(withSetting(pad(), 'GlideSpeedThreshold', NEVER)).toEqual([{ GlideSpeedThreshold: 65535 }])
  })
})

describe('the glide slider', () => {
  it('goes from cruising to no glide, each notch a little more friction', () => {
    expect(FRICTIONS.slice(0, 2).map(frictionPercent)).toEqual([0, 0.5])
    expect(frictionPercent(FRICTIONS.at(-1)!)).toBe(100)
    for (let notch = 2; notch < FRICTIONS.length; notch++) {
      const ratio = FRICTIONS[notch] / FRICTIONS[notch - 1]
      expect(ratio).toBeGreaterThan(1)
      expect(ratio).toBeLessThan(1.25)
    }
  })

  it('finds the nearest notch for any friction', () => {
    expect(frictionNotch(0)).toBe(0)
    expect(frictionNotch(FRICTIONS[20] + 1)).toBe(20)
    expect(frictionNotch(NEVER)).toBe(FRICTIONS.length - 1)
  })

  it('has a notch at the default', () => {
    expect(FRICTIONS[frictionNotch(SETTING_DEFAULTS.GlideFriction)]).toBe(SETTING_DEFAULTS.GlideFriction)
  })

  it('says how long a flick glides', () => {
    expect(glideLength(0)).toBe('glides on until you touch the trackpad')
    expect(glideLength(102)).toBe('glides about 1.7 s')
    expect(glideLength(51)).toBe('glides about 3.3 s')
    expect(glideLength(408)).toBe('glides about 416 ms')
    expect(glideLength(1)).toBe('glides about 170 s')
  })
})
