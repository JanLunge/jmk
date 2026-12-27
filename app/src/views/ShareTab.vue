<script setup lang="ts">
// The keyboard as a file: save it, or set this keyboard up from one.
import { computed, ref } from 'vue'
import { attempt, partnerOf, toast } from '../lib/app'
import { chipFamily, chipLabel } from '../lib/boards'
import { positionCount as definitionPositions, type Definition } from '../lib/definition'
import { KEYBOARD_FILES, openKeyboardFiles, type OpenedKeyboard } from '../lib/import'
import { applyDefinition, exportDefinition, type Session } from '../lib/session'

const props = defineProps<{ session: Session }>()

const partner = computed(() => partnerOf(props.session))
const definition = () => exportDefinition(props.session, partner.value?.settings.hardware, partner.value?.settings.lighting)

// --- Files ---------------------------------------------------------------------
function download() {
  const data = definition()
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = `${data.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase() || 'keyboard'}.jmk.json`
  link.click()
  URL.revokeObjectURL(link.href)
}

// A file of this app, a pog.json from POG v1, or a QMK keyboard: its
// keyboard.json or info.json, keymap.c or keymap.json, and config.h, picked together.
const pending = ref<OpenedKeyboard>()
async function pickFile(event: Event) {
  const input = event.target as HTMLInputElement
  const files = [...(input.files ?? [])]
  input.value = ''
  if (!files.length) return
  try {
    pending.value = await openKeyboardFiles(files)
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), 'error')
  }
}
/** A file for another chip would put its pins on the wrong pads. */
const otherChip = computed(() => pending.value && chipFamily(pending.value.definition.mcu) !== chipFamily(props.session.info.mcu))

/** Set this board (and the other half, if open) up from a keyboard file. */
async function use(chosen: Definition) {
  const done = await attempt(async () => {
    await applyDefinition(props.session, chosen, 0)
    if (chosen.halves.length > 1 && partner.value) await applyDefinition(partner.value, chosen, 1)
    return true
  })
  pending.value = undefined
  if (done) toast(`Set up as ${chosen.name}`)
}
</script>

<template>
  <div class="share scroll">
    <div class="col left">
      <div class="card col">
        <h2>Keyboard file</h2>
        <p class="muted">
          Everything about this keyboard in one file: wiring, layout, keymap, macros and lights. Keep it as a backup:
          after the keyboard is flashed anew, “Restore from a keyboard file” in the setup puts it all back. Or give it to
          someone with the same build and they skip the setup.
        </p>
        <div class="row wrap">
          <button class="btn" data-test="export" @click="download">Save as file</button>
          <label class="btn">
            Open a file
            <input type="file" :accept="KEYBOARD_FILES" multiple hidden data-test="import" @change="pickFile" />
          </label>
        </div>
        <p class="muted small">
          It also brings a keyboard over from POG v1 (its pog.json), from QMK or from Vial: pick the keyboard.json or
          info.json together with the keymap (keymap.c, keymap.json, or the .vil Vial saves), and for a split the
          config.h that names the cable's pins.
        </p>
      </div>

    </div>

    <Transition name="fade">
      <div v-if="pending" class="overlay" @click.self="pending = undefined">
        <div class="card col dialog">
          <h2>Set this keyboard up as “{{ pending.definition.name }}”?</h2>
          <p class="muted">
            <template v-if="pending.source">From {{ pending.source }}: </template>
            {{ definitionPositions(pending.definition.halves) }} key positions{{ pending.definition.halves.length > 1 ? ' across two halves' : '' }},
            {{ pending.definition.keymap.layers.length }} layer{{ pending.definition.keymap.layers.length === 1 ? '' : 's' }}.
            This replaces the wiring, layout and keymap on the keyboard and saves.
          </p>
          <ul v-if="pending.notes.length" class="notes small" data-test="import-notes">
            <li v-for="note in pending.notes" :key="note">{{ note }}</li>
          </ul>
          <p v-if="otherChip" class="note warn">
            This file is for a {{ chipLabel(pending.definition.mcu) }} controller; this keyboard has a {{ chipLabel(session.info.mcu) }}.
          </p>
          <p v-else-if="pending.definition.halves.length > 1 && !partner" class="note warn">
            Only this half is connected. Connect the other half and apply the file there too.
          </p>
          <div class="row">
            <span class="grow" />
            <button class="btn ghost" @click="pending = undefined">Cancel</button>
            <button class="btn primary" data-test="apply-definition" :disabled="otherChip" @click="use(pending.definition)">Set up</button>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.share {
  display: grid;
  grid-template-columns: minmax(0, 640px);
  gap: 18px;
  padding: 18px 24px;
  align-items: start;
}

.left {
  gap: 18px;
}

.wrap {
  flex-wrap: wrap;
}

.small {
  font-size: 0.85rem;
}






.overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  display: grid;
  place-items: center;
  z-index: 40;
}

.dialog {
  width: min(480px, 90vw);
  box-shadow: var(--shadow);
}

.notes {
  margin: 0;
  padding-left: 18px;
  color: var(--muted);
  display: grid;
  gap: 4px;
}

@media (max-width: 900px) {
  .share {
    grid-template-columns: 1fr;
  }
}
</style>
