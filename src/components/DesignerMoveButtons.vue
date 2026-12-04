<script setup lang="ts">
defineProps<{ label: string; index: number; length: number }>();
const emit = defineEmits<{ move: [direction: -1 | 1] }>();
</script>
<template>
  <button
    :disabled="index === 0"
    :aria-label="`Move ${label} up`"
    @click="emit('move', -1)"
  >
    ↑
  </button>
  <button
    :disabled="index === length - 1"
    :aria-label="`Move ${label} down`"
    @click="emit('move', 1)"
  >
    ↓
  </button>
</template>
