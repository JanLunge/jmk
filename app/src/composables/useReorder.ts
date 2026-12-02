// Dragging one of a list of keys onto another to move it there. A copy of the
// key follows the pointer; the key itself moves as soon as the pointer is
// over its new place, and the others make room. An element takes part with
// `data-reorder="<group>:<index>"` and `@pointerdown="down($event, group, index)"`;
// a key is only dropped within its own group.
import { onBeforeUnmount, ref } from 'vue'

/** A press that moves less than this is a click. */
const SLACK = 6
/** How long the others take to make room: one sliding past under the pointer is not a new place. */
const SETTLE_MS = 160

export function useReorder(move: (group: string, from: number, to: number) => void) {
  /** The key being dragged, where it is in its list now. */
  const dragged = ref<{ group: string; index: number }>()
  let start: { x: number; y: number; group: string; from: number } | undefined
  /** The copy under the pointer, and where in it the pointer holds it. */
  let ghost: { element: HTMLElement; dx: number; dy: number } | undefined
  let settledAt = 0

  const find = (group: string, index: number) => document.querySelector(`[data-reorder="${CSS.escape(group + ':' + index)}"]`)

  /**
   * Where a key rests: the place it is on its way to, not where it is drawn
   * while it slides there. A key placed by `left` and `top` says so itself.
   */
  function restBox(element: HTMLElement): { x: number; y: number; w: number; h: number } {
    const box = element.getBoundingClientRect()
    const parent = element.offsetParent?.getBoundingClientRect()
    const [left, top] = [parseFloat(element.style.left), parseFloat(element.style.top)]
    if (!parent || Number.isNaN(left) || Number.isNaN(top)) return { x: box.x, y: box.y, w: box.width, h: box.height }
    return { x: parent.x + left, y: parent.y + top, w: parseFloat(element.style.width) || box.width, h: parseFloat(element.style.height) || box.height }
  }

  /** The key whose place the pointer is over. A key sliding past under the pointer is not it. */
  function target(event: PointerEvent): number | undefined {
    if (!start) return undefined
    for (const element of document.querySelectorAll<HTMLElement>('[data-reorder]')) {
      const name = element.getAttribute('data-reorder')!
      const at = name.lastIndexOf(':')
      const [group, index] = [name.slice(0, at), Number(name.slice(at + 1))]
      if (group !== start.group || index === start.from) continue
      const box = restBox(element)
      if (event.clientX >= box.x && event.clientX < box.x + box.w && event.clientY >= box.y && event.clientY < box.y + box.h) return index
    }
    return undefined
  }

  function lift(event: PointerEvent) {
    const own = start && find(start.group, start.from)
    if (!own) return
    const box = own.getBoundingClientRect()
    const element = own.cloneNode(true) as HTMLElement
    element.removeAttribute('data-reorder')
    element.querySelectorAll('[data-morph]').forEach((each) => each.removeAttribute('data-morph'))
    element.removeAttribute('data-morph')
    element.classList.add('drag-ghost')
    // The copy follows the pointer at once, whatever moves the key itself is drawn with.
    Object.assign(element.style, { width: `${box.width}px`, height: `${box.height}px`, left: `${box.x}px`, top: `${box.y}px`, transition: 'none', transform: '' })
    document.body.append(element)
    ghost = { element, dx: event.clientX - box.x, dy: event.clientY - box.y }
  }
  function onMove(event: PointerEvent) {
    if (!start) return
    if (!dragged.value) {
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < SLACK) return
      lift(event)
      dragged.value = { group: start.group, index: start.from }
    }
    if (ghost) Object.assign(ghost.element.style, { left: `${event.clientX - ghost.dx}px`, top: `${event.clientY - ghost.dy}px` })
    if (performance.now() < settledAt) return
    const over = target(event)
    if (over === undefined) return
    move(start.group, start.from, over)
    start.from = over
    dragged.value = { group: start.group, index: over }
    settledAt = performance.now() + SETTLE_MS
  }
  function stop() {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', stop)
    ghost?.element.remove()
    ghost = undefined
    start = undefined
    dragged.value = undefined
  }
  function onUp(event: PointerEvent) {
    const was = dragged.value
    // Let go over another key before the others had made room: that is where it goes.
    const over = was ? target(event) : undefined
    if (was && over !== undefined) move(was.group, was.index, over)
    stop()
    if (!was) return
    // The click that follows a drag is not a click on the key.
    const swallow = (click: Event) => click.stopPropagation()
    window.addEventListener('click', swallow, { capture: true, once: true })
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0)
  }
  function down(event: PointerEvent, group: string, from: number) {
    if (event.button !== 0 || (event.target as Element).closest('[data-no-drag]')) return
    start = { x: event.clientX, y: event.clientY, group, from }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', stop)
  }
  onBeforeUnmount(stop)

  /** Whether the element at `group`, `index` is the one being dragged: it is drawn faint, as the place the copy will land in. */
  const isDragged = (group: string, index: number) => dragged.value?.group === group && dragged.value.index === index
  return { down, isDragged }
}
