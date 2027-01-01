// One keyboard on the protocol level: requests with replies, and events.

import type {
  Action,
  Combo,
  ComboOptions,
  Contact,
  DeviceEvent,
  DeviceMessage,
  DisplayConfig,
  DisplayLook,
  DisplayPicture,
  DisplayStatus,
  FoundSensor,
  Wireless,
  WirelessStatus,
  HardwareConfig,
  SentHardware,
  HoldTapProfile,
  Info,
  KeyGeometry,
  KeyPart,
  Indicators,
  LayerLight,
  LightingConfig,
  MacroStep,
  PowerConfig,
  Batteries,
  MatrixConfig,
  Meta,
  Pin,
  Pointer,
  PointerStatus,
  Request,
  Response,
  SplitStatus,
  TapDance,
} from './protocol'
import { describeError, LIMITS, NO_SCAN, type ScanConfig } from './protocol'
import { encoderOnPins, pinsOfEncoder } from './definition'
import type { Transport } from './transport'
import { bridge } from './wasm'

/** The names of the responses that carry something, e.g. 'Info'. */
type ResponseKey = Response extends infer R ? (R extends object ? keyof R : never) : never
/** What the response of that name carries. */
type ResponseOf<K extends ResponseKey> = Extract<Response, Record<K, unknown>>[K]

const REPLY_TIMEOUT_MS = 3000
/** Bytes of the display's picture in one request (jmk-proto `PICTURE_CHUNK`). */
const PICTURE_CHUNK = 256
/** See `KeyboardClient.silence`. */
const SILENT_MEANS_GONE = 2
/** Protocol version from which a board can mix wiring styles and scan a duplex matrix. */
export const MORE_WIRING_PROTOCOL = 9
/** Protocol version from which a combo can be a sequence, be limited to layers and have more than four keys. */
export const COMBO_OPTIONS_PROTOCOL = 11
/** From which a board has eight groups of switches, not four, and reads a key without a diode in a duplex matrix as one key. */
export const MANY_GROUPS_PROTOCOL = 11
/** Groups of switches a keyboard of that protocol version can have besides its first. */
export const moreWiringLimit = (protocol: number) => (protocol < MORE_WIRING_PROTOCOL ? 0 : protocol < MANY_GROUPS_PROTOCOL ? 3 : LIMITS.moreWiring)
export const isUsualScan = (scan: ScanConfig) => !scan.inverted.length && !scan.settle_us && !scan.drive_idle_high

/** Firmware that can read keys the other way round and wait longer between lines. */
export const SCAN_PROTOCOL = 15
/** Firmware that passes requests on to the other half over the cable. */
export const PEER_PROTOCOL = 16
/** Firmware that drives a trackball. */
export const POINTING_PROTOCOL = 18
/** Firmware that lets the app scroll for the trackball (see `hostScroll`). */
export const HOST_SCROLL_PROTOCOL = 19
/** Firmware that keeps the second rectangle of keys made of two, like an ISO Enter. */
export const KEY_PARTS_PROTOCOL = 20
/** Firmware whose halves can talk by Bluetooth, with a main half to choose. */
export const RADIO_PROTOCOL = 22
/** Firmware with keys for Bluetooth profiles and for choosing USB or Bluetooth, and the battery. */
export const WIRELESS_PROTOCOL = 23
/** Firmware that tells which hosts it is paired with, and takes the Bluetooth keys' commands from the configurator. */
export const PAIRING_PROTOCOL = 29
/** Firmware with lights that show Bluetooth, and halves that can be told to pair anew. */
export const RADIO_LIGHTS_PROTOCOL = 30
/** Firmware with the ripple effect and a pin that switches the lights' power. */
export const LIGHT_POWER_PROTOCOL = 24
/** Firmware with 16 indicators, a brightness for each, and ones that show the top layer's colour. */
export const INDICATOR_LEVELS_PROTOCOL = 25
/** Indicators a keyboard of that protocol version holds. */
export const indicatorLimit = (protocol: number) => (protocol < INDICATOR_LEVELS_PROTOCOL ? 8 : LIMITS.indicators)
/** Firmware that looks for I2C devices, such as touchpads, on its free pins. */
export const FIND_SENSORS_PROTOCOL = 26
/** Firmware with tap dances: keys that do different things on one, two, three or four taps, and held. */
export const TAP_DANCE_PROTOCOL = 34
/** Firmware that keeps its knobs in a list of their own, apart from the hardware. */
export const ENCODERS_PROTOCOL = 35
/** Hosts a keyboard with a radio keeps, one per profile (jmk-proto `BLUETOOTH_PROFILES`). */
export const BLUETOOTH_PROFILES = 4
let nextChannel = 1

