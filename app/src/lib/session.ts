// A connected keyboard and everything the app knows about it. Edits go to
// the keyboard at once (so they can be tried immediately) and are written
// to its flash when the user saves.

import { markRaw, reactive, type Raw } from 'vue'
import type { AddPlan, KnobPlan, withoutKnob } from './addkey'
import { BOARDS, findBoard, type Board } from './boards'
import { encoderPins } from './collector'
import { pointerPins, POINTERS_PROTOCOL, withFoundTrackpads } from './pointers'
import { DEFAULT_LOOK, DISPLAY_LOOK_PROTOCOL, NO_PICTURE, displayPins, drivesDisplay, foundDisplay, newDisplay } from './display'
import { COMBO_OPTIONS_PROTOCOL, KeyboardClient, LIGHT_POWER_PROTOCOL, POINTING_PROTOCOL, RADIO_PROTOCOL, TAP_DANCE_PROTOCOL, WIRELESS_PROTOCOL } from './client'
import type { DemoHalf } from './demos'
import { localPositions, partPins, pointersOf, wiringParts } from './definition'
import type { Definition, Keymap } from './definition'
import { DEFINITION_SCHEMA } from './definition'
import type {
  LinkConfig,
  Action,
  Combo,
  HardwareConfig,
  HoldTapProfile,
  HostEvent,
  Info,
  Pin,
  KeyGeometry,
  Indicators,
  LayerLight,
  LightingConfig,
  MacroStep,
  Meta,
  DisplayConfig,
  DisplayLook,
  DisplayPicture,
  Pointer,
  PowerConfig,
  Batteries,
  SplitStatus,
  TapDance,
} from './protocol'
import { DEFAULT_POWER, isNoDance, LIMITS, NO_DANCE, UNDERGLOW } from './protocol'
import { bounds, gridLayout, hasKey, NO_KEY, UNIT } from './layout'
import { SettingsManager } from './settingsManager'
import type { Transport } from './transport'
import { VirtualTransport } from './transport'

/** Everything the keyboard is set up to do; undo covers all of it. */
export interface Settings {
  hardware: HardwareConfig
  meta: Meta
  layout: KeyGeometry[]
  layers: Action[][]
  /** A colour number per layer; 0 where none was chosen. */
  layerColors: number[]
  /** Per layer: the layers, one bit each, that turn it on while all of them are on; 0 for none. */
  layersWith: number[]
  /** What the lights show on each layer; empty on firmware from before that. */
  layerLights: LayerLight[]
  /** The lights were switched off with a key; never on firmware from before light keys. */
  lightsOff: boolean
  profiles: HoldTapProfile[]
  combos: Combo[]
  macros: MacroStep[][]
  /** What the user calls each macro; empty for one without a name. */
  macroNames: string[]
  /** What keys with a tap dance do, by its number; empty on firmware from before them. */
  tapDances: TapDance[]
  /** The key positions of the top, home and bottom row of letters; empty rows when never told. */
  letterRows: number[][]
  lighting: LightingConfig
  /** Lights that show caps lock or a layer. */
  indicators: Indicators
  /** This board's trackballs and trackpads; empty on firmware from before trackballs. */
  pointers: Pointer[]
  /** This board's display; none on firmware or chips that cannot drive one. */
  display: DisplayConfig | null
  /** How the display looks and when it rests; the usual look on firmware from before protocol 33. */
  displayLook: DisplayLook
  /** The display's picture; none on firmware from before protocol 33. */
  displayPicture: DisplayPicture
  /** How the battery is measured and when the board sleeps; on boards with a radio. */
  power: PowerConfig
  /** The pin that switches the light chain's power; null for none, or on firmware from before it. */
  lightPower: Pin | null
}

export interface Session {
  id: string
  client: Raw<KeyboardClient>
  transport: Raw<Transport>
  /** The clickable picture of a virtual keyboard. */
  demo?: DemoHalf
  info: Info
  settings: Settings
  /** Every change to `settings` goes through it. */
  settingsManager: Raw<SettingsManager>
  /** Whether each of `settings.pointers` answers, in the same order. */
  pointersFound: boolean[]
  /** Whether the display answers. */
  displayFound: boolean
  split: SplitStatus
  /** The batteries as last asked for; on boards with a radio. */
  batteries?: Batteries
  /** The light pin the firmware started with; before protocol 9 a change needs a restart. */
  bootLightPin: Pin | null
  /** A virtual keyboard's lights as they shine right now, in chain order. */
  lights: number[][]
  /** Positions currently held down, as reported by the keyboard. */
  pressed: Set<number>
  /**
   * The firmware reports which layers are active and which layer each press
   * used. False on firmware from before it did; then only `pressed` is known.
   */
  layerAware: boolean
  /** Bitmask of the layers active on the keyboard right now. */
  activeLayers: number
  /** For held keys the keyboard has acted on: the layer the action came from. */
  usedLayer: Map<number, number>
  /** The cable pins found for this half by looking for the wires (see cable.ts). */
  cable?: { tx: Pin; rx: Pin }
  /** The halves are to talk by Bluetooth, as chosen in this setup; and whether this one is the main half. */
  radio?: { main: boolean }
  /** The cable setting the firmware started with; before protocol 9 a change needs a restart. */
  bootLink: string
  /** When the keyboard last reported a key going down or up (performance.now()). */
  lastKeyAt: number
  /** The other half changed this half's keymap; read it again before showing it. */
  stale?: boolean
  /** Changes not yet written to the keyboard's flash. */
  unsaved: boolean
  /** Counts the changes made from this app, so a save can tell whether more came in while it ran. */
  edits: number
  /** What a virtual keyboard typed, newest last. */
  typed: HostEvent[]
  closed: boolean
  /** The setup wizard is showing for this keyboard. */
  setup: boolean
  /** It was told to restart or update; it will drop off and come back. */
  restarting?: boolean
}

let counter = 0

const hostListeners = new Set<(session: Session, event: HostEvent, at: number) => void>()
/**
 * Hear what the virtual keyboards type the moment it arrives (`at`, on the
 * clock of performance.now()), which `typed` alone does not keep. Returns how to stop hearing.
 */
export function onHostEvent(listener: (session: Session, event: HostEvent, at: number) => void): () => void {
  hostListeners.add(listener)
  return () => void hostListeners.delete(listener)
}

/** Note that the keyboard now holds something its flash does not. */
export function touch(session: Session): void {
  session.unsaved = true
  session.edits++
}

/** Protocol version from which the firmware runs RGB lights. */
export const LIGHTING_PROTOCOL = 3
export const canLight = (session: Session) => session.info.protocol >= LIGHTING_PROTOCOL

