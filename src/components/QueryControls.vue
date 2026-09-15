<script setup lang="ts">
import { QUERY_HISTORY_VISIBLE } from "../features";
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import type { ConnectionProfile } from "../connections/types";
import type { QueryTab } from "../queries/sessions";
const props = defineProps<{
  session: QueryTab;
  profiles: ConnectionProfile[];
  desktop: boolean;
  hasSql: boolean;
}>();
const emit = defineEmits<{
  select: [id: string];
  run: [];
  cancel: [];
  disconnect: [];
  history: [];
}>();
const disconnectDialog = ref<HTMLDialogElement | null>(null);
const now = ref(Date.now());
// WebKit can cache missing inherited theme variables when a native select
// is created in a detached subtree. Insert it once the workbench is mounted.
const mounted = ref(false);
const warning = ref(60);
let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  mounted.value = true;
  const saved = Number(localStorage.getItem("transaction-warning-seconds"));
  if (saved > 0 && Number.isFinite(saved)) warning.value = saved;
  timer = setInterval(() => (now.value = Date.now()), 1000);
});
onBeforeUnmount(() => clearInterval(timer));
const duration = computed(() =>
  Math.max(
    0,
    Math.floor(
      (now.value -
        (props.session.snapshot?.transactionStartedAt ?? now.value)) /
        1000,
    ),
  ),
);
function saveWarning(event: Event) {
  const value = Number((event.target as HTMLInputElement).value);
  warning.value = Number.isFinite(value) && value >= 1 ? value : 60;
  localStorage.setItem("transaction-warning-seconds", String(warning.value));
}
// Connecting reservations carry no capabilities yet; their engine is a placeholder.
const established = computed(
  () => props.session.bound && !!props.session.snapshot?.capabilities.length,
);
const engine = computed(() =>
  established.value
    ? props.session.snapshot?.engine
    : (props.profiles.find((p) => p.id === props.session.profileId)?.engine ??
      props.session.snapshot?.engine),
);
const manualTransactions = computed(() =>
  established.value
    ? props.session.snapshot?.capabilities.includes("manualTransactions")
    : engine.value === "postgresql",
);
</script>
<template>
  <div class="editor-toolbar query-controls">
    <select
      v-if="mounted"
      aria-label="Query connection"
      :value="session.profileId"
      :disabled="!desktop || session.bound || session.closing"
      @change="emit('select', ($event.target as HTMLSelectElement).value)"
    >
      <option value="">Select connection</option>
      <option
        v-if="
          session.profileId && !profiles.some((p) => p.id === session.profileId)
        "
        :value="session.profileId"
      >
        Removed profile
      </option>
      <option v-for="profile in profiles" :key="profile.id" :value="profile.id">
        {{ profile.name }}
      </option>
    </select>
    <span class="dialect-label">{{
      engine === "postgresql"
        ? "PostgreSQL"
        : engine === "clickhouse"
          ? "ClickHouse"
          : "SQL"
    }}</span>
    <span role="status">{{
      session.closing
        ? "Disconnecting"
        : session.busy
          ? session.snapshot?.queryId === session.queryId
            ? session.snapshot.activity
            : session.cancelling
              ? "Cancelling"
              : "connecting"
          : session.snapshot?.connected
            ? "idle"
            : "Disconnected"
    }}</span>
    <div class="toolbar-right">
      <span v-if="!desktop" class="connection-hint"
        >Run queries in the desktop app</span
      >
      <button
        v-if="QUERY_HISTORY_VISIBLE"
        class="secondary-button"
        @click="emit('history')"
      >
        History
      </button>
      <button
        v-if="session.bound"
        class="secondary-button"
        :disabled="session.closing"
        @click="disconnectDialog?.showModal()"
      >
        Disconnect
      </button>
      <button
        v-if="session.busy"
        class="secondary-button"
        :disabled="session.cancelling || session.closing"
        @click="emit('cancel')"
      >
        Cancel query
      </button>
      <button
        class="run-button"
        aria-label="Run query"
        :disabled="
          !desktop ||
          !session.profileId ||
          !hasSql ||
          session.busy ||
          (session.bound && session.snapshot?.connected === false) ||
          session.closing
        "
        @click="emit('run')"
      >
        ▶ Run
      </button>
    </div>
  </div>
  <div v-if="session.bound" class="session-details">
    <span v-if="!session.busy && session.snapshot?.connected === false"
      >Session state was lost. Disconnect before running again.</span
    >
    <span>Disconnect to apply profile edits or choose another connection.</span>
    <template v-if="manualTransactions">
      <span
        :class="{
          'transaction-warning':
            session.snapshot?.transaction !== 'none' && duration >= warning,
        }"
        >Transaction: {{ session.snapshot?.transaction ?? "none"
        }}<template v-if="session.snapshot?.transactionStartedAt">
          · {{ duration }}s</template
        ></span
      >
      <label
        >Warn after
        <input
          aria-label="Transaction warning seconds"
          type="number"
          min="1"
          :value="warning"
          @change="saveWarning"
        />
        s</label
      >
    </template>
  </div>
  <p v-if="session.error" class="query-error" role="alert">
    {{ session.error }}
  </p>
  <dialog ref="disconnectDialog" class="discard-dialog">
    <h2>Disconnect this tab?</h2>
    <p>
      Cancellation will be requested, open transactions rolled back, and session
      state lost.
    </p>
    <div class="dialog-actions">
      <button class="secondary-button" @click="disconnectDialog?.close()">
        Keep connection</button
      ><button
        class="danger-button"
        @click="
          disconnectDialog?.close();
          emit('disconnect');
        "
      >
        Disconnect session
      </button>
    </div>
  </dialog>
</template>
