<script setup lang="ts">
// The cable between two halves, found without asking.
import SplitPicture from '../../components/SplitPicture.vue'
import { pinLabel } from '../../lib/boards'
import { useWizard } from './useWizard'

const { session, board, cableOf, cable } = useWizard()
</script>

<template>
  <section class="setup-fill" data-test="split-searching">
    <div class="setup-stage">
      <Transition name="words" mode="out-in">
        <div :key="String(cable.state === 'found')" class="words">
          <h1>{{ cable.state === 'found' ? 'Found the cable.' : 'Finding the cable between the halves.' }}</h1>
          <p class="muted lead">
            <template v-if="cable.state === 'found' && cableOf(session)">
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
        :boards="[{ label: 'first board', state: 'ready' }, { label: 'second board', state: 'ready' }]"
        :cable="cable.state === 'found' ? 'found' : 'searching'"
        :progress="cable.progress"
      />
      <div class="below" />
    </div>
  </section>
</template>

<style scoped src="./wizard.css"></style>
