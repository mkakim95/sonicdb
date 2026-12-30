<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";
const props = defineProps<{
  label: string;
  axis: "x" | "y";
  value: number;
  min: number;
  max: number;
  reverse?: boolean;
  defaultValue?: number;
}>();
const emit = defineEmits<{ change: [number] }>();
const dragging = ref(false);
let cleanup: (() => void) | undefined;
function update(value: number) {
  emit("change", Math.max(props.min, Math.min(props.max, value)));
}
function start(event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  const origin = props.axis === "x" ? event.clientX : event.clientY;
  const initial = props.value;
  const el = event.currentTarget as HTMLElement;
  const scale =
    (props.axis === "x"
      ? el.getBoundingClientRect().height / el.offsetHeight
      : el.getBoundingClientRect().width / el.offsetWidth) || 1;
  const axisClass = props.axis === "x" ? "resizing-x" : "resizing-y";
  const pointerId = event.pointerId;
  let frame = 0;
  let pending: number | undefined;
  const flush = () => {
    frame = 0;
    if (pending === undefined) return;
    const next = pending;
    pending = undefined;
    update(next);
  };
  const move = (e: PointerEvent) => {
    pending =
      initial +
      (((props.axis === "x" ? e.clientX : e.clientY) - origin) / scale) *
        (props.reverse ? -1 : 1);
    if (!frame) frame = requestAnimationFrame(flush);
  };
  cleanup?.();
  dragging.value = true;
  try {
    el.setPointerCapture?.(pointerId);
  } catch {
    // Synthetic pointer events without an active pointer id cannot be captured.
  }
  cleanup = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    pending = undefined;
    dragging.value = false;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    window.removeEventListener("blur", end);
    if (el.hasPointerCapture?.(pointerId)) {
      try {
        el.releasePointerCapture(pointerId);
      } catch {
        // Ignore if capture was already released.
      }
    }
    document.body.classList.remove("resizing", axisClass);
  };
  const end = () => {
    if (frame) cancelAnimationFrame(frame);
    flush();
    cleanup?.();
    cleanup = undefined;
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  window.addEventListener("blur", end);
  document.body.classList.add("resizing", axisClass);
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
    :class="['resize-handle', axis, { dragging }]"
    @pointerdown="start"
    @keydown="key"
    @dblclick="defaultValue !== undefined && update(defaultValue)"
  />
</template>
