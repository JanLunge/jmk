// Finds how the cable between two halves of a split keyboard is wired, with
// both halves plugged into the computer: one half holds its pins low one
// after the other while the other half watches which of its own pins goes
// low with it.

import type { Contact, Mcu, Pin } from './protocol'
import type { Session } from './session'

/** One data wire of the cable: a pin of the first half and the pin of the second half it reaches. */
export interface CableWire {
  a: Pin
  b: Pin
}

export interface LinkPins {
  tx: Pin
  rx: Pin
}

/**
 * Of the other keyboards that are open, the one most likely to be this
 * board's other half: the one picked by hand, the half it was paired with,
 * a new board with a radio when this one has one, then any new board. A
 * keyboard that is set up and in use comes last: it is usually a keyboard
 * of its own on the same desk.
 */
export function likelyHalf<S>(others: S[], picked: S | undefined, partner: S | undefined, radio: S[], fresh: (board: S) => boolean): S | undefined {
  return picked ?? partner ?? radio[0] ?? others.find(fresh) ?? others[0]
}

/** How long the watching half needs to notice a change: two passes over its pins and the way back. */
const NOTICE_MS = 90

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Pins a wiring-detection result shows as tied to ground or supply. */
function fixed(contacts: Contact[]): Set<Pin> {
  return new Set(contacts.flatMap((c) => ('Ground' in c ? [c.Ground] : 'Supply' in c ? [c.Supply] : [])))
}

/**
 * The wires between `a` and `b`. `pinsA` and `pinsB` are the pins that may
 * be touched on each half. Neither half types while this runs (a few seconds).
 * `wait` is replaceable for tests that run on virtual time.
 */
export async function findWires(
  a: Session,
  b: Session,
  pinsA: Pin[],
  pinsB: Pin[],
  wait: (ms: number) => Promise<void> = sleep,
  progress: (done: number, total: number) => void = () => {},
): Promise<CableWire[]> {
  let seenA: Contact[] = []
  let seenB: Contact[] = []
  const handlers = [a.client.onProbe, b.client.onProbe]
  a.client.onProbe = (contacts) => (seenA = contacts)
  b.client.onProbe = (contacts) => (seenB = contacts)
  try {
    // Make the second half let go of its pins (a serial port it may have
    // on them would hold its sending pin high), then leave them floating.
    await b.client.startProbe(pinsB)
    await b.client.stopProbe()
    // Pins of the first half that are tied to supply or ground must not be
    // driven and cannot be cable wires.
    await a.client.startProbe(pinsA)
    await wait(2 * NOTICE_MS)
    await a.client.stopProbe()
    const skip = fixed(seenA)
    // The second half watches; what it sees grounded already is not the cable.
    seenB = []
    await b.client.startProbe(pinsB)
    await wait(2 * NOTICE_MS)
    const already = fixed(seenB)

    const wires: CableWire[] = []
    const sweep = pinsA.filter((pin) => !skip.has(pin))
    for (const [index, pin] of sweep.entries()) {
      progress(index, sweep.length)
      await a.client.holdLow(pin)
      await wait(NOTICE_MS)
      for (const reached of fixed(seenB)) {
        if (!already.has(reached)) wires.push({ a: pin, b: reached })
      }
    }
    return wires
  } finally {
    ;[a.client.onProbe, b.client.onProbe] = handlers
    await a.client.holdLow(null).catch(() => {})
    await b.client.stopProbe().catch(() => {})
  }
}

// The RP2040 and the RP2350 can put a serial port only on certain pins; a
// pin pair must belong to the same port. Mirrors firmware/rp2040/src/link.rs.
// Newer firmware runs two wires on any other pins as well (see `anyPins`).
type Port = { tx: Pin[]; rx: Pin[] }
const RP2040_PORTS: Port[] = [
  { tx: [0, 12, 16, 28], rx: [1, 13, 17, 29] },
  { tx: [4, 8, 20, 24], rx: [5, 9, 21, 25] },
]
// The pins from 30 up exist only on the package with 48 GPIOs, which is the
// only one to report them as usable.
const RP2350_PORTS: Port[] = [
  { tx: [0, 2, 12, 14, 16, 18, 28, 30, 32, 34, 44, 46], rx: [1, 3, 13, 15, 17, 19, 29, 31, 33, 35, 45, 47] },
  { tx: [4, 6, 8, 10, 20, 22, 24, 26, 36, 38, 40, 42], rx: [5, 7, 9, 11, 21, 23, 25, 27, 37, 39, 41, 43] },
]
const isRp = (mcu: Mcu) => mcu === 'Rp2040' || mcu === 'Rp2350'

