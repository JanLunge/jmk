// Turns the stream of probe results into a list of distinct keys while the
// user presses them one after another.

import { contactKey, sameKey, signatureOf, type KeySignature } from './infer'
import type { Contact, Encoder, Pin } from './protocol'

/** Contacts present this long after probing starts are not keys. */
export const SETTLE_MS = 500
/**
 * A key without a diode conducts both ways, but the keyboard may notice one
 * way a moment before the other. The second way showing up this soon, while
 * the first is still there, is the same key and not the next one.
 */
const SAME_PRESS_MS = 150
/** A knob's direction counts as known once one contact led by this many steps more than the other. */
const SURE_LEAD = 3
/**
 * A knob that snaps from click to click can be too quick to see one contact
 * lead. Once both closed this often, the likelier direction has to do, as
 * long as there is one.
 */
const ENOUGH_CLOSINGS = 4
/**
 * How many changes of a knob's contacts the finder keeps to tell its
 * direction: four to a click, so the last sixteen clicks.
 */
const KEPT_CHANGES = 64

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
  /** The connections that the knobs found make: none of them is a key. */
  private knobContacts = new Set<string>()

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

  /**
   * Say which connections are knobs'. Keys found to make them are dropped,
   * and they do not count from here on. Only the connections are the knob's,
   * not their pins: a knob that is part of a matrix shares its row and
   * columns with keys.
   */
  setKnobContacts(contacts: Contact[]) {
    this.knobContacts = withPullUps(contacts)
    for (let index = this.keys.length - 1; index >= 0; index--) {
      if (contactsOf(this.keys[index]).some((contact) => this.isKnob(contact))) this.remove(index)
    }
    this.confused = false
  }

  private isKnob(contact: Contact): boolean {
    return this.knobContacts.has(contactKey(contact))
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
    contacts = contacts.filter((contact) => !this.isKnob(contact))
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
    const opened = this.stuck.filter((contact) => !present.has(contactKey(contact)) && !this.isKnob(contact))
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
    const known = this.find(signature)
    if (known >= 0) {
      this.last = known
    } else {
      this.keys.push(signature)
      this.last = this.keys.length - 1
      this.foundAt = this.now()
    }
  }

  /** Where a key is in the list, or -1. */
  find(signature: KeySignature): number {
    // A key known to have no diode is the same key when seen one way only.
    const plain = (key: KeySignature) =>
      key.kind === 'link' && !key.diode && signature.kind === 'link' && key.driven === signature.sensed && key.sensed === signature.driven
    return this.keys.findIndex((key) => sameKey(key, signature) || plain(key))
  }

  /** Put the key at `from` where the one at `to` is; the keys between move up by one. */
  move(from: number, to: number) {
    if (from === to || !this.keys[from] || !this.keys[to]) return
    const [key] = this.keys.splice(from, 1)
    this.keys.splice(to, 0, key)
    this.last = to
  }

  /** Hand over the keys found so far and start with none. */
  take(): KeySignature[] {
    this.last = undefined
    return this.keys.splice(0)
  }

  remove(index: number) {
    this.keys.splice(index, 1)
    this.last = undefined
  }
}

/** The connections a key makes, or lets go of. */
function contactsOf(key: KeySignature): Contact[] {
  if (key.kind === 'ground') return [{ Ground: key.pin }]
  if (key.kind === 'supply') return [{ Supply: key.pin }]
  const { driven, sensed } = key
  return key.diode ? [{ Link: { driven, sensed } }] : [{ Link: { driven, sensed } }, { Link: { driven: sensed, sensed: driven } }]
}

export function pinsOf(contact: Contact): Pin[] {
  if ('Ground' in contact) return [contact.Ground]
  if ('Supply' in contact) return [contact.Supply]
  return [contact.Link.driven, contact.Link.sensed]
}

export const encoderContacts = ({ a, b }: Encoder): Contact[] => [a, b]
export const encoderPins = (encoder: Encoder): Pin[] => encoderContacts(encoder).flatMap(pinsOf)

