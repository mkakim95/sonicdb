<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { getDiagnostics, type DiagnosticSnapshot } from "../platform/desktop";
const props = defineProps<{ tabCount: number }>();
const snapshot = ref<DiagnosticSnapshot | null>(null);
const error = ref("");
let stopped = false;
let timer: ReturnType<typeof setTimeout> | undefined;
const mib = (value: number | null) =>
  value === null ? "Unavailable" : `${(value / 1048576).toFixed(1)} MiB`;
async function refresh() {
  try {
    snapshot.value = await getDiagnostics(props.tabCount);
    error.value = "";
  } catch (cause) {
    snapshot.value = null;
    error.value = String(cause);
  }
  if (!stopped) timer = setTimeout(refresh, 1500);
}
onMounted(refresh);
onBeforeUnmount(() => {
  stopped = true;
  clearTimeout(timer);
});
</script>
<template>
  <aside class="diagnostics" aria-label="Development diagnostics">
    <strong>Development diagnostics</strong>
    <template v-if="snapshot">
      <dl>
        <div>
          <dt>Window shown</dt>
          <dd>{{ snapshot.windowShownMs?.toFixed(1) ?? "—" }} ms</dd>
        </div>
        <div>
          <dt>Editor ready</dt>
          <dd>{{ snapshot.editorReadyMs?.toFixed(1) ?? "—" }} ms</dd>
        </div>
        <div>
          <dt>Main process RSS</dt>
          <dd>{{ mib(snapshot.mainRssBytes) }}</dd>
        </div>
        <div>
          <dt>Related WebView RSS</dt>
          <dd>{{ mib(snapshot.webviewRssBytes) }}</dd>
        </div>
        <div>
          <dt>Open SQL tabs</dt>
          <dd>{{ tabCount }}</dd>
        </div>
      </dl>
      <p>{{ snapshot.memoryNote }}</p>
      <p>
        Timings start at native entry. See the benchmark report for
        process-launch measurements.
      </p>
    </template>
    <p v-else>
      {{ error || "Native metrics are available in the desktop app." }}
    </p>
  </aside>
</template>
