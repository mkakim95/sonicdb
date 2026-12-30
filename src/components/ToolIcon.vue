<script setup lang="ts">
const paths = {
  key: "M11 10a6 6 0 1 1 4 4l-3 3H9v3H6v2H2v-3ZM17 7h.5",
  find: "M16 16L21 21M18 10.5A7.5 7.5 0 1 1 3 10.5A7.5 7.5 0 1 1 18 10.5",
  filter: "M3 5h18L14 13v5l-4 2v-7Z",
  columns: "M3 4h18v16H3ZM9 4v16M15 4v16",
  inspector: "M3 4h18v16H3ZM15 4v16",
  row: "M3 4h18v16H3ZM3 9h18M3 15h18",
  add: "M4 12h16M12 4v16",
  upload: "M12 15V3M7 8l5-5 5 5M4 14v6h16v-6",
  expand: "M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6",
  restore: "M3 9h6V3M15 3v6h6M21 15h-6v6M9 21v-6H3",
  pin: "M8 3h8l-1 8 4 4H5l4-4zM12 15v6",
  disconnect: "M12 2v9M6 5a9 9 0 1 0 12 0",
  sidebar: "M3 4h18v16H3ZM9 4v16",
  commands: "M4 6l6 6-6 6M12 18h8",
};
defineProps<{ name: keyof typeof paths }>();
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
    <path :d="paths[name]" />
  </svg>
</template>