/**
 * These contacts by their keys. With each one to ground goes the same pin to
 * supply: that is how it reads while open, on a knob with pull-up resistors.
 */
function withPullUps(contacts: Contact[]): Set<string> {
  const open = contacts.flatMap((contact): Contact[] => ('Ground' in contact ? [{ Supply: contact.Ground }] : []))
  return new Set([...contacts, ...open].map(contactKey))
}

/**
 * Finds the two contacts of a rotary knob, to ground or crossings of a
 * matrix: while it is turned, both close again and again, at times together.
 * Keys pressed one after the other never do the latter. A contact to supply
 * is never a knob's: the firmware cannot read a knob wired that way (and with
 * pull-up resistors, an open contact reads as tied to supply).
 *
 * The knob is to be turned clockwise: which contact leads says which is `a`.
 */
export class KnobFinder {
  private readonly hits = new Map<string, { contact: Contact; count: number }>()
  private readonly together = new Set<string>()
  private previous = new Set<string>()
  /** The contacts closed in each pass that changed them, the last `KEPT_CHANGES`. */
  private readonly passes: Set<string>[] = []

  private readonly exclude: Set<string>

  /** `exclude`: contacts that cannot be this knob's. */
  constructor(exclude: Contact[] = []) {
    this.exclude = withPullUps(exclude)
  }

  /** Returns the two contacts, `a` first, once both were seen often enough to tell which one leads. */
  update(contacts: Contact[]): [Contact, Contact] | undefined {
    const present = new Set(contacts.map(contactKey))
    const closed = contacts.filter((contact) => {
      if (this.exclude.has(contactKey(contact))) return false
      if ('Supply' in contact) return false
      // Both ways round at once is one switch without a diode, not two contacts.
      return !('Link' in contact) || !present.has(contactKey({ Link: { driven: contact.Link.sensed, sensed: contact.Link.driven } }))
    })
    for (const contact of closed) {
      const key = contactKey(contact)
      if (!this.previous.has(key)) this.hits.set(key, { contact, count: (this.hits.get(key)?.count ?? 0) + 1 })
      if (closed.length >= 2) this.together.add(key)
    }
    const changed = closed.length !== this.previous.size || closed.some((contact) => !this.previous.has(contactKey(contact)))
    this.previous = new Set(closed.map(contactKey))
    // A pass like the one before tells nothing of the direction.
    if (changed || !this.passes.length) this.passes.push(this.previous)
    if (this.passes.length > KEPT_CHANGES) this.passes.shift()
    const busy = [...this.hits].filter(([key, { count }]) => count >= 2 && this.together.has(key)).map(([, hit]) => hit)
    if (busy.length < 2) return undefined
    const [first, second] = busy
    const lead = this.lead(first.contact, second.contact)
    const enough = Math.min(first.count, second.count) >= ENOUGH_CLOSINGS
    // Contacts that only ever closed together tell no direction: keep listening.
    if (lead === 0 || (Math.abs(lead) < SURE_LEAD && !enough)) return undefined
    return lead < 0 ? [second.contact, first.contact] : [first.contact, second.contact]
  }

  /**
   * How many steps of the turn had `a` leading, less those that had `b`
   * leading. Which one closed first does not tell: on a knob that rests with
   * both closed, the leading one opens first and leaves the other to be seen.
   */
  private lead(a: Contact, b: Contact): number {
    // With `a` leading, a click goes: both open, a closed, both closed, b closed.
    const places = this.passes.map((closed) => {
      const hasB = closed.has(contactKey(b))
      if (closed.has(contactKey(a))) return hasB ? 2 : 1
      return hasB ? 3 : 0
    })
    let lead = 0
    for (let pass = 1; pass < places.length; pass++) {
      const moved = (places[pass] - places[pass - 1] + 4) % 4
      if (moved === 1) lead++
      if (moved === 3) lead--
      // Two places on could be either way round: a pass missed the one between.
    }
    return lead
  }
}