export function noLighting(): LightingConfig {
  const off = { effect: 'Off' as const, hue: 0, sat: 0, val: 0, speed: 0 }
  return { pin: null, order: 'Grb', limit: 80, leds: [], keys: { ...off }, underglow: { ...off } }
}

/** Protocol version from which the firmware remembers a colour per layer. */
export const LAYER_COLOR_PROTOCOL = 4
export const canColorLayers = (session: Session) => session.info.protocol >= LAYER_COLOR_PROTOCOL

/** A copy of `list` with another entry at `index`. */
function replaced<Entry>(list: Entry[], index: number, entry: Entry): Entry[] {
  const copy = [...list]
  copy[index] = entry
  return copy
}

/** Change the lights. Shows at once, a changed data pin too (see `followsPins`). */
export function setLighting(session: Session, lighting: LightingConfig): Promise<void> {
  return session.settingsManager.set('lighting', lighting)
}

/** Protocol version from which a layer can be on while others are. */
export const LAYERS_WITH_PROTOCOL = 14
export const canJoinLayers = (session: Session) => session.info.protocol >= LAYERS_WITH_PROTOCOL

/** Say which layers, one bit each, turn `layer` on while all of them are on; 0 for none. */
export function setLayerWith(session: Session, layer: number, mask: number): Promise<void> {
  const layersWith = session.settings.layers.map((_, index) => (index === layer ? mask : (session.settings.layersWith[index] ?? 0)))
  return session.settingsManager.set('layersWith', layersWith)
}

/** Protocol version from which the lights can show something else on each layer. */
export const LAYER_LIGHTS_PROTOCOL = 37
export const canLightLayers = (session: Session) => session.info.protocol >= LAYER_LIGHTS_PROTOCOL

/** Say what the lights show while `layer` is the highest one on. */
export function setLayerLight(session: Session, layer: number, light: LayerLight): Promise<void> {
  const layerLights = session.settings.layers.map((_, index) => (index === layer ? light : (session.settings.layerLights[index] ?? 'Base')))
  return session.settingsManager.set('layerLights', layerLights)
}

/** Protocol version from which keys can change the lights, and a layer can light only the keys it changes. */
export const LIGHT_KEYS_PROTOCOL = 38
export const canLightKeys = (session: Session) => session.info.protocol >= LIGHT_KEYS_PROTOCOL

/** Switch the lights off or on, as the light key does. */
export function setLightsOff(session: Session, off: boolean): Promise<void> {
  return session.settingsManager.set('lightsOff', off)
}

/** What light keys can change, as the keyboard has it now. */
export const readLights = async ({ client }: Session): Promise<Pick<Settings, 'lighting' | 'layerLights' | 'lightsOff'>> => ({
  lighting: await client.lighting(),
  layerLights: await client.layerLights(),
  lightsOff: await client.lightsOff(),
})

/** Protocol version from which a light can show caps lock or a layer. */
export const INDICATOR_PROTOCOL = 13
export const canIndicate = (session: Session) => session.info.protocol >= INDICATOR_PROTOCOL

export function setIndicators(session: Session, indicators: Indicators): Promise<void> {
  return session.settingsManager.set('indicators', indicators)
}

/** How the battery is measured and when the board sleeps. Takes effect at once; saved with the rest. */
export function setLightPower(session: Session, pin: Pin | null): Promise<void> {
  return session.settingsManager.set('lightPower', pin)
}

/** Firmware with the ripple effect and a pin that switches the lights' power. */
export const canPowerLights = (session: Session) => session.info.protocol >= LIGHT_POWER_PROTOCOL

export function setPower(session: Session, power: PowerConfig): Promise<void> {
  return session.settingsManager.set('power', power)
}

/** Give a layer a colour number (see layers.ts). Firmware from before layer colours keeps it only until the app closes. */
export function setLayerColor(session: Session, layer: number, color: number): Promise<void> {
  const layerColors = session.settings.layers.map((_, index) => (index === layer ? color : (session.settings.layerColors[index] ?? 0)))
  return session.settingsManager.set('layerColors', layerColors)
}

/** Protocol version from which the halves of a split keep their keymaps the same over their cable. */
export const SPLIT_PROTOCOL = 6
/** Macros have had names since this protocol version. */
export const MACRO_NAME_PROTOCOL = 7
export const canNameMacros = (session: Session) => session.info.protocol >= MACRO_NAME_PROTOCOL
/** The keyboard has remembered where the letters are since this protocol version. */
export const LETTER_ROWS_PROTOCOL = 8
export const canKeepLetterRows = (session: Session) => session.info.protocol >= LETTER_ROWS_PROTOCOL
/** Three rows of at most ten positions each, as the keyboard stores them. */
const fitRows = (rows: number[][] | undefined): number[][] => [0, 1, 2].map((row) => (rows?.[row] ?? []).filter((pos) => pos >= 0 && pos < 255).slice(0, 10))
/** Remember where the letters are. Older firmware forgets it when the app closes. */
export function setLetterRows(session: Session, rows: number[][]): Promise<void> {
  return session.settingsManager.set('letterRows', fitRows(rows))
}
/** Bytes, not letters: the keyboard stores UTF-8. */
function fitName(name: string): string {
  let fitted = name.trim()
  while (new TextEncoder().encode(fitted).length > LIMITS.macroNameLength) fitted = fitted.slice(0, -1)
  return fitted
}
/** What to call a macro: its name, or its number while it has none. */
export const macroLabel = (session: Session, index: number) => session.settings.macroNames[index] || `Macro ${index + 1}`

const NO_SPLIT: SplitStatus = { connected: false, remote_positions: 0, leading: true,
  sync: 'Unknown',
  peer_uid: [0, 0, 0, 0, 0, 0, 0, 0],
  revision: 0,
  peer_revision: 0,
  digest: 0,
  base: null,
}

/**
 * The cable pins a half is set up with. A cable with a single data wire
 * sends and receives on the same pin.
 */
export function linkPins(hardware: HardwareConfig): { tx: Pin; rx: Pin } | undefined {
  const split = hardware.split
  if (split === 'None' || 'Ble' in split.Half.link) return undefined
  if ('Wire' in split.Half.link) return { tx: split.Half.link.Wire.pin, rx: split.Half.link.Wire.pin }
  return split.Half.link.Uart
}

/**
 * Pins this board already uses, as the keyboard checks them: reserved pins,
 * keys, knobs, the cable, the lights and their power switch, the plain light, the battery and the
 * trackballs and trackpads. A new part goes on a pin outside this set.
 * `except` are the pins of the part being chosen for, which it may keep.
 */