export class KeyboardError extends Error {}

/** The second rectangles of a layout the way the keyboard keeps them. */
export const keyParts = (keys: KeyGeometry[]): KeyPart[] => keys.flatMap((key, index) => (key.second && key.w > 0 ? [{ key: index, ...key.second }] : []))

export class KeyboardClient {
  onKey: (pos: number, pressed: boolean) => void = () => {}
  onProbe: (contacts: Contact[]) => void = () => {}
  onResolved: (pos: number, layer: number) => void = () => {}
  onLayers: (layers: number) => void = () => {}
  /** A message from the other half of a split, passed on over the cable (see `CableTransport`). */
  onPeer: (bytes: number[]) => void = () => {}
  /** Trackball scrolling, in sensor counts with right and down positive, while the app scrolls for it. */
  onScroll: (x: number, y: number) => void = () => {}
  /** A line of the firmware's log, while it is watched (see `watchLog`). */
  onLog: (level: string, text: string) => void = () => {}
  /** A light key changed what the lights show. */
  onLights: () => void = () => {}
  private readonly channel = nextChannel++
  private queue: Promise<unknown> = Promise.resolve()
  private waiting: ((response: Response) => void) | undefined

  constructor(readonly transport: Transport) {
    transport.onReport = (report) => this.receive(report)
  }

  private receive(report: number[]) {
    let decoded: { message: DeviceMessage } | null
    try {
      decoded = bridge({ op: 'decode', channel: this.channel, report })
    } catch {
      return // a damaged message; the request times out and can be retried
    }
    if (!decoded) return
    const message = decoded.message
    if ('Response' in message) {
      this.waiting?.(message.Response)
      this.waiting = undefined
    } else {
      this.dispatch(message.Event)
    }
  }

  private dispatch(event: DeviceEvent) {
    if (event === 'LightsChanged') this.onLights()
    else if ('Key' in event) this.onKey(event.Key.pos, event.Key.pressed)
    else if ('Probe' in event) this.onProbe(event.Probe)
    else if ('Resolved' in event) this.onResolved(event.Resolved.pos, event.Resolved.layer)
    else if ('Layers' in event) this.onLayers(event.Layers)
    else if ('Peer' in event) this.onPeer(event.Peer)
    else if ('Scroll' in event) this.onScroll(event.Scroll.x, event.Scroll.y)
    else if ('Log' in event) this.onLog(event.Log.level, event.Log.text)
  }

  /** Requests in a row that got no answer. */
  private unanswered = 0

