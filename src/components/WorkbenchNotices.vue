<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
type NoticeAction = { label: string; run: () => boolean | Promise<boolean> };
const props = defineProps<{
  sources: {
    key: string;
    text: string | null | undefined;
    severity: "info" | "error";
    action?: NoticeAction;
  }[];
}>();
const items = ref<
  {
    id: number;
    text: string;
    severity: "info" | "error";
    action?: NoticeAction;
  }[]
>([]);
const timers = new Map<number, ReturnType<typeof setTimeout>>();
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
    for (const { key, text, severity, action } of sources) {
      if (!text || before?.find((s) => s.key === key)?.text === text) continue;
      const id = ++next;
      items.value.push({ id, text, severity, action });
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
    v-if="items.length"
    class="workbench-notices"
    aria-label="Notifications"
  >
    <div
      v-for="item in items"
      :key="item.id"
      :class="['workbench-notice', item.severity]"
      :role="item.severity === 'error' ? 'alert' : 'status'"
    >
      <span>{{ item.text }}</span>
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
</style>