export function pinsInUse(
  session: Pick<Session, 'settings'>,
  except: (Pin | null)[] = [],
): Set<Pin> {
  const { hardware, lighting, indicators, power, pointers, lightPower, display } = session.settings
  const used = new Set<Pin>(hardware.reserved_pins)
  wiringParts(hardware).flatMap(partPins).forEach((pin) => used.add(pin))
  hardware.encoders.flatMap(encoderPins).forEach((pin) => used.add(pin))
  const link = linkPins(hardware)
  if (link) [link.tx, link.rx].forEach((pin) => used.add(pin))
  if (lighting.pin !== null) used.add(lighting.pin)
  if (indicators.pin !== null) used.add(indicators.pin)
  if (lightPower !== null) used.add(lightPower)
  if (typeof power.battery === 'object') {
    const { pin, enable_low } = power.battery.Divider
    used.add(pin)
    if (enable_low !== null) used.add(enable_low)
  }
  pointers.flatMap(pointerPins).forEach((pin) => used.add(pin))
  if (display) displayPins(display).forEach((pin) => used.add(pin))
  except.forEach((pin) => pin !== null && used.delete(pin))
  return used
}

/**
 * `reserved` with the pins of the board's own parts added (its LED, power
 * switches), so the firmware never touches them, for example when it looks
 * for touchpads. Pins in `inUse` are left out: the keyboard refuses a
 * reserved pin that is in use.
 */
export function reserveBoardPins(reserved: Pin[], board: Board, inUse: Set<Pin>): Pin[] {
  const own = board.internal.map((part) => part.pin).filter((pin) => !inUse.has(pin) && !reserved.includes(pin))
  return [...reserved, ...own]
}

/**
 * A keyboard set up before the app reserved the board's own pins gets them
 * now. Not counted as a change to save: it only adds what the setup would
 * have, and is written with the next save, or done again the next time.
 */
async function reserveOwnPins(session: Session): Promise<void> {
  const board = BOARDS.find((each) => each.id === session.settings.meta.controller)
  if (!board) return
  const reserved_pins = reserveBoardPins(session.settings.hardware.reserved_pins, board, pinsInUse(session))
  if (reserved_pins.length === session.settings.hardware.reserved_pins.length) return
  const hardware = { ...session.settings.hardware, reserved_pins }
  try {
    await session.client.setHardware(hardware)
    session.settings.hardware = hardware
    session.settingsManager.wereRead(session.settings)
  } catch {
    // Refused: the keyboard stays as it was, and so does the search.
  }
}

/** A half set up to talk to the other one by Bluetooth: whether it is the main half. */
export function radioLink(hardware: HardwareConfig): { main: boolean } | undefined {
  const split = hardware.split
  return split !== 'None' && 'Ble' in split.Half.link ? split.Half.link.Ble : undefined
}

/** The board can talk to another half by Bluetooth: an nRF52840, or a virtual board with a radio. */
export const hasRadio = (session: Session) =>
  session.info.protocol >= RADIO_PROTOCOL && (session.info.mcu === 'Nrf52840' || !!session.demo?.radio)

/** The board has a radio and firmware with keys for Bluetooth profiles. */
export const hasWirelessKeys = (session: Session) => hasRadio(session) && session.info.protocol >= WIRELESS_PROTOCOL

/**
 * Make the other half of a Bluetooth split the main one, the half computers
 * connect to, and save both. `near` is the half on USB; `far` may be
 * reached through it. The far half goes first: changing which half is main
 * ends the link, and the firmware waits a moment before it does, so that
 * the far half can still be saved over it.
 */
export async function swapMainHalf(near: Session, far: Session): Promise<void> {
  const nearRole = radioLink(near.settings.hardware)
  const farRole = radioLink(far.settings.hardware)
  if (!nearRole || !farRole || nearRole.main === farRole.main) throw new Error('These are not the two halves of a Bluetooth split.')
  for (const half of [far, near]) {
    const split = half.settings.hardware.split as { Half: { link: LinkConfig; offset: number } }
    await setHardware(half, { ...half.settings.hardware, split: { Half: { ...split.Half, link: { Ble: { main: !radioLink(half.settings.hardware)!.main } } } } })
    await save(half)
  }
}

/** The link setting for cable pins, as [`linkPins`] gives them. */
export const linkFor = (pins: { tx: Pin; rx: Pin }): LinkConfig => (pins.tx === pins.rx ? { Wire: { pin: pins.tx } } : { Uart: pins })

/** From this protocol on a combo can be a sequence, be limited to layers and have up to eight keys. */
export const canTuneCombos = (session: Session) => session.info.protocol >= COMBO_OPTIONS_PROTOCOL
/** From this protocol on a cable with a single data wire works (RP2040 and RP2350 only). */
export const ONE_WIRE_PROTOCOL = 10
/** Protocol version from which an RP2040 or RP2350 runs a cable of two wires on any pins. */
export const ANY_PINS_PROTOCOL = 18
export const canLinkAnyPins = (session: Session) =>
  session.info.protocol >= ANY_PINS_PROTOCOL && (session.info.mcu === 'Rp2040' || session.info.mcu === 'Rp2350')
export const canShareWire = (session: Session) => session.info.protocol >= ONE_WIRE_PROTOCOL && (session.info.mcu === 'Rp2040' || session.info.mcu === 'Rp2350')
/** From this protocol on, keys can be mouse buttons, move the cursor and scroll. */
export const MOUSE_PROTOCOL = 17
export const canMouse = (session: Session) => session.info.protocol >= MOUSE_PROTOCOL
/** From this protocol on, any key and any layer can be one-shot: for the next key only. */
export const ONE_SHOT_PROTOCOL = 32
export const canOneShot = (session: Session) => session.info.protocol >= ONE_SHOT_PROTOCOL
/** From this protocol on, a key or a knob's turn can go one layer up or down. */
export const STEP_LAYER_PROTOCOL = 36
export const canStepLayers = (session: Session) => session.info.protocol >= STEP_LAYER_PROTOCOL
/** From this protocol on, a key can do different things when tapped once, twice or more, and held. */
export const canTapDance = (session: Session) => session.info.protocol >= TAP_DANCE_PROTOCOL
/** Firmware that drives trackballs and has keys for them. */
export const canTrackball = (session: Session) => session.info.protocol >= POINTING_PROTOCOL
/** Firmware that keeps a list of trackballs and trackpads, set up from the Hardware tab. */
export const canSetPointers = (session: Session) => session.info.protocol >= POINTERS_PROTOCOL

/** Where this board's positions start in the keymap. */
export const splitOffset = (hardware: HardwareConfig) => (hardware.split === 'None' ? 0 : hardware.split.Half.offset)

