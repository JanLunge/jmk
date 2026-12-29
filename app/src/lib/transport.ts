// How reports reach a keyboard: USB or Bluetooth (both WebHID), a virtual
// keyboard running in the WebAssembly bridge, or the cable from the other
// half of a split.
// All look the same to the rest of the app.

import type { HostEvent, Wiring } from './protocol'
import { bridge } from './wasm'

export interface Transport {
  readonly kind: 'usb' | 'bluetooth' | 'virtual' | 'cable'
  readonly label: string
  send(report: number[]): Promise<void>
  /** Called for every 64-byte report from the keyboard. */
  onReport: (report: number[]) => void
  /** Called when the keyboard goes away. */
  onClose: () => void
  close(): Promise<void>
}

const VENDOR_USAGE_PAGE = 0xff4a
export const USB_FILTER = { usagePage: VENDOR_USAGE_PAGE }

export function usbSupported(): boolean {
  return 'hid' in navigator
}

/**
 * The report the configurator's channel has on this device. Over USB the
 * channel is a device of its own and its reports have no number (0). Over
 * Bluetooth the keyboard is one device for everything, and the channel's
 * reports are told from the keys' by their number.
 */
export function configReportId(device: Pick<HIDDevice, 'collections'>): number {
  const channel = device.collections.find((collection) => collection.usagePage === VENDOR_USAGE_PAGE)
  return channel?.outputReports?.[0]?.reportId ?? channel?.inputReports?.[0]?.reportId ?? 0
}

export class UsbTransport implements Transport {
  readonly kind: 'usb' | 'bluetooth'
  /** See `configReportId`. */
  private readonly reportId: number
  onReport: (report: number[]) => void = () => {}
  onClose: () => void = () => {}
  private readonly onDisconnect = (event: HIDConnectionEvent) => {
    if (event.device === this.device) this.onClose()
  }

  private constructor(private readonly device: HIDDevice) {
    this.reportId = configReportId(device)
    // WebHID does not say how a device is connected. A keyboard that sends
    // its keys and the configurator's channel as one device is on Bluetooth.
    this.kind = this.reportId === 0 ? 'usb' : 'bluetooth'
    device.addEventListener('inputreport', (event) => {
      // On Bluetooth the keys come through here too; they are not for us.
      if (event.reportId !== this.reportId) return
      this.onReport(Array.from(new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)))
    })
    navigator.hid.addEventListener('disconnect', this.onDisconnect)
  }

  get label(): string {
    const name = this.device.productName || 'JMK keyboard'
    return this.kind === 'bluetooth' ? `${name} (Bluetooth)` : name
  }

  static async open(device: HIDDevice): Promise<UsbTransport> {
    if (!device.opened) await device.open()
    return new UsbTransport(device)
  }

  async send(report: number[]): Promise<void> {
    await this.device.sendReport(this.reportId, new Uint8Array(report))
  }

  async close(): Promise<void> {
    navigator.hid.removeEventListener('disconnect', this.onDisconnect)
    await this.device.close()
  }
}

/** Keyboards already allowed, plus whatever the user picks in the chooser. */
export async function knownUsbDevices(): Promise<HIDDevice[]> {
  if (!usbSupported()) return []
  const devices = await navigator.hid.getDevices()
  return devices.filter((d) => d.collections.some((c) => c.usagePage === VENDOR_USAGE_PAGE))
}

export async function chooseUsbDevice(): Promise<HIDDevice | undefined> {
  const [device] = await navigator.hid.requestDevice({ filters: [USB_FILTER] })
  return device
}

// --- Virtual keyboards -------------------------------------------------------

interface AdvanceResult {
  [id: string]: { reports: number[][]; host: HostEvent[]; bootloader: boolean; lights: number[][] | null }
}

const TICK_MS = 8

/** Owns the clock for all virtual keyboards so two halves stay in step. */
class VirtualWorld {
  private readonly keyboards = new Map<number, VirtualTransport>()
  private timer: ReturnType<typeof setInterval> | undefined

