<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import {
  getDiagnostics,
  totalAttributedBytes,
  type DiagnosticSnapshot,
} from "../platform/desktop";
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
          <dt>
            Helper processes ({{ snapshot.helperProcesses?.length ?? "—" }})
          </dt>
          <dd>{{ mib(snapshot.helperRssBytes) }}</dd>
        </div>
        <div>
          <dt>Whole application RSS</dt>
          <dd>
            {{
              mib(
                totalAttributedBytes(
                  snapshot.mainRssBytes,
                  snapshot.helperRssBytes,
                ),
              )
            }}
          </dd>
        </div>
        <div>
          <dt>Whole application footprint</dt>
          <dd>
            {{
              mib(
                totalAttributedBytes(
                  snapshot.mainFootprintBytes,
                  snapshot.helperFootprintBytes,
                ),
              )
            }}
          </dd>
        </div>
        <div>
          <dt>Open SQL tabs</dt>
          <dd>{{ tabCount }}</dd>
        </div>
      </dl>
      <ul v-if="snapshot.helperProcesses?.length" class="helpers">
        <li v-for="helper in snapshot.helperProcesses" :key="helper.pid">
          {{ helper.name }} — {{ mib(helper.rssBytes) }} RSS,
          {{ mib(helper.footprintBytes) }} footprint
        </li>
      </ul>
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