/** Positions in the keymap: this half's own plus the other half's. */
export function positionCount(session: Session): number {
  const own = localPositions(session.settings.hardware)
  if (session.settings.hardware.split === 'None') return own
  const offset = splitOffset(session.settings.hardware)
  return offset > 0 ? offset + own : own + session.split.remote_positions
}

export function isConfigured(session: Session): boolean {
  return session.settings.hardware.matrix !== 'None'
}

/** One piece, or which half of a split: the first half's keys come first in the keymap. */
export function role(session: Session): 'single' | 'first' | 'second' {
  if (session.settings.hardware.split === 'None') return 'single'
  return splitOffset(session.settings.hardware) === 0 ? 'first' : 'second'
}

export async function openSession(transport: Transport, demo?: DemoHalf): Promise<Session> {
  const client = new KeyboardClient(transport)
  const info = await client.info()
  // The client and transport are plain machinery; Vue must not wrap them.
  const session = reactive<Omit<Session, 'settingsManager'>>({
    id: `kb${++counter}`,
    client: markRaw(client),
    transport: markRaw(transport),
    demo,
    info,
    settings: {
      hardware: await client.hardware(),
      meta: { name: '', controller: '' },
      layout: [],
      layers: [],
      layerColors: [],
      layersWith: [],
      layerLights: [],
      lightsOff: false,
      profiles: [],
      combos: [],
      macros: [],
      macroNames: [],
      tapDances: [],
      letterRows: [[], [], []],
      lighting: noLighting(),
      indicators: { pin: null, active_low: false, list: [] },
      pointers: [],
      display: null,
      displayLook: { ...DEFAULT_LOOK },
      displayPicture: { ...NO_PICTURE },
      power: { ...DEFAULT_POWER },
      lightPower: null,
    },
    pointersFound: [],
    displayFound: false,
    split: { ...NO_SPLIT },
    bootLightPin: null,
    lights: [],
    pressed: new Set<number>(),
    layerAware: false,
    activeLayers: 1,
    usedLayer: new Map<number, number>(),
    bootLink: '',
    lastKeyAt: -Infinity,
    unsaved: false,
    edits: 0,
    typed: [],
    closed: false,
    setup: false,
  }) as Session
  session.settingsManager = markRaw(new SettingsManager(session))
  client.onKey = (pos, pressed) => {
    session.lastKeyAt = performance.now()
    if (pressed) session.pressed.add(pos)
    else {
      session.pressed.delete(pos)
      session.usedLayer.delete(pos)
    }
  }
  client.onResolved = (pos, layer) => {
    // A tap can be decided only after its release; that is no longer held.
    if (session.pressed.has(pos)) session.usedLayer.set(pos, layer)
  }
  client.onLayers = (layers) => {
    session.layerAware = true
    session.activeLayers = layers
  }
  client.onLights = () => session.settingsManager.lightsChanged()
  transport.onClose = () => (session.closed = true)
  if (transport instanceof VirtualTransport) {
    transport.onLights = (colors) => (session.lights = colors)
    transport.onHost = (event) => {
      const at = performance.now()
      session.typed.push(event)
      for (const listener of hostListeners) listener(session, event, at)
      if (session.typed.length > 200) session.typed.splice(0, session.typed.length - 200)
    }
  }
  await refresh(session)
  await reserveOwnPins(session)
  session.bootLink = linkOf(session.settings.hardware)
  session.bootLightPin = session.settings.lighting.pin
  await client.watchKeys(true)
  session.setup = !isConfigured(session)
  if (isConfigured(session) && session.settings.layout.length === 0) {
    // Set up by other means (command line, older app): draw a grid so the
    // keys can be seen and arranged.
    await setLayout(session, starterLayout(session.settings.hardware))
  }
  return session
}

/** Read the whole configuration back from the keyboard. Undo starts afresh from it. */
export async function refresh(session: Session): Promise<void> {
  await session.settingsManager.inTurn(() => readSettings(session))
  session.stale = false
  session.settingsManager.forgetSteps()
}

/** Read every setting from the keyboard. For the settings manager; everything else uses `refresh`. */
export async function readSettings(session: Session): Promise<void> {
  const { client } = session
  session.settings.hardware = await client.hardware()
  session.split = session.info.protocol >= SPLIT_PROTOCOL ? await client.splitStatus() : { ...NO_SPLIT }
  session.settings.meta = await client.meta()
  session.settings.layout = await client.layout()
  session.settings.profiles = await client.profiles()
  session.settings.combos = await client.combos()
  const layerCount = await client.layerCount()
  // Read as many positions as could be in use, so nothing is lost when the
  // other half is not attached right now.
  const positions = Math.max(positionCount(session), session.settings.layout.length)
  const layers: Action[][] = []
  for (let layer = 0; layer < layerCount; layer++) layers.push(await client.actions(layer, positions))
  session.settings.layers = layers
  const macros: MacroStep[][] = []
  for (let index = 0; index < LIMITS.macros; index++) macros.push(await client.macro(index))
  session.settings.macros = macros
  const names: string[] = []
  if (canNameMacros(session)) for (let index = 0; index < LIMITS.macros; index++) names.push(await client.macroName(index))
  session.settings.macroNames = names
  session.settings.tapDances = await client.tapDances()
  session.settings.letterRows = canKeepLetterRows(session) ? await client.letterRows() : [[], [], []]
  session.settings.lighting = canLight(session) ? await client.lighting() : noLighting()
  if (canIndicate(session)) session.settings.indicators = await client.indicators()
  if (hasWirelessKeys(session)) session.settings.power = await client.power()
  if (canPowerLights(session)) session.settings.lightPower = await client.lightPower()
  if (canColorLayers(session)) session.settings.layerColors = await client.layerColors()
  if (canJoinLayers(session)) session.settings.layersWith = await client.layersWith()
  if (canLightLayers(session)) session.settings.layerLights = await client.layerLights()
  if (canLightKeys(session)) session.settings.lightsOff = await client.lightsOff()
  if (canSetPointers(session)) await readPointers(session)
  if (canDisplay(session)) await readDisplay(session)
  if (canStyleDisplay(session)) {
    session.settings.displayLook = await client.displayLook()
    session.settings.displayPicture = await client.displayPicture()
  }
  session.pressed.clear()
  session.usedLayer.clear()
  session.settingsManager.wereRead(session.settings)
}

export async function setHardware(session: Session, hardware: HardwareConfig): Promise<void> {
  await session.settingsManager.set('hardware', hardware)
  session.pressed.clear()
  session.usedLayer.clear()
}

/**
 * Set up this board's trackballs and trackpads. It takes effect at once;
 * whether each answers is asked again shortly after, as setting them up
 * takes a moment. One that keeps its wiring keeps what was known about it.
 */