  add(keyboard: VirtualTransport) {
    this.keyboards.set(keyboard.id, keyboard)
    this.timer ??= setInterval(() => this.advance(TICK_MS), TICK_MS)
  }

  remove(id: number) {
    this.keyboards.delete(id)
    if (this.keyboards.size === 0) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  advance(ms: number) {
    if (this.keyboards.size === 0) return
    // A board without power stands still.
    const ids = [...this.keyboards.values()].filter((keyboard) => keyboard.powered).map((keyboard) => keyboard.id)
    if (ids.length === 0) return
    const result = bridge<AdvanceResult>({ op: 'advance', ids, ms })
    for (const id of ids) {
      const keyboard = this.keyboards.get(id)!
      const out = result[id]
      keyboard.bootloader = out.bootloader
      if (out.lights) keyboard.onLights(out.lights)
      out.host.forEach((event) => keyboard.onHost(event))
      out.reports.forEach((report) => keyboard.onReport(report))
    }
  }
}

const world = new VirtualWorld()

export class VirtualTransport implements Transport {
  readonly kind = 'virtual'
  readonly id: number
  bootloader = false
  /** False while neither USB nor the other half feeds it. */
  powered = true
  /** The computer cannot reach it: its USB cable is out. */
  private unplugged = false
  /** Another transport has taken this keyboard over (see `again`). */
  private replaced = false
  onReport: (report: number[]) => void = () => {}
  onClose: () => void = () => {}
  /** What this keyboard "typed" into its computer. */
  onHost: (event: HostEvent) => void = () => {}
  /** The colours its light chain shows, as sent down the wire. */
  onLights: (colors: number[][]) => void = () => {}

  constructor(
    readonly label: string,
    readonly wiring: Wiring,
    uid: number,
    /** An existing virtual keyboard to talk to instead of making one. */
    existing?: number,
  ) {
    this.id = existing ?? bridge<{ id: number }>({ op: 'create', wiring, uid: [uid, 0x4a, 0x4d, 0x4b, 0, 0, 0, 1] }).id
    world.add(this)
  }

  /**
   * The same keyboard plugged in again: a fresh connection to it, as a USB
   * device that comes back is a new device to the computer. The old
   * connection is dead from here on.
   */
  again(): VirtualTransport {
    this.replaced = true
    const next = new VirtualTransport(this.label, this.wiring, 0, this.id)
    next.powered = this.powered
    return next
  }

  /** Pull the USB cable: the computer loses the keyboard. Whether it keeps running is a matter of power. */
  unplug() {
    if (this.unplugged) return
    this.unplugged = true
    this.setUsb(false)
    this.onReport = () => {}
    this.onClose()
  }

  /** Give or take power. A board that gets power back starts afresh, losing what was not saved. */
  setPowered(on: boolean) {
    if (on && !this.powered) bridge({ op: 'flash', id: this.id })
    this.powered = on
  }

  /** Join two halves with a cable; `wires` lists which pin of `a` reaches which pin of `b`. */
  static connect(a: VirtualTransport, b: VirtualTransport, wires: [number, number][] = []) {
    bridge({ op: 'connect', a: a.id, b: b.id, wires })
  }

  /** Give two halves a radio each, in range of each other, instead of a cable. */
  static connectRadio(a: VirtualTransport, b: VirtualTransport) {
    bridge({ op: 'connect', a: a.id, b: b.id, radio: true })
  }

  async send(report: number[]): Promise<void> {
    if (this.unplugged || this.replaced) throw new Error('The keyboard is unplugged.')
    bridge({ op: 'send', id: this.id, report })
  }

  setKey(key: number, pressed: boolean) {
    bridge({ op: 'key', id: this.id, key, pressed })
  }

  turnEncoder(encoder: number, clockwise: boolean) {
    bridge({ op: 'encoder', id: this.id, encoder, clockwise })
  }

