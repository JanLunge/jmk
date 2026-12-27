// Typing on the computer's own keyboard fills in the keymap: the key typed
// goes on the selected key, and the selection moves on to the next one.
import { onBeforeUnmount, onMounted, ref, watch, type Ref, type WritableComputedRef } from 'vue'
import { app, attempt } from '../lib/app'
import { isModifierUsage, usageForCode } from '../lib/keycodes'
import { nextKey as nextKeyIn, typedKey, typedOn, type Knob } from '../lib/keymap'
import type { Action, Basic } from '../lib/protocol'
import { recordingKeys } from '../lib/recording'
import { setActions, type Session } from '../lib/session'

const TYPING_KEY = 'jmk.keymap.typing'
/** A JMK keyboard reported a key change this recently, so what was typed came from it. */
const OWN_KEY_MS = 350

function typedByJmkKeyboard(): boolean {
  const now = performance.now()
  return app.sessions.some((s) => (s.transport.kind === 'usb' || s.transport.kind === 'bluetooth') && !s.closed && (s.pressed.size > 0 || now - s.lastKeyAt < OWN_KEY_MS))
}

export function useTypeToAssign(options: {
  session: () => Session
  layer: Ref<number>
  /** The keys being edited; the last one is `selected`. */
  selection: Ref<number[]>
  selected: WritableComputedRef<number | undefined>
  view: Ref<'edit' | 'layout' | 'all'>
  lettersOpen: Ref<boolean>
  knobs: Ref<Knob[]>
}) {
  const { session, layer, selection, selected, view, lettersOpen, knobs } = options

  // Off unless asked for: a key press meant for something else must not change the keymap.
  const typing = ref(localStorage.getItem(TYPING_KEY) === 'on')
  watch(typing, (on) => localStorage.setItem(TYPING_KEY, on ? 'on' : 'off'))

  const nextKey = (pos: number) => nextKeyIn(session().settings.layout, knobs.value, pos)

  /** Put a typed key on the selected key and move on to the next one. With several selected it goes on all of them, and they stay selected. */
  function assignTyped(basic: Basic) {
    const keys = [...selection.value]
    const pos = selected.value
    if (pos === undefined || typedByJmkKeyboard()) return
    const onLayer = layer.value
    const typed = keys.flatMap((key) => {
      const before = session().settings.layers[onLayer]?.[key]
      if (before === undefined) return []
      // The tap half of a hold-tap is the key; its hold half stays.
      const action: Action = typedOn(before, basic)
      return [{ key, action }]
    })
    if (!typed.length) return
    if (keys.length === 1) selected.value = nextKey(pos)
    // The keyboard's own report can arrive a moment after what it typed.
    setTimeout(() => {
      if (typedByJmkKeyboard()) {
        if (keys.length === 1 && selected.value === nextKey(pos)) selected.value = pos
        return
      }
      attempt(() => setActions(session(), onLayer, typed.map(({ key, action }): [number, Action] => [key, action])))
    }, 60)
  }

  /** A modifier held on its own; it becomes a key when released untouched. */
  let loneModifier: number | undefined

  function wantsTyping(event: KeyboardEvent): number | undefined {
    if (view.value !== 'edit' || !typing.value || recordingKeys.value || lettersOpen.value || selected.value === undefined) return undefined
    const target = event.target as HTMLElement | null
    if (target?.closest?.('input, textarea, select, [contenteditable]')) return undefined
    return usageForCode(event.code)
  }

  function onKeydown(event: KeyboardEvent) {
    const usage = wantsTyping(event)
    if (usage === undefined) return
    // Cmd/Win shortcuts belong to the app and the system, and so do undo and
    // redo with Ctrl. The modifier held for them is not a key being typed.
    const undoKey = event.ctrlKey && (event.code === 'KeyZ' || event.code === 'KeyY')
    if ((event.metaKey || undoKey) && !isModifierUsage(usage)) {
      loneModifier = undefined
      return
    }
    event.preventDefault()
    if (event.repeat) return
    if (isModifierUsage(usage)) {
      loneModifier = usage
      return
    }
    loneModifier = undefined
    assignTyped(typedKey(event, usage))
  }

  function onKeyup(event: KeyboardEvent) {
    const usage = wantsTyping(event)
    if (usage === undefined || usage !== loneModifier) return
    loneModifier = undefined
    assignTyped({ Key: usage })
  }

  onMounted(() => {
    window.addEventListener('keydown', onKeydown, true)
    window.addEventListener('keyup', onKeyup, true)
  })
  onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown, true)
    window.removeEventListener('keyup', onKeyup, true)
  })

  return { typing }
}
