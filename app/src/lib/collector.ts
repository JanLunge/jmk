// Turns the stream of probe results into a list of distinct keys while the
// user presses them one after another.

import { contactKey, sameKey, signatureOf, type KeySignature } from './infer'
import type { Contact, Pin } from './protocol'

/** Contacts present this long after probing starts are not keys. */
const SETTLE_MS = 500
/**
 * A key without a diode conducts both ways, but the keyboard may notice one
 * way a moment before the other. The second way showing up this soon, while
 * the first is still there, is the same key and not the next one.
 */
const SAME_PRESS_MS = 150

export class KeyCollector {
  keys: KeySignature[] = []
  /** Connections that were there before any key was pressed. */
  stuck: Contact[] = []
  /** Pins with a connection right now. */
  active = new Set<Pin>()
  /** Index of the key pressed most recently, new or already known. */
  last: number | undefined
  /** Set when the last press could not be read as one key. */
  confused = false
  /** How many presses were read as one key so far. */
  presses = 0
  private previous = new Set<string>()
  /** When the last new key was found. */
  private foundAt = -Infinity
  /** Contacts from `stuck` missing from the last probe pass. */
  private opened = new Set<string>()
  private startedAt: number

  constructor(private readonly now: () => number = () => performance.now()) {
    this.startedAt = now()
  }

  /**
   * Start listening anew: what is connected in the next moments is how the
   * board is at rest (pins joined on the board, a key leaned on) and no key
   * press. Called when the screen that asks for the keys comes up, which can
   * be long after this was made.
   */
  rest(later = 0) {
    // `later`: how long the screen takes to come up, before the moment of rest begins.
    this.startedAt = this.now() + later
    this.previous = new Set()
    this.opened = new Set()
    this.links = []
  }

  /** The key connections of the last pass, as they were taken. */
  private links: Contact[] = []
  /** Pins that a key connects to another pin: the rows and columns of a matrix. */
  private linked = new Set<Pin>()

  /**
   * A held key can be reported as one of its pins being tied to supply:
   * firmware up to 0.13 tests for that by pulling the pin down against the
   * other pins' pull-ups, and through the key the two pulls meet halfway,
   * where the chip reads either. Seen on a Glove80, in about every other
   * pass, and in such a pass the key itself is not reported. So a pin that
   * keys connect to other pins is never also a key to supply:
   *
   * - "tied to supply" on such a pin is left out, and a key seen on that pin
   *   a moment ago is taken as still held;
   * - a key to supply that was taken before its pin showed itself as part
   *   of a matrix is taken back.
   */
  private withoutMisreadSupply(contacts: Contact[], atRest: Set<string>): Contact[] {
    const touches = (link: Contact, pin: Pin) => 'Link' in link && (link.Link.driven === pin || link.Link.sensed === pin)
    for (const contact of contacts) if ('Link' in contact) pinsOf(contact).forEach((pin) => this.linked.add(pin))
    for (let index = this.keys.length - 1; index >= 0; index--) {
      const key = this.keys[index]
      if (key.kind !== 'supply' || !this.linked.has(key.pin)) continue
      this.keys.splice(index, 1)
      if (this.last !== undefined) this.last = this.last === index ? undefined : this.last > index ? this.last - 1 : this.last
    }
    const misread = contacts.filter((contact) => 'Supply' in contact && !atRest.has(contactKey(contact)) && this.linked.has(contact.Supply))
    if (misread.length) {
      const pins = misread.map((contact) => ('Supply' in contact ? contact.Supply : -1))
      const present = new Set(contacts.map(contactKey))
      const held = this.links.filter((link) => pins.some((pin) => touches(link, pin)) && !present.has(contactKey(link)))
      contacts = [...contacts.filter((contact) => !misread.includes(contact)), ...held]
    }
    this.links = contacts.filter((contact) => 'Link' in contact)
    return contacts
  }

