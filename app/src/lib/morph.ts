// Keys that keep their identity while the page around them changes: a key
// chip in one step of the setup flies to where the same key is drawn in the
// next, so the keyboard is seen coming together instead of pages swapping.
//
// An element takes part with `data-morph="<id>"`. In a picture of the keyboard
// (`data-morph-board`), each key (`data-pos`) takes part under the id that
// `boardIds` gives its position.
import { nextTick } from 'vue'

interface Seen {
  rect: DOMRect
  text: string
}

let boardIds: (pos: number) => string | undefined = () => undefined
/** Say which key a position of the keyboard's picture is, for pictures marked `data-morph-board`. */
export function setBoardIds(ids: (pos: number) => string | undefined) {
  boardIds = ids
}

function parts(): Map<string, Element> {
  const found = new Map<string, Element>()
  for (const element of document.querySelectorAll('[data-morph]')) found.set(element.getAttribute('data-morph')!, element)
  for (const element of document.querySelectorAll('[data-morph-board] [data-pos]')) {
    const id = boardIds(Number(element.getAttribute('data-pos')))
    if (id && !found.has(id)) found.set(id, element)
  }
  return found
}

const still = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
const DURATION = 420
const EASE = 'cubic-bezier(0.3, 0.9, 0.3, 1)'

/**
 * Make a change to the page, and let every key that is on it before and
 * after travel from its old place to its new one. `stagger` starts each key
 * a moment after the one before, in the order they are on the page.
 * `elsewhere` says the keys come back on another view, which has to be waited for.
 */
export async function morph(change: () => void | Promise<void>, stagger = 0, elsewhere = false): Promise<void> {
  if (still() || typeof document === 'undefined' || !('animate' in Element.prototype)) {
    await change()
    return
  }
  const before = new Map<string, Seen>()
  const old = new Map<string, Element>()
  for (const [id, element] of parts()) {
    old.set(id, element)
    // What is printed large on the key, without the small print under it.
    const text = (element.querySelector('[data-morph-text]') ?? element).textContent?.trim().slice(0, 3) ?? ''
    before.set(id, { rect: element.getBoundingClientRect(), text })
  }
  await change()
  await nextTick()
  if (elsewhere) {
    // The keys are on a view that replaces this one, which may fade out first: wait until one is there, but not for long.
    const arrived = () => [...parts()].some(([id, element]) => old.has(id) && old.get(id) !== element)
    for (let frame = 0; frame < 60 && !arrived(); frame++) await new Promise((done) => requestAnimationFrame(done))
  }
  // A step that replaces another is drawn a tick after the one it replaces is gone.
  await nextTick()
  await new Promise((done) => requestAnimationFrame(done))
  const layer = document.createElement('div')
  layer.className = 'morph-layer'
  document.body.append(layer)
  let last = 0
  let index = 0
  for (const [id, element] of parts()) {
    const from = before.get(id)
    if (!from) continue
    const to = element.getBoundingClientRect()
    if (!to.width || !from.rect.width) continue
    const moved = Math.abs(from.rect.x - to.x) + Math.abs(from.rect.y - to.y) + Math.abs(from.rect.width - to.width)
    if (moved < 1) continue
    const delay = stagger * index++
    last = Math.max(last, delay)
    // The key itself waits, unseen, where it will be; a stand-in makes the trip.
    element.animate([{ opacity: 0 }, { opacity: 0, offset: 0.8 }, { opacity: 1 }], { duration: DURATION + delay, easing: 'ease-out' })
    const ghost = document.createElement('div')
    ghost.className = 'morph-key'
    ghost.textContent = from.text
    Object.assign(ghost.style, { left: `${to.x}px`, top: `${to.y}px`, width: `${to.width}px`, height: `${to.height}px` })
    layer.append(ghost)
    const start = `translate(${from.rect.x - to.x}px, ${from.rect.y - to.y}px) scale(${from.rect.width / to.width}, ${from.rect.height / to.height})`
    ghost.animate(
      [
        { transform: start, opacity: 1, color: 'inherit' },
        { transform: 'none', opacity: 1, color: 'transparent', offset: 0.8 },
        { transform: 'none', opacity: 0, color: 'transparent' },
      ],
      { duration: DURATION, delay, easing: EASE, fill: 'both' },
    )
  }
  setTimeout(() => layer.remove(), DURATION + last + 60)
}