  /** Send a request and wait for its reply. Requests run one after another. */
  request(request: Request): Promise<Response> {
    const run = async () => {
      const { reports } = bridge<{ reports: number[][] }>({ op: 'encode', request })
      const reply = new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.waiting = undefined
          this.silence()
          reject(new KeyboardError('The keyboard did not answer.'))
        }, REPLY_TIMEOUT_MS)
        this.waiting = (response) => {
          clearTimeout(timer)
          this.unanswered = 0
          resolve(response)
        }
      })
      // A keyboard that is gone without the computer having said so never
      // takes what is sent to it: the wait for its reply must end all the same.
      const sent = (async () => {
        for (const report of reports) await this.transport.send(report)
      })()
      await Promise.race([sent, reply])
      return reply
    }
    const result = this.queue.then(run, run)
    this.queue = result.catch(() => {})
    return result
  }

  /**
   * No answer. Once can be a keyboard busy writing its flash. Twice in a
   * row, on a keyboard plugged into this computer, it is gone: its cable
   * was pulled and the computer never said so. It is closed then, so that
   * nothing else waits for it.
   */
  private silence() {
    this.unanswered++
    if (this.unanswered < SILENT_MEANS_GONE || (this.transport.kind !== 'usb' && this.transport.kind !== 'bluetooth')) return
    this.unanswered = 0
    this.transport.close().catch(() => {})
    this.transport.onClose()
  }

  private async expect<K extends ResponseKey>(request: Request, key: K): Promise<ResponseOf<K>> {
    const response = await this.request(request)
    if (typeof response === 'object' && key in response) return (response as unknown as Record<K, ResponseOf<K>>)[key]
    throw this.failure(response)
  }

  /**
   * The other half of a split. Both halves hold the same keymap, so every
   * change to it is sent to both; `onMirrored` tells when that happened.
   */
  mirror?: KeyboardClient
  onMirrored: () => void = () => {}

  /** Send a change to the keymap, to the other half as well if there is one. */
  private async shared(request: Request): Promise<void> {
    await this.ok(request)
    const other = this.mirror
    if (!other) return
    try {
      await other.ok(request)
      this.onMirrored()
    } catch {
      // Unplugged, or busy restarting: the halves are brought level again
      // when both are saved.
    }
  }

  private async ok(request: Request): Promise<void> {
    const response = await this.request(request)
    if (response !== 'Ok') throw this.failure(response)
  }

  private failure(response: Response): KeyboardError {
    if (typeof response === 'object' && 'Error' in response) return new KeyboardError(describeError(response.Error))
    return new KeyboardError('The keyboard sent an unexpected reply.')
  }

  /** What the keyboard's firmware understands; known once `info` was asked. */
  private protocol = 0

  async info(): Promise<Info> {
    const info: Info = await this.expect('GetInfo', 'Info')
    this.protocol = info.protocol
    return info
  }

  /** The wiring, with the groups of switches beyond the first where the firmware knows of them. */
  async hardware(): Promise<HardwareConfig> {
    const sent: SentHardware = await this.expect('GetHardware', 'Hardware')
    const hardware: HardwareConfig = { ...sent, encoders: sent.encoders.map(encoderOnPins) }
    if (this.protocol < MORE_WIRING_PROTOCOL) return hardware
    const more: MatrixConfig[] = await this.expect('GetMoreWiring', 'MoreWiring')
    if (more.length) hardware.more = more
    if (this.protocol < MANY_GROUPS_PROTOCOL) return hardware
    const doubles: number[] = await this.expect('GetDoubles', 'Doubles')
    if (doubles.length) hardware.doubles = doubles
    if (this.protocol < SCAN_PROTOCOL) return hardware
    const scan: ScanConfig = await this.expect('GetScan', 'Scan')
    if (!isUsualScan(scan)) hardware.scan = scan
    if (this.protocol < ENCODERS_PROTOCOL) return hardware
    hardware.encoders = await this.expect('GetEncoders', 'Encoders')
    return hardware
  }

  async setHardware(hardware: HardwareConfig): Promise<void> {
    const { more = [], doubles = [], scan = NO_SCAN, encoders, ...rest } = hardware
    const onPins = encoders.flatMap(pinsOfEncoder)
    if (this.protocol < ENCODERS_PROTOCOL && onPins.length < encoders.length) {
      throw new KeyboardError("This keyboard's firmware is too old for a knob that is wired like this one. Update the firmware first.")
    }
    if (this.protocol < SCAN_PROTOCOL && !isUsualScan(scan)) {
      throw new KeyboardError("This keyboard's firmware is too old for keys that open when pressed. Update the firmware first.")
    }
    const duplex = [rest.matrix, ...more].some((part) => part !== 'None' && 'Matrix' in part && part.Matrix.diodes === 'Both')
    const tooOld = new KeyboardError("This keyboard's firmware is too old for this wiring. Update the firmware first.")
    if (this.protocol < MORE_WIRING_PROTOCOL) {
      if (more.length || duplex) throw tooOld
      return this.ok({ SetHardware: { ...rest, encoders: onPins } })
    }
    if (more.length > moreWiringLimit(this.protocol) || (doubles.length && this.protocol < MANY_GROUPS_PROTOCOL)) throw tooOld
    const before = await this.hardware()
    try {
      await this.sendWiring(hardware)
    } catch (error) {
      await this.sendWiring(before).catch(() => {})
      throw error
    }
  }

  /** Every part of the wiring, one request after the other. When one is refused, the parts before it stay. */
  private async sendWiring({ more = [], doubles = [], scan = NO_SCAN, encoders, ...rest }: HardwareConfig): Promise<void> {
    const hasEncoderList = this.protocol >= ENCODERS_PROTOCOL
    // The keyboard checks each part against what it holds, so the old extra
    // groups go first: their pins may be wanted elsewhere now.
    const moreBefore: MatrixConfig[] = await this.expect('GetMoreWiring', 'MoreWiring')
    if (moreBefore.length) await this.ok({ SetMoreWiring: [] })
    await this.ok({ SetHardware: { ...rest, encoders: hasEncoderList ? [] : encoders.flatMap(pinsOfEncoder) } })
    if (more.length) await this.ok({ SetMoreWiring: more })
    // After the wiring: the keyboard forgets them whenever that is set.
    if (doubles.length) await this.ok({ SetDoubles: doubles })
    if (this.protocol >= SCAN_PROTOCOL) await this.ok({ SetScan: scan })
    // After every group of switches: a knob can be part of any matrix.
    if (encoders.length && hasEncoderList) await this.ok({ SetEncoders: encoders })
  }

  layerCount = (): Promise<number> => this.expect('GetLayerCount', 'LayerCount')
  setLayerCount = (count: number) => this.shared({ SetLayerCount: count })
  profiles = (): Promise<HoldTapProfile[]> => this.expect('GetHoldTapProfiles', 'HoldTapProfiles')
  setProfile = (index: number, profile: HoldTapProfile) => this.shared({ SetHoldTapProfile: { index, profile } })
  async combos(): Promise<Combo[]> {
    const combos: Combo[] = await this.expect('GetCombos', 'Combos')
    if (this.protocol < COMBO_OPTIONS_PROTOCOL) return combos
    const options: ComboOptions[] = await this.expect('GetComboOptions', 'ComboOptions')
    return combos.map((combo, index) => ({
      ...combo,
      ...(options[index]?.layers ? { layers: options[index].layers } : {}),
      ...(options[index]?.sequence ? { sequence: true } : {}),
    }))
  }

  async setCombos(combos: Combo[]): Promise<void> {
    const plain = ({ keys, action, timeout_ms }: Combo) => ({ keys, action, timeout_ms })
    if (this.protocol < COMBO_OPTIONS_PROTOCOL) {
      // Older firmware would run a sequence as a chord and a combo for one
      // layer on all of them, and refuses long ones: leave those out.
      const known = combos.filter((combo) => !combo.sequence && !combo.layers && combo.keys.length <= LIMITS.comboKeysBefore)
      return this.shared({ SetCombos: known.map(plain) })
    }
    await this.shared({ SetCombos: combos.map(plain) })
    await this.shared({ SetComboOptions: combos.map((combo) => ({ layers: combo.layers ?? 0, sequence: combo.sequence ?? false })) })
  }
  meta = (): Promise<Meta> => this.expect('GetMeta', 'Meta')
  setMeta = (meta: Meta) => this.ok({ SetMeta: meta })
  splitStatus = (): Promise<SplitStatus> => this.expect('GetSplitStatus', 'SplitStatus')
  /** Settle a conflict between the halves: this half's keymap for both, or the other's. */
  resolveSplit = (keepThis: boolean) => this.ok({ ResolveSplit: { keep_this: keepThis } })
  splitAgreed = (digest: number, revision: number) => this.ok({ SplitAgreed: { digest, revision } })
  save = () => this.ok('Save')
  factoryReset = () => this.ok('FactoryReset')
  watchKeys = (on: boolean) => this.ok({ WatchKeys: on })
  startProbe = (pins: Pin[]) => this.ok({ StartProbe: pins })
  stopProbe = () => this.ok('StopProbe')
  holdLow = (pin: Pin | null) => this.ok({ HoldLow: pin })
  lighting = (): Promise<LightingConfig> => this.expect('GetLighting', 'Lighting')
  setLighting = (lighting: LightingConfig) => this.ok({ SetLighting: lighting })
  identifyLed = (led: number | null) => this.ok({ IdentifyLed: led })
  async indicators(): Promise<Indicators> {
    const indicators: Indicators = await this.expect('GetIndicators', 'Indicators')
    if (this.protocol < INDICATOR_LEVELS_PROTOCOL) return indicators
    const levels: number[] = await this.expect('GetIndicatorLevels', 'IndicatorLevels')
    return { ...indicators, list: indicators.list.map((rule, at) => ({ ...rule, level: levels[at] ?? 255 })) }
  }
  /** The brightness of each goes in a request of its own, which older firmware does not know. */
  async setIndicators(indicators: Indicators) {
    const list = indicators.list.map(({ led, shows, hue, sat }) => ({ led, shows, hue, sat }))
    await this.ok({ SetIndicators: { ...indicators, list } })
    if (this.protocol >= INDICATOR_LEVELS_PROTOCOL) await this.ok({ SetIndicatorLevels: indicators.list.map((rule) => rule.level ?? 255) })
  }
  power = (): Promise<PowerConfig> => this.expect('GetPower', 'Power')
  battery = (): Promise<Batteries> => this.expect('GetBattery', 'Battery')
  setPower = (power: PowerConfig) => this.ok({ SetPower: power })
  lightPower = (): Promise<Pin | null> => this.expect('GetLightPower', 'LightPower')
  setLightPower = (pin: Pin | null) => this.ok({ SetLightPower: pin })
  findSensors = (): Promise<FoundSensor[]> => this.expect('FindSensors', 'Sensors')
  /** Have the firmware send its log: what it still keeps, then new lines as they come. */
  watchLog = (on: boolean) => this.ok({ WatchLog: on })
  wireless = (): Promise<WirelessStatus> => this.expect('GetWireless', 'Wireless')
  sendWireless = (command: Wireless) => this.ok({ Wireless: command })
  forgetOtherHalf = () => this.ok('ForgetOtherHalf')
  layersWith = (): Promise<number[]> => this.expect('GetLayersWith', 'LayersWith')
  /** The keyboard wants one number for each layer it could hold. */
  setLayersWith = (masks: number[]) => this.shared({ SetLayersWith: [...Array(8).keys()].map((layer) => masks[layer] ?? 0) })
  layerLights = (): Promise<LayerLight[]> => this.expect('GetLayerLights', 'LayerLights')
  /** One for each layer it could hold, here too. */
  setLayerLights = (lights: LayerLight[]) => this.shared({ SetLayerLights: [...Array(8).keys()].map((layer) => lights[layer] ?? 'Base') })
  layerColors = (): Promise<number[]> => this.expect('GetLayerColors', 'LayerColors')
  /** Whether the lights were switched off with a key. */
  lightsOff = (): Promise<boolean> => this.expect('GetLightsOff', 'LightsOff')
  setLightsOff = (off: boolean) => this.shared({ SetLightsOff: off })
  setLayerColors = (colors: number[]) => this.shared({ SetLayerColors: colors })
  macroName = (index: number): Promise<string> => this.expect({ GetMacroName: { index } }, 'MacroName')
  setMacroName = (index: number, name: string) => this.shared({ SetMacroName: { index, name } })
  letterRows = (): Promise<number[][]> => this.expect('GetLetterRows', 'LetterRows')
  setLetterRows = (rows: number[][]) => this.shared({ SetLetterRows: rows })
  reboot = (bootloader: boolean) => this.ok({ Reboot: { bootloader } })
  /** Pass a whole request on to the other half; its answer comes through `onPeer`. */
  peer = (bytes: number[]) => this.ok({ Peer: bytes })
  /** This board's trackballs and trackpads, and whether each answers (see pointers.ts). */
  pointers = (): Promise<PointerStatus[]> => this.expect('GetPointers', 'Pointers')
  /** Set up this board's trackballs and trackpads; takes effect at once, kept by `save`. */
  setPointers = (pointers: Pointer[]) => this.ok({ SetPointers: pointers })
  /**
   * Scroll for the trackball (`true`): its scrolling arrives through
   * `onScroll` instead of turning the wheel, until this is not asked again
   * within HOST_SCROLL_MS, USB goes, or `false` is sent.
   */
  hostScroll = (on: boolean) => this.ok({ HostScroll: on })
  /** This board's display, and whether it answers (see display.ts). */
  display = (): Promise<DisplayStatus> => this.expect('GetDisplay', 'Display')
  /** Set up this board's display, or remove it with null; takes effect at once, kept by `save`. */
  setDisplay = (display: DisplayConfig | null) => this.ok({ SetDisplay: display })
  /** How the display looks and when it rests (protocol 33). */
  displayLook = (): Promise<DisplayLook> => this.expect('GetDisplayLook', 'DisplayLook')
  setDisplayLook = (look: DisplayLook) => this.ok({ SetDisplayLook: look })
  /** The display's picture, read a part at a time. */
  async displayPicture(): Promise<DisplayPicture> {
    const bits: number[] = []
    for (;;) {
      const part = await this.expect({ GetDisplayPicture: { start: bits.length } }, 'DisplayPicture')
      bits.push(...part.bytes)
      if (part.bytes.length < PICTURE_CHUNK) return { width: part.width, height: part.height, bits }
    }
  }
  /** Send the display's picture a part at a time; 0 by 0 for none. */
  async setDisplayPicture(picture: DisplayPicture): Promise<void> {
    const { width, height, bits } = picture
    let start = 0
    do {
      const bytes = bits.slice(start, start + PICTURE_CHUNK)
      await this.ok({ SetDisplayPicture: { width, height, start, bytes } })
      start += bytes.length
    } while (start < bits.length)
  }

  async actions(layer: number, count: number): Promise<Action[]> {
    const actions: Action[] = []
    while (actions.length < count) {
      const chunk: Action[] = await this.expect({ GetActions: { layer, pos: actions.length } }, 'Actions')
      if (chunk.length === 0) break
      actions.push(...chunk)
    }
    return actions.slice(0, count)
  }

  async setActions(layer: number, pos: number, actions: Action[]): Promise<void> {
    for (let i = 0; i < actions.length; i += LIMITS.actionsPerChunk) {
      await this.shared({ SetActions: { layer, pos: pos + i, actions: actions.slice(i, i + LIMITS.actionsPerChunk) } })
    }
  }

  async layout(): Promise<KeyGeometry[]> {
    const keys: KeyGeometry[] = []
    for (;;) {
      const chunk: { total: number; keys: KeyGeometry[] } = await this.expect(
        { GetLayout: { start: keys.length } },
        'Layout',
      )
      keys.push(...chunk.keys)
      if (keys.length >= chunk.total || chunk.keys.length === 0) break
    }
    if (this.protocol < KEY_PARTS_PROTOCOL) return keys
    const parts: KeyPart[] = await this.expect('GetKeyParts', 'KeyParts')
    for (const { key, ...second } of parts) if (keys[key]) keys[key].second = second
    return keys
  }

  /**
   * The key shapes, and after them the second rectangles of keys made of
   * two. Firmware from before those keeps only the first rectangle: the
   * keys still work, and are drawn plain after a restart of the app.
   */
  async setLayout(keys: KeyGeometry[]): Promise<void> {
    const parts = this.protocol < KEY_PARTS_PROTOCOL ? [] : keyParts(keys)
    if (parts.length > LIMITS.keyParts) throw new KeyboardError(`A keyboard can have at most ${LIMITS.keyParts} keys made of two parts.`)
    const plain = keys.map(({ x, y, w, h, r }) => ({ x, y, w, h, r }))
    // The first chunk also truncates, so an empty layout needs one request too.
    for (let i = 0; i === 0 || i < keys.length; i += LIMITS.layoutKeysPerChunk) {
      await this.shared({ SetLayout: { start: i, keys: plain.slice(i, i + LIMITS.layoutKeysPerChunk) } })
    }
    // Setting the layout dropped them, so only keys that have one need a request.
    if (parts.length) await this.shared({ SetKeyParts: parts })
  }

  async macro(index: number): Promise<MacroStep[]> {
    const steps: MacroStep[] = []
    for (;;) {
      const chunk: { total: number; steps: MacroStep[] } = await this.expect(
        { GetMacro: { index, start: steps.length } },
        'Macro',
      )
      steps.push(...chunk.steps)
      if (steps.length >= chunk.total || chunk.steps.length === 0) return steps
    }
  }

  async setMacro(index: number, steps: MacroStep[]): Promise<void> {
    for (let i = 0; i === 0 || i < steps.length; i += LIMITS.macroStepsPerChunk) {
      await this.shared({ SetMacro: { index, start: i, steps: steps.slice(i, i + LIMITS.macroStepsPerChunk) } })
    }
  }

  /** Every tap dance; none on firmware from before them. */
  async tapDances(): Promise<TapDance[]> {
    if (this.protocol < TAP_DANCE_PROTOCOL) return []
    const dances: TapDance[] = []
    for (let index = 0; index < LIMITS.tapDances; index++) dances.push(await this.expect({ GetTapDance: index }, 'TapDance'))
    return dances
  }

  setTapDance = (index: number, dance: TapDance) => this.shared({ SetTapDance: { index, dance } })

  async close(): Promise<void> {
    bridge({ op: 'close', channel: this.channel })
    await this.transport.close()
  }
}