export function setPointers(session: Session, pointers: Pointer[]): Promise<void> {
  return session.settingsManager.set('pointers', pointers)
}

/** Whether each trackpad and the display answers is only known a moment after a change. Until then, one that keeps its wiring keeps what was known about it. */
export function guessFound(session: Session, wanted: Partial<Settings>): void {
  if (wanted.pointers) {
    const answered = session.settings.pointers.filter((_, index) => session.pointersFound[index]).map((pointer) => JSON.stringify(pointer.wiring))
    session.pointersFound = wanted.pointers.map((pointer) => answered.includes(JSON.stringify(pointer.wiring)))
  }
  if (wanted.display !== undefined) {
    const before = session.settings.display
    const after = wanted.display
    const sameWiring = !!before && !!after && JSON.stringify(before.bus) === JSON.stringify(after.bus) && before.address === after.address
    session.displayFound = session.displayFound && sameWiring
  }
}

/** Ask whether each trackball and trackpad and the display answers. */
export async function readFound(session: Session): Promise<void> {
  if (canSetPointers(session)) session.pointersFound = (await session.client.pointers()).map((status) => status.found)
  if (canDisplay(session)) session.displayFound = (await session.client.display()).found
}

/** Ask for the trackballs and trackpads, and whether each answers. */
async function readPointers(session: Session): Promise<void> {
  const statuses = await session.client.pointers()
  session.settings.pointers = statuses.map((status) => status.pointer)
  session.pointersFound = statuses.map((status) => status.found)
}

/** Change the pointer at `index` of the board's list by `patch`; the others stay as they are. */
export function changePointer(session: Session, index: number, patch: Partial<Pointer>): Promise<void> {
  const pointers = session.settings.pointers.map((pointer, at) => (at === index ? { ...pointer, ...patch } : pointer))
  return setPointers(session, pointers)
}

/** Take the pointer at `index` out of the board's list. */
export function removePointer(session: Session, index: number): Promise<void> {
  return setPointers(session, session.settings.pointers.filter((_, at) => at !== index))
}

/**
 * Look for trackpads on the pins nothing else uses, and add each one found
 * that the board does not have yet. Returns how many were added, or null for
 * a keyboard that cannot search (firmware without the search, or a chip
 * without a rule for its I2C pins, such as the nRF52840 for now).
 */
export async function addFoundTrackpads(session: Session): Promise<number | null> {
  if (!canSetPointers(session)) return null
  const found = await session.client.findSensors().catch(() => null)
  if (!found) return null
  const now = session.settings.pointers
  const pointers = withFoundTrackpads(now, found)
  if (pointers.length > now.length) await setPointers(session, pointers)
  return pointers.length - now.length
}

/** From protocol 32 the RP2040 and RP2350 firmware drive an OLED display (see display.ts). */
export const canDisplay = (session: Pick<Session, 'info'>) => drivesDisplay(session.info)

/**
 * Set up this board's display, or remove it with null. It takes effect at
 * once; whether it answers is asked again shortly after, as setting it up
 * takes a moment.
 */
export function setDisplay(session: Session, config: DisplayConfig | null): Promise<void> {
  return session.settingsManager.set('display', config)
}

/** Ask for the display, and whether it answers. */
async function readDisplay(session: Session): Promise<void> {
  const status = await session.client.display()
  session.settings.display = status.config
  session.displayFound = status.found
}

/** From protocol 33 the display's brightness, text size and times to dim and go dark can be set. */
export const canStyleDisplay = (session: Pick<Session, 'info'>) => canDisplay(session) && session.info.protocol >= DISPLAY_LOOK_PROTOCOL

/**
 * Set how the display looks and when it rests; it takes effect at once and is
 * kept by Save. The session has it before the keyboard answers, so that a
 * second change made meanwhile builds on this one; a refused one is undone.
 */
export function setDisplayLook(session: Session, look: DisplayLook): Promise<void> {
  return session.settingsManager.set('displayLook', look)
}
/** Set the display's picture, or remove it with NO_PICTURE; kept by Save. */
export function setDisplayPicture(session: Session, picture: DisplayPicture): Promise<void> {
  return session.settingsManager.set('displayPicture', picture)
}

/**
 * Turn the display: the chip's half turn is part of the display's setup,
 * the quarter turn part of its look, so both change when needed.
 */
export async function setOrientation(session: Session, degrees: number): Promise<void> {
  const config = session.settings.display
  if (!config) return
  const flip = degrees >= 180
  const portrait = degrees % 180 === 90
  if (portrait !== session.settings.displayLook.portrait) await setDisplayLook(session, { ...session.settings.displayLook, portrait })
  if (flip !== config.flip) await setDisplay(session, { ...config, flip })
}

/**
 * Look for a display on the pins nothing else uses and set up the first one
 * found, with the usual settings. Returns whether one was found, or null for
 * a keyboard that cannot search.
 */
export async function addFoundDisplay(session: Session): Promise<boolean | null> {
  if (!canDisplay(session)) return null
  const found = await session.client.findSensors().catch(() => null)
  if (!found) return null
  const display = foundDisplay(found)
  if (!display) return false
  await setDisplay(session, newDisplay(display.sda, display.scl, display.address))
  return true
}

export const setAction = (session: Session, layer: number, pos: number, action: Action): Promise<void> => setActions(session, layer, [[pos, action]])

/**
 * Change several keys of a layer as one edit: they show at once, travel in
 * as few messages as their places allow (keys next to each other go
 * together), and are one step to undo and one save.
 */
export async function setActions(session: Session, layer: number, changes: [pos: number, action: Action][]): Promise<void> {
  const before = session.settings.layers[layer]
  if (!before || changes.every(([pos, action]) => JSON.stringify(before[pos]) === JSON.stringify(action))) return
  const actions = [...before]
  for (const [pos, action] of changes) actions[pos] = action
  await session.settingsManager.set('layers', replaced(session.settings.layers, layer, actions))
}

export function setLayerCount(session: Session, count: number): Promise<void> {
  const layers = session.settings.layers.slice(0, count)
  const positions = Math.max(positionCount(session), session.settings.layout.length)
  // A new layer starts see-through, whatever was stored there before.
  while (layers.length < count) layers.push(Array(positions).fill('Transparent'))
  return session.settingsManager.set('layers', layers)
}

/** Change the picture of the keys. Shows at once; of several changes in a row only the newest is sent. */
export function setLayout(session: Session, layout: KeyGeometry[]): Promise<void> {
  return session.settingsManager.set('layout', layout)
}

