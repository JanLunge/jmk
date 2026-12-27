// Where each light of the chain sits: placing them one by one, picking one
// in the picture, and dragging them about.
import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import { attempt, toast } from '../lib/app'
import { movedLight, placedAt } from '../lib/lighting'
import type { Led, LightingConfig } from '../lib/protocol'
import { UNDERGLOW } from '../lib/protocol'
import { setLighting, type Session } from '../lib/session'

export function useLightPlacing(options: {
  session: () => Session
  /** The halves whose pressed keys count, see `held`. */
  sharing: Ref<Session[]>
  /** The light whose indicators are being given a new place; placing stops for it. */
  picking: Ref<number | undefined>
  /** A key pressed on the keyboard itself while placing or picking. */
  keyDown: (pos: number) => void
}) {
  const { session, sharing, picking } = options

  /**
   * Where the lights go while they are placed one by one: kept here and sent to
   * the keyboard once placing ends. Each sent change would be saved, and a save
   * holds a keyboard up for a second or more, too long to type through them.
   */
  const draft = ref<Led[]>()
  const lighting = computed(() => (draft.value ? { ...session().settings.lighting, leds: draft.value } : session().settings.lighting))
  const change = (patch: Partial<LightingConfig>) => {
    const next = { ...lighting.value, ...patch }
    draft.value = undefined
    return attempt(() => setLighting(session(), next))
  }
  const keyLights = computed(() => lighting.value.leds.filter((led) => led.key !== UNDERGLOW).length)

  /** The light being placed: it alone is lit on the keyboard. */
  const finding = ref<number>()
  const asUnderglow = ref(false)

  /** Have the keyboard light whichever light is being placed now. */
  let lit: number | null | undefined
  let showing = false
  async function showFinding() {
    if (showing) return
    showing = true
    // Clicks can come faster than the keyboard answers; catch up to the newest.
    while (lit !== (finding.value ?? null)) {
      const want = finding.value ?? null
      if (!(await attempt(() => session().client.identifyLed(want).then(() => true)))) break
      lit = want
    }
    showing = false
  }

  /** Placing one light that was clicked in the picture, not all of them in turn. */
  const single = ref(false)
  function find(index: number | undefined) {
    single.value = false
    if (index !== undefined) picking.value = undefined
    finding.value = index !== undefined && index < lighting.value.leds.length ? index : undefined
    return showFinding()
  }

  async function placeAt(pos: number) {
    const index = finding.value
    if (index === undefined) return
    const leds = placedAt(session().settings.layout, lighting.value.leds, index, pos, asUnderglow.value)
    // Move on before talking to the keyboard, so a quick second click places the next light.
    finding.value = !single.value && index + 1 < leds.length ? index + 1 : undefined
    if (finding.value === undefined && !single.value) toast('All lights placed')
    single.value = false
    draft.value = leds
    await showFinding()
  }
  // Placing is over: what was placed goes to the keyboard in one.
  watch(finding, (now) => {
    if (now === undefined && draft.value) change({})
  })

  /** A light clicked in the picture: it is lit on the keyboard, and the next key clicked is where it sits. Clicked again, it is let go. */
  async function selectLight(index: number) {
    if (finding.value === index) return find(undefined)
    const showing = find(index)
    asUnderglow.value = lighting.value.leds[index]?.key === UNDERGLOW && keyLights.value === 0
    single.value = true
    return showing
  }

  /**
   * A light dragged in the picture. Onto a key it sits under that key, and a
   * light that was there takes its old place; anywhere else it is underglow.
   */
  function moveLight(index: number, to: { pos?: number; x: number; y: number }) {
    const leds = movedLight(session().settings.layout, lighting.value.leds, index, to)
    if (!leds) return
    if (finding.value !== undefined) find(undefined)
    return change({ leds })
  }

  /**
   * A key pressed on the keyboard itself counts as that key clicked in the
   * picture, while a light is being placed or picked. Either half of a split
   * may report it.
   */
  const held = computed(() => new Set(sharing.value.flatMap((each) => [...each.pressed])))
  watch(held, (now, before) => {
    if (finding.value === undefined && picking.value === undefined) return
    const pos = [...now].find((each) => !before.has(each))
    if (pos !== undefined) options.keyDown(pos)
  })

  onBeforeUnmount(() => {
    if (draft.value) change({})
    if (finding.value !== undefined) session().client.identifyLed(null).catch(() => {})
  })

  return { lighting, change, keyLights, finding, asUnderglow, find, placeAt, selectLight, moveLight }
}
