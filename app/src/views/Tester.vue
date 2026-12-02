<script setup lang="ts">
// The typing test for any keyboard, also one that is not open in POG: it only
// needs the keys to reach this computer, as they do over Bluetooth.
import { reactive } from 'vue'
import { newTryout } from '../lib/tryout'
import TypingTest from './TypingTest.vue'

const tryout = reactive({ ...newTryout(), expanded: true })
</script>

<template>
  <div class="tester" data-test="tester">
    <TypingTest :tryout="tryout" :virtual="false" />
  </div>
</template>

<style scoped>
.tester {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
</style>