  /** Roll its trackball by this many sensor counts, right and down positive. */
  moveBall(x: number, y: number) {
    bridge({ op: 'ball', id: this.id, x, y })
  }

  /** The finger on one of its trackpads moves by this many counts, in the trackpad's own axes. The first call puts it down. */
  moveFinger(trackpad: number, x: number, y: number) {
    bridge({ op: 'finger', id: this.id, trackpad, moved: [x, y] })
  }

  liftFinger(trackpad: number) {
    bridge({ op: 'finger', id: this.id, trackpad, moved: null })
  }

  setCable(plugged: boolean) {
    bridge({ op: 'cable', id: this.id, plugged })
  }

  /** Plug the USB cable to the computer in or out. The half keeps running either way. */
  setUsb(plugged: boolean) {
    bridge({ op: 'usb', id: this.id, plugged })
  }

  /** Complete a simulated firmware update. */
  finishFlash() {
    bridge({ op: 'flash', id: this.id })
  }

  async close(): Promise<void> {
    // An unplugged board keeps running on the other half's power, as a real
    // one does: only the computer's connection to it is gone.
    if (this.replaced || this.unplugged) return
    world.remove(this.id)
    bridge({ op: 'destroy', id: this.id })
  }
}

// --- The other half, over the cable ------------------------------------------

/** Byte 0 of a report: set if more reports of the message follow; the rest is its length (see frame.rs). */
const MORE = 0x80
const PAYLOAD = 63

/** The reports of one message put back together. */
export function joinReports(reports: number[][]): number[] {
  return reports.flatMap((report) => report.slice(1, 1 + (report[0] & ~MORE)))
}

/** One message cut into 64-byte reports, as the keyboard sends it over USB. */
export function splitReports(bytes: number[]): number[][] {
  const reports: number[][] = []
  for (let at = 0; at === 0 || at < bytes.length; at += PAYLOAD) {
    const chunk = bytes.slice(at, at + PAYLOAD)
    const more = at + PAYLOAD < bytes.length
    const report = [chunk.length | (more ? MORE : 0), ...chunk]
    while (report.length < PAYLOAD + 1) report.push(0)
    reports.push(report)
  }
  return reports
}

/** The half on USB that passes messages on: what a `CableTransport` needs of its client. */
export interface CableEnd {
  peer(bytes: number[]): Promise<void>
  onPeer: (bytes: number[]) => void
}

/**
 * The other half of a split, reached through the half on USB and the cable
 * between them. Each request goes over as the bytes it would take over USB,
 * and what the other half sends back arrives the same way, so the app talks
 * to it like to any keyboard.
 */
export class CableTransport implements Transport {
  readonly kind = 'cable'
  onReport: (report: number[]) => void = () => {}
  onClose: () => void = () => {}
  private pending: number[][] = []
  private closed = false

  constructor(
    private readonly via: CableEnd,
    readonly label: string,
  ) {
    via.onPeer = (bytes) => {
      if (!this.closed) splitReports(bytes).forEach((report) => this.onReport(report))
    }
  }

  async send(report: number[]): Promise<void> {
    if (this.closed) throw new Error('The other half is no longer connected.')
    this.pending.push(report)
    if (report[0] & MORE) return
    const bytes = joinReports(this.pending)
    this.pending = []
    try {
      await this.via.peer(bytes)
    } catch (error) {
      // The cable came out, or the half on USB went away.
      this.lost()
      throw error
    }
  }

  /** The cable or the half on USB went away. */
  lost() {
    if (this.closed) return
    this.closed = true
    this.via.onPeer = () => {}
    this.onClose()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    // Nobody shows its keys any more: the other half can stop sending them.
    const { reports } = bridge<{ reports: number[][] }>({ op: 'encode', request: { WatchKeys: false } })
    await this.via.peer(joinReports(reports)).catch(() => {})
    this.via.onPeer = () => {}
  }
}

/** For tests: move virtual time forward without waiting. */
export function advanceVirtualTime(ms: number) {
  world.advance(ms)
}
