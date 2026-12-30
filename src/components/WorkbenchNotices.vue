<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
type NoticeAction = { label: string; run: () => boolean | Promise<boolean> };
const props = defineProps<{
  sources: {
    key: string;
    text: string | null | undefined;
    severity: "info" | "error";
    /** A new failure can have the same message as the previous one. */
    occurrence?: object | null;
    action?: NoticeAction;
  }[];
}>();
const items = ref<
  {
    id: number;
    source: string;
    text: string;
    severity: "info" | "error";
    action?: NoticeAction;
  }[]
>([]);
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const leaving = ref(0);
let next = 0;
function dismiss(id: number) {
  items.value = items.value.filter((item) => item.id !== id);
  clearTimeout(timers.get(id));
  timers.delete(id);
}
async function runAction(id: number, action: NoticeAction) {
  if (await action.run()) dismiss(id);
}
watch(
  () => props.sources,
  (sources, before) => {
    for (const item of items.value) {
      if (
        item.severity === "error" &&
        !sources.some(
          (source) =>
            source.key === item.source &&
            source.severity === "error" &&
            source.text,
        )
      )
        dismiss(item.id);
    }
    for (const { key, text, severity, occurrence, action } of sources) {
      const previous = before?.find((source) => source.key === key);
      if (
        !text ||
        (previous?.text === text &&
          previous.severity === severity &&
          previous.occurrence === occurrence)
      )
        continue;
      const id = ++next;
      const item = { id, source: key, text, severity, action };
      const index =
        severity === "error"
          ? items.value.findIndex(
              (item) => item.source === key && item.severity === "error",
            )
          : -1;
      if (index === -1) items.value.push(item);
      else items.value[index] = item;
      if (severity === "info")
        timers.set(
          id,
          setTimeout(() => dismiss(id), 7000),
        );
    }
  },
  { immediate: true },
);
onBeforeUnmount(() => timers.forEach(clearTimeout));
</script>
<template>
  <aside
    v-show="items.length > 0 || leaving > 0"
    class="workbench-notices"
    aria-label="Notifications"
  >
    <TransitionGroup
      name="notice"
      @before-leave="leaving++"
      @after-leave="leaving = Math.max(0, leaving - 1)"
      @leave-cancelled="leaving = Math.max(0, leaving - 1)"
    >
      <div
        v-for="item in items"
        :key="item.severity === 'error' ? item.source : item.id"
        :class="['workbench-notice', item.severity]"
        :role="item.severity === 'info' ? 'status' : undefined"
      >
        <span
          :key="item.id"
          :role="item.severity === 'error' ? 'alert' : undefined"
          >{{ item.text }}</span
        >
        <button
          v-if="item.action"
          class="secondary-button"
          @click="runAction(item.id, item.action)"
        >
          {{ item.action.label }}
        </button>
        <button
          class="icon-button"
          aria-label="Dismiss notification"
          @click="dismiss(item.id)"
        >
          ×
        </button>
      </div>
    </TransitionGroup>
  </aside>
</template>
<style scoped>
.workbench-notices {
  position: fixed;
  right: 12px;
  bottom: 38px;
  max-width: min(420px, calc(100% - 24px));
  max-height: 50%;
  overflow: auto;
  z-index: 20;
  display: grid;
  gap: 6px;
}
.workbench-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  background: var(--surface);
  color: var(--text);
  border: 1px solid var(--border);
  border-left: 3px solid var(--accent);
  box-shadow: var(--menu-shadow);
  border-radius: 6px;
  padding: 6px 10px;
  overflow-wrap: anywhere;
}
.workbench-notice.error {
  border-left-color: var(--error-text);
}
.workbench-notice button {
  flex: none;
}
.notice-enter-active,
.notice-leave-active {
  transition:
    opacity var(--motion-normal) var(--motion-ease),
    transform var(--motion-normal) var(--motion-ease);
}
.notice-enter-from,
.notice-leave-to {
  opacity: 0;
  transform: translateY(6px);
}
</style>