/**
 * Take these positions out of the picture and give them no action on any
 * layer. The matrix still has the positions, but they are drawn nowhere and
 * type nothing, so a key pressed by mistake can be taken out again.
 */
export async function removeKeys(session: Session, positions: number[]): Promise<void> {
  const gone = new Set(positions)
  if (!gone.size) return
  try {
    // Only the selected places: another removal may have changed the rest
    // since this one started.
    for (let layer = 0; layer < session.settings.layers.length; layer++) {
      await setActions(session, layer, [...gone].map((pos) => [pos, { Basic: 'None' as const }]))
    }
    const rows = session.settings.letterRows.map((row) => row.filter((pos) => !gone.has(pos)))
    if (rows.some((row, index) => row.length !== session.settings.letterRows[index].length)) await setLetterRows(session, rows)
    if (session.settings.combos.some((combo) => combo.keys.some((pos) => gone.has(pos)))) {
      await setCombos(session, session.settings.combos.filter((combo) => !combo.keys.some((pos) => gone.has(pos))))
    }
    await setLayout(
      session,
      session.settings.layout.map((key, pos) => (gone.has(pos) ? { ...NO_KEY } : key)),
    )
  } catch (error) {
    // Some writes may have got through: show what the keyboard really has.
    await refresh(session).catch(() => {})
    throw error
  }
}

export function setMeta(session: Session, meta: Meta): Promise<void> {
  return session.settingsManager.set('meta', meta)
}

/**
 * Say which controller board this is. The pins the old board kept for its
 * own parts are let go, and the new board's are protected: a pin that is an
 * LED on one board can be a free pad on another.
 */
export async function setController(session: Session, controller: string): Promise<void> {
  const boardOf = (id: string) => findBoard(id, session.info.mcu, session.info.usable_pins)
  const before = new Set(boardOf(session.settings.meta.controller).internal.map((part) => part.pin))
  const kept = session.settings.hardware.reserved_pins.filter((pin) => !before.has(pin))
  // The old board's own pins count as free: the new board may keep one of them for itself.
  const reserved_pins = reserveBoardPins(kept, boardOf(controller), pinsInUse(session, [...before]))
  if (JSON.stringify(reserved_pins) !== JSON.stringify(session.settings.hardware.reserved_pins)) await setHardware(session, { ...session.settings.hardware, reserved_pins })
  await setMeta(session, { ...session.settings.meta, controller })
}

export function setProfile(session: Session, index: number, profile: HoldTapProfile): Promise<void> {
  return session.settingsManager.set('profiles', replaced(session.settings.profiles, index, profile))
}

export function setCombos(session: Session, combos: Combo[]): Promise<void> {
  return session.settingsManager.set('combos', combos)
}

export function setMacro(session: Session, index: number, steps: MacroStep[]): Promise<void> {
  return session.settingsManager.set('macros', replaced(session.settings.macros, index, steps))
}

export function setTapDance(session: Session, index: number, dance: TapDance): Promise<void> {
  return session.settingsManager.set('tapDances', replaced(session.settings.tapDances, index, dance))
}

/** The numbers of the tap dances a key or combo has. */
export function usedTapDances(session: { settings: Pick<Settings, 'layers' | 'combos'> }): Set<number> {
  const used = new Set(session.settings.layers.flat().flatMap((action) => (typeof action === 'object' && 'TapDance' in action ? [action.TapDance] : [])))
  for (const combo of session.settings.combos) if (typeof combo.action === 'object' && 'TapDance' in combo.action) used.add(combo.action.TapDance)
  return used
}

/**
 * The number of a tap dance no key or combo has, to make a new one in: one
 * that does nothing yet if there is one, or else one left over from a key
 * that became something else.
 */
export function freeTapDance(session: Session): number | undefined {
  const used = usedTapDances(session)
  const free = [...session.settings.tapDances.keys()].filter((index) => !used.has(index))
  return free.find((index) => isNoDance(session.settings.tapDances[index])) ?? free[0]
}

/** What a tap dance's single tap does: what a key gets on firmware that has no tap dances. */
export function withoutTapDances(action: Action, dances: TapDance[] | undefined): Action {
  if (typeof action !== 'object' || !('TapDance' in action)) return action
  return { Basic: dances?.[action.TapDance]?.taps[0] ?? 'None' }
}

export function setMacroName(session: Session, index: number, name: string): Promise<void> {
  return session.settingsManager.set('macroNames', replaced(session.settings.macroNames, index, fitName(name)))
}

/**
 * Add a key or knob found after the setup, or take a knob out (`withoutKnob`;
 * the key that pressing it is stays). Everything that names a key by its
 * number moves along. The halves of a split number their keys one after the
 * other, so a split needs its other half (`partner`), whose wiring follows.
 */
