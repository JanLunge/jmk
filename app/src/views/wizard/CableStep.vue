<script setup lang="ts">
// How two halves reach each other, found without asking: a cable, or their radios.
import SplitPicture from '../../components/SplitPicture.vue'
import { pinLabel } from '../../lib/boards'
import { useWizard } from './wizardContext'

const { session, other, board, cableOf, cable, wireless, heard } = useWizard()
/** What each half says about the radio, under its picture. */
const said = (id?: string) => (!wireless.value || !id ? undefined : heard[id] ? 'hears the other half' : 'calling the other half…')
</script>

<template>
  <section class="setup-fill" data-test="split-searching">
    <div class="setup-stage">
      <Transition name="words" mode="out-in">
        <div :key="String(cable.state === 'found')" class="words">
          <h1 v-if="wireless" data-test="radio-heading">{{ cable.state === 'found' ? 'The halves found each other.' : 'Joining the halves by Bluetooth.' }}</h1>
          <h1 v-else>{{ cable.state === 'found' ? 'Found the cable.' : 'Finding the cable between the halves.' }}</h1>
          <p class="muted lead">
            <template v-if="wireless">
              {{ cable.state === 'found' ? 'Each half hears the other, and both remember it. No cable needed.' : 'Each half is calling the other over its radio. Keep them close; nothing else to do.' }}
            </template>
            <template v-else-if="cable.state === 'found' && cableOf(session)">
              <template v-if="cableOf(session)!.tx === cableOf(session)!.rx">
                It has one data wire, on {{ pinLabel(board, cableOf(session)!.tx) }}. The halves take turns on it.
              </template>
              <template v-else>
                It is on {{ pinLabel(board, cableOf(session)!.tx) }} and {{ pinLabel(board, cableOf(session)!.rx) }}. You never need to know that.
              </template>
            </template>
            <template v-else>Working out how the halves talk to each other. Nothing to do.</template>
          </p>
        </div>
      </Transition>
      <SplitPicture
        :boards="[{ label: 'first board', state: 'ready', note: said(session.id) }, { label: 'second board', state: 'ready', note: said(other?.id) }]"
        :cable="cable.state === 'found' ? 'found' : 'searching'"
        :progress="cable.progress"
        :radio="wireless"
      />
      <div class="below" />
    </div>
  </section>
</template>

<style scoped src="./wizard.css"></style>
