// The open layer's options: its colour and the layers that turn it on
// together. They float over the page, under the layer's button.
import { computed, onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import { attempt } from '../lib/app'
import { setLayerColor, setLayerWith, type Session } from '../lib/session'

export function useLayerOptions(options: {
  session: () => Session
  layer: Ref<number>
  view: Ref<'edit' | 'layout' | 'all'>
  /** The options' element, for telling a click on them from one elsewhere. */
  pop: Ref<HTMLElement | undefined>
}) {
  const { session, layer, view, pop } = options

  const coloring = ref(false)
  async function pickColor(number: number) {
    coloring.value = false
    await attempt(() => setLayerColor(session(), layer.value, number))
  }
  /** The layers that turn the open one on while they are on together, one bit each. */
  const joined = computed(() => session().settings.layersWith[layer.value] ?? 0)
  const toggleJoined = (other: number) => attempt(() => setLayerWith(session(), layer.value, joined.value ^ (1 << other)))
  /** Where the open layer's options hang: under its button, within the row of layers. */
  const popAt = ref({ left: 0, top: 0 })
  function openLayer(index: number, event?: MouseEvent) {
    // A second click on the open layer offers its colours and what turns it on.
    coloring.value = view.value === 'edit' && layer.value === index && !coloring.value
    const button = event?.currentTarget as HTMLElement | undefined
    if (coloring.value && button) popAt.value = { left: button.offsetLeft, top: button.offsetTop + button.offsetHeight + 8 }
    layer.value = index
    if (view.value === 'all') view.value = 'edit'
  }
  // The options float over the page, so a click anywhere else, or Escape, puts them away.
  function closeOptions(event: Event) {
    if (!coloring.value) return
    if (event instanceof KeyboardEvent) {
      if (event.key === 'Escape') coloring.value = false
      return
    }
    const target = event.target as HTMLElement
    if (!pop.value?.contains(target) && !target.closest('.layer')) coloring.value = false
  }
  onMounted(() => {
    window.addEventListener('pointerdown', closeOptions, true)
    window.addEventListener('keydown', closeOptions, true)
  })
  onBeforeUnmount(() => {
    window.removeEventListener('pointerdown', closeOptions, true)
    window.removeEventListener('keydown', closeOptions, true)
  })

  return { coloring, pickColor, joined, toggleJoined, popAt, openLayer }
}
