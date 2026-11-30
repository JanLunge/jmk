<script setup lang="ts">
// Letters: where the three letter rows are.
import LetterRows from '../../components/LetterRows.vue'
import { useWizard } from './useWizard'

const { drafted, alphasId, letterRows } = useWizard()
</script>

<template>
  <section class="page centre">
    <h1>Where do the letters go?</h1>
    <p class="muted lead">Show where the three rows of letters are, and pick the arrangement that goes on them.</p>
    <LetterRows v-if="drafted" v-model:rows="letterRows" v-model:alphas="alphasId" :layout="drafted.layout" :keys="drafted.keys" />
  </section>
</template>

<style scoped src="./wizard.css"></style>