  update(contacts: Contact[]) {
    if (this.now() - this.startedAt < SETTLE_MS) {
      this.stuck = contacts
      return
    }
    const ignored = new Set(this.stuck.map(contactKey))
    contacts = this.withoutMisreadSupply(contacts, ignored)
    const current = contacts.filter((contact) => !ignored.has(contactKey(contact)))
    const fresh = current.filter((contact) => !this.previous.has(contactKey(contact)))
    const held = this.previous
    this.previous = new Set(current.map(contactKey))
    // A connection that was there at rest and lets go is a key that opens
    // when pressed: a light-beam sensor, like the centre key of a Svalboard
    // finger cluster.
    const present = new Set(contacts.map(contactKey))
    const opened = this.stuck.filter((contact) => !present.has(contactKey(contact)))
    const freshlyOpened = opened.filter((contact) => !this.opened.has(contactKey(contact)))
    this.opened = new Set(opened.map(contactKey))
    this.active = new Set([...current, ...opened].flatMap(pinsOf))
    if (!fresh.length && !freshlyOpened.length) return

    if (fresh.length === 1 && !freshlyOpened.length && 'Link' in fresh[0] && this.last !== undefined && this.now() - this.foundAt < SAME_PRESS_MS) {
      const { driven, sensed } = fresh[0].Link
      const key = this.keys[this.last]
      const reverse: Contact = { Link: { driven: sensed, sensed: driven } }
      const newest = key.kind === 'link' && key.diode && !key.inverted && key.driven === sensed && key.sensed === driven
      // Not when this way round is a key found before: then they are the two keys of a duplex crossing.
      const apart = this.keys.some((other) => other.kind === 'link' && other.diode && other.driven === driven && other.sensed === sensed)
      if (newest && !apart && held.has(contactKey(reverse))) {
        // The other way round of the key just found: it has no diode.
        this.keys[this.last] = signatureOf([fresh[0], reverse])!
        this.confused = false
        return
      }
    }
    const closing = fresh.length ? signatureOf(fresh) : undefined
    const opening = freshlyOpened.length ? signatureOf(freshlyOpened) : undefined
    const signature = fresh.length && freshlyOpened.length ? undefined : (closing ?? (opening && { ...opening, inverted: true }))
    this.confused = !signature
    if (!signature) return
    this.presses++
    // A key known to have no diode is the same key when seen one way only.
    const plain = (key: KeySignature) =>
      key.kind === 'link' && !key.diode && signature.kind === 'link' && key.driven === signature.sensed && key.sensed === signature.driven
    const known = this.keys.findIndex((key) => sameKey(key, signature) || plain(key))
    if (known >= 0) {
      this.last = known
    } else {
      this.keys.push(signature)
      this.last = this.keys.length - 1
      this.foundAt = this.now()
    }
  }

  /** Put the key at `from` where the one at `to` is; the keys between move up by one. */
  move(from: number, to: number) {
    if (from === to || !this.keys[from] || !this.keys[to]) return
    const [key] = this.keys.splice(from, 1)
    this.keys.splice(to, 0, key)
    this.last = to
  }

  remove(index: number) {
    this.keys.splice(index, 1)
    this.last = undefined
  }
}

export function pinsOf(contact: Contact): Pin[] {
  if ('Ground' in contact) return [contact.Ground]
  if ('Supply' in contact) return [contact.Supply]
  return [contact.Link.driven, contact.Link.sensed]
}

/**
 * Finds the two signal pins of a rotary knob: while it is turned, both
 * touch ground again and again.
 */
export class KnobFinder {
  private readonly hits = new Map<Pin, number>()
  private previous = new Set<Pin>()

  constructor(private readonly exclude: Set<Pin>) {}

  /** Returns the two pins once both were seen often enough. */
  update(contacts: Contact[]): [Pin, Pin] | undefined {
    const grounded = new Set(contacts.flatMap((c) => ('Ground' in c && !this.exclude.has(c.Ground) ? [c.Ground] : [])))
    for (const pin of grounded) if (!this.previous.has(pin)) this.hits.set(pin, (this.hits.get(pin) ?? 0) + 1)
    this.previous = grounded
    const busy = [...this.hits].filter(([, count]) => count >= 2).map(([pin]) => pin)
    return busy.length >= 2 ? [busy[0], busy[1]] : undefined
  }
}
