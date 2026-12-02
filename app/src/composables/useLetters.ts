// The whole block of letters at once: where its rows are is remembered, so
// another arrangement is a matter of picking it.
import { computed, ref, type Ref } from 'vue'
import { attempt, toast } from '../lib/app'
import { letterOn, wantsLetters as lettersWanted } from '../lib/keymap'
import { ALPHAS, guessAlphas, letterActions } from '../lib/starter'
import { knobPositions, setAction, setLetterRows, type Session } from '../lib/session'

export function useLetters(options: { session: () => Session; layer: Ref<number> }) {
  const { session, layer } = options

  const lettersOpen = ref(false)
  const letterRowsDraft = ref<number[][]>([[], [], []])
  const alphasDraft = ref(ALPHAS[0].id)
  function openLetters() {
    letterRowsDraft.value = [0, 1, 2].map((row) => [...(session().letterRows[row] ?? [])])
    alphasDraft.value = guessAlphas(session().layers[layer.value], letterRowsDraft.value).id
    lettersOpen.value = true
  }
  async function applyLetters() {
    const rows = letterRowsDraft.value
    const alphas = ALPHAS.find((a) => a.id === alphasDraft.value) ?? ALPHAS[0]
    const onLayer = layer.value
    lettersOpen.value = false
    const done = await attempt(async () => {
      // The keyboard remembers the three letter rows; the number row is only filled in.
      await setLetterRows(session(), rows.slice(0, 3))
      for (const [pos, action] of letterActions(rows, alphas)) {
        const before = session().layers[onLayer]?.[pos]
        if (before === undefined) continue
        // What a key does when held stays; only the letter it types changes.
        const next = letterOn(before, action)
        if (JSON.stringify(next) !== JSON.stringify(before)) await setAction(session(), onLayer, pos, next)
      }
      return true
    })
    if (done) toast(`${alphas.name} is on layer ${onLayer}`)
  }

  /**
   * A keyboard big enough for the alphabet that types no letter yet: point at
   * the quick way to place them. A macro pad has no use for it.
   */
  const wantsLetters = computed(() => lettersWanted(session().layout, knobPositions(session()), session().layers))

  return { lettersOpen, letterRowsDraft, alphasDraft, openLetters, applyLetters, wantsLetters }
}
