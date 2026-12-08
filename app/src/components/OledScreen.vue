<script setup lang="ts">
// The pixels of an OLED display as someone looking at it reads them. The
// firmware's frame is the panel's own rows (display.ts); a display mounted
// upright is drawn a quarter turn round on the panel, so it is turned back
// here and its text reads upright. Turning upside down is the chip's part and
// never reaches the frame.
import { computed } from 'vue'

const props = withDefaults(
  defineProps<{
    /** The panel's pixels, `rows[y][x]`, 128 across. */
    rows: boolean[][]
    /** Drawn upright (DisplayLook `portrait`). */
    portrait?: boolean
    /** How bright lit pixels are, 0 to 255. */
    brightness?: number
  }>(),
  { portrait: false, brightness: 0x8f },
)

/** The pixels the right way up: upright, the column's top is the panel's right-hand end. */
const shown = computed(() => {
  const rows = props.rows
  if (!props.portrait || !rows.length) return rows
  const across = rows[0].length
  return [...Array(across).keys()].map((y) => rows.map((row) => row[across - 1 - y]))
})
const width = computed(() => shown.value[0]?.length ?? 128)
const height = computed(() => shown.value.length || 32)

/** The lit pixels as one path of 1-by-1 squares, a run of lit pixels in a row being one rectangle. */
const lit = computed(() =>
  shown.value
    .flatMap((row, y) => {
      const runs: string[] = []
      for (let x = 0; x < row.length; x++) {
        if (!row[x]) continue
        const start = x
        while (row[x + 1]) x++
        runs.push(`M${start} ${y}h${x - start + 1}v1h-${x - start + 1}z`)
      }
      return runs
    })
    .join(''),
)
</script>

<template>
  <svg class="oled" :class="{ portrait }" :viewBox="`0 0 ${width} ${height}`" :style="{ aspectRatio: `${width} / ${height}` }" shape-rendering="crispEdges" role="img">
    <rect :width="width" :height="height" class="glass" />
    <path :d="lit" class="pixel" :style="{ opacity: 0.35 + 0.65 * (brightness / 255) }" />
  </svg>
</template>

<style scoped>
.oled {
  height: auto;
  border-radius: 4px;
  border: 6px solid #111;
  background: #000;
}

.glass {
  fill: #000;
}

.pixel {
  fill: #9fe6ff;
}
</style>