export async function rewire(session: Session, plan: Extract<AddPlan | KnobPlan, { ok: true }> | ReturnType<typeof withoutKnob>, partner?: Session): Promise<void> {
  const { hardware, move } = plan
  const before = session.settings.hardware
  const offset = splitOffset(before)
  if (before.split !== 'None' && !partner) throw new Error('The other half has to be connected too: the two halves number their keys together.')
  const halves = partner ? [session, partner] : [session]
  // What was changed on the other half since is read first, or it would be overwritten.
  for (const half of halves) if (half.stale) await refresh(half)
  const moved = (old: number): number | undefined => {
    if (old < offset) return old
    const to = move(old - offset)
    return to === undefined ? undefined : offset + to
  }
  const grown = localPositions(hardware) - localPositions(before)
  const oldLength = Math.max(positionCount(session), session.settings.layout.length, ...session.settings.layers.map((l) => l.length))
  const renumbered = <T>(list: T[], empty: () => T): T[] => {
    const next = Array.from({ length: oldLength + grown }, empty)
    list.forEach((entry, old) => {
      const to = moved(old)
      if (to !== undefined) next[to] = entry
    })
    return next
  }
  const still = (positions: number[]) => positions.flatMap((pos) => moved(pos) ?? [])
  const lightsOf = (half: Session): LightingConfig => ({
    ...half.settings.lighting,
    leds: half.settings.lighting.leds.map((led) => (led.key === UNDERGLOW ? led : { ...led, key: moved(led.key) ?? UNDERGLOW })),
  })

  const layout = renumbered(session.settings.layout, (): KeyGeometry => ({ ...NO_KEY }))
  const layers = session.settings.layers.map((layer) => renumbered(layer, (): Action => 'Transparent'))
  if ('pos' in plan) {
    const pos = offset + plan.pos
    if ('contacts' in plan) {
      const press = plan.press === undefined ? undefined : offset + plan.press
      // A key that the knob's contacts were taken for in the setup.
      for (const contact of plan.contacts) {
        layout[offset + contact] = { ...NO_KEY }
        layers[0][offset + contact] = { Basic: 'None' }
      }
      if (press !== undefined && !hasKey(layout[press])) layout[press] = freeSpot(layout, hardware, press)
      const own = layout.slice(offset, pos)
      layout[pos] = press !== undefined ? { ...layout[press] } : knobSpot(own.some(hasKey) ? own : layout)
      // It changes the volume, as after the setup.
      layers[0][pos] = { Basic: { Consumer: 0xea } }
      layers[0][pos + 1] = { Basic: { Consumer: 0xe9 } }
    } else {
      if (hasKey(layout[pos])) throw new Error('That key is already part of the keyboard.')
      layout[pos] = freeSpot(layout, hardware, pos)
    }
  }
  const combos = session.settings.combos.filter((combo) => still(combo.keys).length === combo.keys.length).map((combo) => ({ ...combo, keys: still(combo.keys) }))
  const letterRows = session.settings.letterRows.map(still)

  // The other half makes room first: if it cannot, nothing has changed yet.
  const far = partner?.settings.hardware
  const farLights = partner?.settings.lighting
  const shifts = partner && far && far.split !== 'None' && splitOffset(far) > offset && grown !== 0
  if (shifts) {
    const split = { Half: { ...(far.split as { Half: { link: LinkConfig; offset: number } }).Half, offset: splitOffset(far) + grown } }
    await partner.settingsManager.setKeys({ hardware: { ...far, split }, lighting: lightsOf(partner) })
  }
  try {
    await session.settingsManager.setKeys({ hardware, layout, layers, combos, letterRows, lighting: lightsOf(session) })
  } catch (error) {
    if (shifts) await partner.settingsManager.setKeys({ hardware: far, lighting: farLights! }).catch(() => {})
    throw error
  }
  // The other half was sent the keymap too; its editor may be the one that saves.
  if (partner?.stale) await refresh(partner)
  for (const half of halves) {
    half.pressed.clear()
    half.usedLayer.clear()
    // Each half tells how many positions the other one has.
    if (half.settings.hardware.split !== 'None') half.split = await half.client.splitStatus()
  }
}

/** A place to draw an added key: its spot in the grid if that is empty, else under this half's keys. */
function freeSpot(layout: KeyGeometry[], hardware: HardwareConfig, pos: number): KeyGeometry {
  const matrix = hardware.matrix
  const drawn = layout.filter(hasKey)
  const offset = splitOffset(hardware)
  if (offset === 0 && matrix !== 'None' && 'Matrix' in matrix) {
    const cols = matrix.Matrix.cols.length
    const spot = { x: (pos % cols) * UNIT, y: Math.floor(pos / cols) * UNIT, w: UNIT, h: UNIT, r: 0 }
    const overlaps = (key: KeyGeometry) =>
      key.x < spot.x + spot.w && spot.x < key.x + key.w && key.y < spot.y + spot.h && spot.y < key.y + key.h
    if (!drawn.some(overlaps)) return spot
  }
  const own = layout.slice(offset, offset + localPositions(hardware)).filter(hasKey)
  const box = bounds(own.length ? own : drawn)
  return { x: Math.round(box.x), y: Math.round(box.y + box.h + UNIT / 4), w: UNIT, h: UNIT, r: 0 }
}

export async function save(session: Session): Promise<void> {
  await session.settingsManager.inTurn(() => session.client.save())
  session.unsaved = false
}

const linkOf = (hardware: HardwareConfig) => JSON.stringify(hardware.split === 'None' ? null : hardware.split.Half.link)

/** From this protocol version the firmware follows a changed light pin or cable setting while it runs. */
export const LIVE_PINS_PROTOCOL = 9
export const followsPins = (session: Session) => session.info.protocol >= LIVE_PINS_PROTOCOL

/** Older firmware: the cable setting or light pin was changed and saved, but it still runs the one it started with. */
export function needsRestart(session: Session): boolean {
  return !followsPins(session) && !session.unsaved && (linkOf(session.settings.hardware) !== session.bootLink || session.settings.lighting.pin !== session.bootLightPin)
}

/**
 * Restart a keyboard with older firmware so a saved cable setting takes effect. A USB
 * keyboard drops off and comes back as a fresh session by itself.
 */
export async function restart(session: Session): Promise<void> {
  session.restarting = !(session.transport instanceof VirtualTransport)
  await session.client.reboot(false)
  if (session.transport instanceof VirtualTransport) {
    await refresh(session)
    session.bootLink = linkOf(session.settings.hardware)
    session.bootLightPin = session.settings.lighting.pin
    await session.client.watchKeys(true)
  }
}

export function exportKeymap(session: Session): Keymap {
  const layerLights = session.settings.layers.map((_, layer) => session.settings.layerLights[layer] ?? 'Base')
  return JSON.parse(
    JSON.stringify({
      layers: session.settings.layers,
      profiles: session.settings.profiles,
      combos: session.settings.combos,
      macros: session.settings.macros,
      layerColors: session.settings.layerColors.slice(0, session.settings.layers.length),
      layersWith: session.settings.layers.map((_, layer) => session.settings.layersWith[layer] ?? 0),
      layerLights: layerLights.some((light) => light !== 'Base') ? layerLights : undefined,
      macroNames: [...Array(LIMITS.macros).keys()].map((index) => session.settings.macroNames[index] ?? ''),
      // Only when there are any, so a keymap without them reads as before.
      tapDances: session.settings.tapDances.some((dance) => !isNoDance(dance)) ? session.settings.tapDances : undefined,
    }),
  )
}

/** Write a keymap to the keyboard, replacing the current one. */
export async function applyKeymap(session: Session, keymap: Keymap): Promise<void> {
  const { client } = session
  await client.setLayerCount(Math.max(1, keymap.layers.length))
  const dances = canTapDance(session)
  if (dances) for (let index = 0; index < LIMITS.tapDances; index++) await client.setTapDance(index, keymap.tapDances?.[index] ?? NO_DANCE)
  // Firmware from before tap dances gets what one tap does.
  const fit = (action: Action) => (dances ? action : withoutTapDances(action, keymap.tapDances))
  for (const [index, layer] of keymap.layers.entries()) await client.setActions(index, 0, layer.map(fit))
  for (const [index, profile] of keymap.profiles.slice(0, LIMITS.holdTapProfiles).entries()) await client.setProfile(index, profile)
  await client.setCombos(keymap.combos.slice(0, LIMITS.combos).map((combo) => ({ ...combo, action: fit(combo.action) })))
  for (let index = 0; index < LIMITS.macros; index++) await client.setMacro(index, keymap.macros[index] ?? [])
  if (canColorLayers(session)) await client.setLayerColors((keymap.layerColors ?? []).slice(0, session.info.max_layers))
  if (canJoinLayers(session)) await client.setLayersWith(keymap.layersWith ?? [])
  if (canLightLayers(session)) await client.setLayerLights(keymap.layerLights ?? [])
  if (canNameMacros(session)) for (let index = 0; index < LIMITS.macros; index++) await client.setMacroName(index, fitName(keymap.macroNames?.[index] ?? ''))
  touch(session)
}

