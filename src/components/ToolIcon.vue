<script setup lang="ts">
import { toolIconPaths, type ToolIconName } from "./toolIcons";

defineProps<{ name: ToolIconName }>();
</script>
<template>
  <svg
    class="tool-icon"
    aria-hidden="true"
    width="15"
    height="15"
    viewBox="0 0 24 24"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    fill="none"
  >
    <path :d="toolIconPaths[name]" />
  </svg>
</template>
