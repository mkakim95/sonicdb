<script setup lang="ts">
defineProps<{ title: string; detail: string; expanded?: boolean }>();
</script>

<template>
  <details
    class="connection-wide connection-section connection-disclosure"
    :open="expanded"
  >
    <summary>
      <span>{{ title }}</span
      ><small>{{ detail }}</small>
    </summary>
    <div class="connection-section-fields"><slot /></div>
  </details>
</template>
