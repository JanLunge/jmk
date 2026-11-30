// Selecting several keys by dragging across them.
import { ref, type Ref } from 'vue'

export function useMarquee(options: { board: Ref<HTMLElement | undefined>; selection: Ref<number[]> }) {
  const { board, selection } = options

  const marquee = ref<{ x: number; y: number; w: number; h: number }>()
  function bandDown(event: PointerEvent) {
    if (event.button !== 0 || (event.target as Element).closest('[data-pos], button')) return
    const start = { x: event.clientX, y: event.clientY }
    const kept = event.shiftKey ? [...selection.value] : []
    const move = (now: PointerEvent) => {
      const box = { x: Math.min(start.x, now.clientX), y: Math.min(start.y, now.clientY), w: Math.abs(now.clientX - start.x), h: Math.abs(now.clientY - start.y) }
      if (!marquee.value && box.w + box.h < 6) return
      marquee.value = box
      const inside = [...(board.value?.querySelectorAll<SVGElement>('[data-pos]') ?? [])]
        .filter((key) => {
          const r = key.getBoundingClientRect()
          return r.left < box.x + box.w && r.right > box.x && r.top < box.y + box.h && r.bottom > box.y
        })
        .map((key) => Number(key.dataset.pos))
      selection.value = [...new Set([...kept, ...inside])]
    }
    window.addEventListener('pointermove', move)
    window.addEventListener(
      'pointerup',
      () => {
        window.removeEventListener('pointermove', move)
        // A plain click beside the keys lets go of the selection.
        if (!marquee.value && !event.shiftKey) selection.value = []
        marquee.value = undefined
      },
      { once: true },
    )
  }

  return { marquee, bandDown }
}
