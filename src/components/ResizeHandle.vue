<script setup lang="ts">
import { onBeforeUnmount } from "vue";
const props = defineProps<{
  label: string;
  axis: "x" | "y";
  value: number;
  min: number;
  max: number;
  reverse?: boolean;
}>();
const emit = defineEmits<{ change: [number] }>();
let cleanup: (() => void) | undefined;
function update(value: number) {
  emit("change", Math.max(props.min, Math.min(props.max, value)));
}
function start(event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  const origin = props.axis === "x" ? event.clientX : event.clientY;
  const initial = props.value;
  const move = (e: PointerEvent) =>
    update(
      initial +
        ((props.axis === "x" ? e.clientX : e.clientY) - origin) *
          (props.reverse ? -1 : 1),
    );
  cleanup?.();
  cleanup = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    document.body.classList.remove("resizing");
  };
  const end = () => {
    cleanup?.();
    cleanup = undefined;
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  document.body.classList.add("resizing");
}
function key(event: KeyboardEvent) {
  const positive = props.axis === "x" ? "ArrowRight" : "ArrowDown";
  const negative = props.axis === "x" ? "ArrowLeft" : "ArrowUp";
  if (event.key !== positive && event.key !== negative) return;
  event.preventDefault();
  update(
    props.value +
      (event.key === positive ? 16 : -16) * (props.reverse ? -1 : 1),
  );
}
onBeforeUnmount(() => cleanup?.());
</script>
<template>
  <div
    role="separator"
    tabindex="0"
    :aria-label="label"
    :aria-orientation="axis === 'x' ? 'vertical' : 'horizontal'"
    :aria-valuenow="Math.round(value)"
    :aria-valuemin="min"
    :aria-valuemax="max"
    :class="['resize-handle', axis]"
    @pointerdown="start"
    @keydown="key"
  />
</template>