/**
 * Whether this chip can send on `tx` and receive on `rx`. With `anyPins`
 * its firmware runs two wires on any pins below 32, where no serial port
 * reaches.
 */
export function canLink(mcu: Mcu, tx: Pin, rx: Pin, anyPins = false): boolean {
  if (tx === rx) return false
  if (mcu === 'Nrf52840') return true
  if (anyPins && tx < 32 && rx < 32) return true
  return (mcu === 'Rp2350' ? RP2350_PORTS : RP2040_PORTS).some((port) => port.tx.includes(tx) && port.rx.includes(rx))
}

/** With `shared` both directions run over one wire: `tx` and `rx` are the same pin. */
export type LinkChoice = { ok: true; a: LinkPins; b: LinkPins; shared?: true } | { ok: false; problem: string }

/**
 * Pick which wire carries which direction. `name` turns a pin into the
 * label printed on the board, for the messages. `oneWire` says that both
 * halves can take turns on a single wire, `anyPins` that both run two
 * wires on any pins. Two wires are always preferred: they are much faster.
 */
export function chooseLink(
  wires: CableWire[],
  mcuA: Mcu,
  mcuB: Mcu,
  name: (half: 'a' | 'b', pin: Pin) => string = (_, pin) => `pin ${pin}`,
  oneWire = false,
  anyPins = false,
): LinkChoice {
  const share = (wire: CableWire): LinkChoice => ({ ok: true, a: { tx: wire.a, rx: wire.a }, b: { tx: wire.b, rx: wire.b }, shared: true })
  if (wires.length === 0) {
    return { ok: false, problem: 'No wire was found between the two halves. Check that the cable is plugged in at both ends.' }
  }
  if (wires.length === 1) {
    const [wire] = wires
    if (oneWire) return share(wire)
    const found = `Only one data wire was found (${name('a', wire.a)} to ${name('b', wire.b)}).`
    return {
      ok: false,
      problem:
        isRp(mcuA) && isRp(mcuB)
          ? `${found} Newer firmware can use a single wire: update the firmware of both halves, then try again.`
          : `${found} On these chips JMK needs two: one for each direction.`,
    }
  }
  for (const out of wires) {
    for (const back of wires) {
      // `out` carries a to b, `back` carries b to a.
      if (out === back || out.a === back.a || out.b === back.b) continue
      if (canLink(mcuA, out.a, back.a, anyPins) && canLink(mcuB, back.b, out.b, anyPins)) {
        return { ok: true, a: { tx: out.a, rx: back.a }, b: { tx: back.b, rx: out.b } }
      }
    }
  }
  // No pair of them suits a serial port, but one wire alone can do both directions.
  if (oneWire) return share(wires[0])
  const list = wires.map((wire) => `${name('a', wire.a)} to ${name('b', wire.b)}`).join(', ')
  return {
    ok: false,
    problem:
      `The cable was found (${list}), but these chips cannot run a serial connection on those pins. ` +
      'An RP2040 sends on GP0, 12, 16 or 28 and receives on GP1, 13, 17 or 29, or sends on GP4, 8, 20 or 24 and ' +
      'receives on GP5, 9, 21 or 25. ' +
      (mcuA === 'Rp2350' || mcuB === 'Rp2350'
        ? 'An RP2350 also sends on GP2, 14 or 18 and receives on GP3, 15 or 19, or sends on GP6, 10, 22 or 26 and receives on GP7, 11, 23 or 27. '
        : '') +
      'Move the two data wires to such a pair on each half.',
  }
}
