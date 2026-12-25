// A pointer's settings beyond its fields (jmk-proto `PointerSetting`): glide and
// taps, for trackpads. A pointer lists only the settings it changes from their
// defaults, so reading one falls back to its default, and setting one back to
// its default takes it out of the list. The firmware has no on/off switches:
// glide is off with a speed threshold no finger reaches, taps with a tap time
// of 0, drags with a drag time of 0. The cards show those as checkboxes.

import type { Pointer, PointerSetting } from './protocol'

/** The settings the app sets: all but Rotation, which the firmware does not use yet. */
export type SettingName = 'GlideFriction' | 'GlideSpeedThreshold' | 'TapMs' | 'TapTravel' | 'TapDragMs'

/** The firmware's defaults (jmk-device `GlideConfig::DEFAULT`, `TapConfig::DEFAULT`). */
export const SETTING_DEFAULTS: Record<SettingName, number> = {
  GlideFriction: 102,
  GlideSpeedThreshold: 10,
  TapMs: 200,
  TapTravel: 10,
  TapDragMs: 200,
}

/** The largest value a setting takes (a u16): as a glide speed threshold, no finger reaches it. */
export const NEVER = 65535

/** The value of a setting: from the pointer's list, or its default. */
export function settingOf(pointer: Pointer, name: SettingName): number {
  for (const setting of pointer.settings) {
    if (name in setting) return (setting as Record<string, number>)[name]
  }
  return SETTING_DEFAULTS[name]
}

/** The pointer's list with `name` set to `value`: in its old place, at the end, or left out at its default. */
export function withSetting(pointer: Pointer, name: SettingName, value: number): PointerSetting[] {
  const others = pointer.settings.filter((setting) => !(name in setting))
  if (value === SETTING_DEFAULTS[name]) return others
  const at = pointer.settings.findIndex((setting) => name in setting)
  const setting = { [name]: value } as PointerSetting
  return at < 0 ? [...others, setting] : [...others.slice(0, at), setting, ...others.slice(at)]
}

/** Notches of the glide slider. */
const STOPS = 64
/**
 * Friction for each notch of the glide slider: 0, which cruises until a touch,
 * then 0.5% to 100%. How far a flick glides goes as 1 ÷ friction, so each notch
 * has the same share more than the one before, and every notch feels the same
 * size. The notch nearest the firmware's default is the default exactly, so
 * going back to it takes the setting out of the list.
 */
export const FRICTIONS = [0, ...Array.from({ length: STOPS - 1 }, (_, notch) => Math.round(16 * 200 ** (notch / (STOPS - 2))))]
FRICTIONS[frictionNotch(SETTING_DEFAULTS.GlideFriction)] = SETTING_DEFAULTS.GlideFriction

/** The notch of the glide slider nearest to a friction. */
export function frictionNotch(friction: number): number {
  let best = 0
  for (const [notch, value] of FRICTIONS.entries()) {
    if (Math.abs(value - friction) < Math.abs(FRICTIONS[best] - friction)) best = notch
  }
  return best
}

/** The share of its speed a glide loses every 10 ms at this friction, in percent. */
export const frictionPercent = (friction: number) => friction / 32

/**
 * How long a typical flick (20 counts every 10 ms) glides at this friction,
 * in words: until it moves only a tenth of a count every 10 ms.
 */
export function glideLength(friction: number): string {
  if (friction === 0) return 'glides on until you touch the trackpad'
  const seconds = Math.log(20 / 0.1) / frictionPercent(friction)
  if (seconds >= 10) return `glides about ${Math.round(seconds)} s`
  if (seconds >= 1) return `glides about ${seconds.toFixed(1)} s`
  return `glides about ${Math.round(seconds * 1000)} ms`
}