/**
 * The keyboard as a shareable file. For a split, pass the other half's
 * hardware so the file can set up both.
 */
export function exportDefinition(session: Session, otherHalf?: HardwareConfig, otherLights?: LightingConfig): Definition {
  const own = session.settings.pointers.length ? session.settings.pointers : undefined
  const halves: Definition['halves'] = [{ hardware: session.settings.hardware, pointers: own }]
  if (otherHalf) halves.push({ hardware: otherHalf, lighting: otherLights?.pin === null ? undefined : otherLights })
  return JSON.parse(
    JSON.stringify({
      schema: DEFINITION_SCHEMA,
      name: session.settings.meta.name || 'My keyboard',
      controller: session.settings.meta.controller,
      mcu: session.info.mcu,
      halves,
      layout: session.settings.layout,
      keymap: exportKeymap(session),
      letterRows: session.settings.letterRows.some((row) => row.length) ? session.settings.letterRows : undefined,
      lighting: session.settings.lighting.pin === null ? undefined : session.settings.lighting,
    }),
  )
}

/** Configure this board as half number `half` of a definition. */
export async function applyDefinition(session: Session, definition: Definition, half = 0): Promise<void> {
  const hardware = definition.halves[half]?.hardware
  if (!hardware) throw new Error('The keyboard file has no such half.')
  try {
    await session.client.setHardware(hardware)
    await session.client.setMeta({
      name: definition.name.slice(0, LIMITS.nameLength),
      controller: definition.controller.slice(0, LIMITS.nameLength),
    })
    // Both halves of a split hold the whole keymap; the lights are the first half's.
    await session.client.setLayout(definition.layout)
    await applyKeymap(session, definition.keymap)
    if (canKeepLetterRows(session)) await session.client.setLetterRows(fitRows(definition.letterRows))
    const lights = definition.halves[half]?.lighting ?? (half === 0 ? definition.lighting : undefined)
    if (lights && canLight(session)) await session.client.setLighting(lights)
    const pointers = pointersOf(definition.halves[half])
    if (pointers.length && canSetPointers(session)) await session.client.setPointers(pointers)
    await session.client.save()
  } catch (error) {
    // Some of it may have got through: show what the keyboard really has.
    await refresh(session).catch(() => {})
    throw error
  }
  await refresh(session)
  session.unsaved = false
}

/** A grid for the switches, then per knob its place in the picture and an empty entry. */
export function starterLayout(hardware: HardwareConfig, populated?: number[]): KeyGeometry[] {
  const layout = gridLayout(wiringParts(hardware), populated)
  hardware.encoders.forEach(() => layout.push(knobSpot(layout), { ...NO_KEY }))
  return layout
}

/** Key positions that are a knob's picture: the first of its two positions. */
export function knobPositions(session: Session): number[] {
  const count = session.settings.hardware.encoders.length
  const first = splitOffset(session.settings.hardware) + localPositions(session.settings.hardware) - 2 * count
  return [...Array(count).keys()].map((index) => first + 2 * index)
}

/** A free place for a knob: above the keys, after the knobs already there. */
export function knobSpot(layout: KeyGeometry[]): KeyGeometry {
  const box = bounds(layout)
  const y = Math.round(box.y - UNIT * 1.25)
  const taken = layout.filter((key) => hasKey(key) && key.y === y).length
  return { x: Math.round(box.x + taken * UNIT * 1.25), y, w: UNIT, h: UNIT, r: 0 }
}

/** Protocol version from which both halves of a split show the same on their lights. */
export const SHARED_LIGHTS_PROTOCOL = 12
export const sharesLights = (session: Session) => session.info.protocol >= SHARED_LIGHTS_PROTOCOL

/** What both halves of a split must agree on, as text to compare. `lights`: what their lights show is part of it. */
function sharedPart(session: Session, lights: boolean): string {
  const keymap = exportKeymap(session)
  // No colour chosen and colour 0 are the same thing.
  const part = [
    session.settings.layout,
    { ...keymap, layerColors: keymap.layers.map((_, layer) => keymap.layerColors?.[layer] ?? 0) },
    lights ? [session.settings.lighting.keys, session.settings.lighting.underglow, session.settings.lightsOff] : [],
  ]
  // What was read from a keyboard and what was made here list their fields in different orders.
  const sorted = (_: string, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value
  return JSON.stringify(part, sorted)
}

/**
 * Make `to` hold the same keymap and key shapes as `from`, and make the
 * second half's positions start where the first half's end. Does nothing
 * where the two agree already. Returns whether anything was written.
 */
export async function alignHalves(from: Session, to: Session): Promise<boolean> {
  // Writing to one half must not echo back to the other while this runs.
  const mirrors = [from.client.mirror, to.client.mirror]
  from.client.mirror = to.client.mirror = undefined
  try {
    if (to.stale) await refresh(to)
    let changed = false
    const [first, second] = splitOffset(from.settings.hardware) <= splitOffset(to.settings.hardware) ? [from, to] : [to, from]
    const offset = localPositions(first.settings.hardware)
    const split = second.settings.hardware.split
    if (split !== 'None' && split.Half.offset !== offset) {
      await setHardware(second, { ...second.settings.hardware, split: { Half: { ...split.Half, offset } } })
      changed = true
    }
    const lights = sharesLights(from) && sharesLights(to)
    if (sharedPart(from, lights) !== sharedPart(to, lights)) {
      await to.client.setLayout(from.settings.layout)
      await applyKeymap(to, exportKeymap(from))
      await refresh(to)
      if (lights) await setLighting(to, { ...to.settings.lighting, keys: from.settings.lighting.keys, underglow: from.settings.lighting.underglow })
      if (canLightKeys(from) && canLightKeys(to)) await setLightsOff(to, from.settings.lightsOff)
      touch(to)
      to.settingsManager.forgetSteps()
      changed = true
    }
    if (from.settings.meta.name !== to.settings.meta.name) {
      await setMeta(to, { ...to.settings.meta, name: from.settings.meta.name })
      changed = true
    }
    return changed
  } finally {
    ;[from.client.mirror, to.client.mirror] = mirrors
  }
}
