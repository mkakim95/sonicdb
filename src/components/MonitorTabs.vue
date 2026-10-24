<script setup lang="ts">
const props = defineProps<{
  label: string;
  selected: string;
  options: { id: string; label: string }[];
}>();
const emit = defineEmits<{ change: [id: string] }>();
function navigate(event: KeyboardEvent) {
  const index = props.options.findIndex((item) => item.id === props.selected);
  const count = props.options.length;
  const next =
    event.key === "ArrowRight"
      ? (index + 1) % count
      : event.key === "ArrowLeft"
        ? (index + count - 1) % count
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? count - 1
            : -1;
  if (next < 0) return;
  event.preventDefault();
  emit("change", props.options[next]!.id);
  (event.currentTarget as HTMLElement)
    .querySelectorAll<HTMLButtonElement>("button")
    [next]?.focus();
}
</script>
<template>
  <div
    class="monitor-tabs"
    role="tablist"
    :aria-label="label"
    @keydown="navigate"
  >
    <button
      v-for="option in options"
      :key="option.id"
      type="button"
      role="tab"
      :aria-selected="selected === option.id"
      :tabindex="selected === option.id ? 0 : -1"
      @click="emit('change', option.id)"
    >
      {{ option.label }}
    </button>
  </div>
</template>
