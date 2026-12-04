<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef } from "vue";
import { isTauri } from "@tauri-apps/api/core";
import { check } from "@tauri-apps/plugin-updater";
import { version } from "../../package.json";
import { createUpdates } from "../updates/updates";
import { invokeCommand } from "../ipc/commands";

const emit = defineEmits<{ restart: [] }>();
const supported = ref(false);
const initialized = ref(!isTauri());
const updates = createUpdates({
  enabled: () => supported.value,
  check: async () => {
    const update = await check({ timeout: 15000 });
    return update
      ? {
          version: update.version,
          body: update.body,
          download: (progress) =>
            update.download(progress, { timeout: 600000 }),
          install: () => update.install(),
          close: () => update.close(),
        }
      : null;
  },
});
const { phase, release, error, busy, installing, percent } = updates;
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const button = useTemplateRef<HTMLButtonElement>("button");
const label = computed(() =>
  phase.value === "installed"
    ? "Restart to finish updating SonicDB"
    : release.value
      ? `SonicDB ${release.value.version} is available`
      : "Check for Updates",
);
function open() {
  dialog.value?.showModal();
  if (!release.value) void updates.check();
}
function close() {
  if (!installing.value) dialog.value?.close();
}
function restart() {
  dialog.value?.close();
  emit("restart");
}
async function install() {
  await updates.install();
  if (phase.value === "installed") restart();
}
onMounted(async () => {
  if (!isTauri()) return;
  try {
    supported.value = await invokeCommand("app_updates_enabled");
    await updates.check();
  } catch (reason) {
    error.value = `Could not initialize updates: ${reason}`;
  } finally {
    initialized.value = true;
  }
});
onBeforeUnmount(() => void updates.dispose());
</script>

<template>
  <button
    ref="button"
    class="updates-toggle"
    :class="{ 'has-update': release }"
    :title="label"
    :aria-label="label"
    :disabled="!initialized"
    @click="open"
  >
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      aria-hidden="true"
    >
      <path d="M20 7v5h-5M4 17v-5h5" />
      <path d="M6.1 7a7 7 0 0 1 11.6-1L20 9M4 15l2.3 3A7 7 0 0 0 17.9 17" />
    </svg>
    <span v-if="release" class="update-dot" aria-hidden="true" />
  </button>
  <dialog
    ref="dialog"
    class="discard-dialog updates-dialog"
    aria-labelledby="updates-title"
    @cancel.prevent="close"
    @close="button?.focus()"
  >
    <h2 id="updates-title">SonicDB Updates</h2>
    <p class="update-version">Current version: {{ version }}</p>
    <p v-if="phase === 'unavailable'">
      Updates are available in installed macOS release builds.
    </p>
    <p v-else-if="phase === 'checking'" role="status">Checking for updates…</p>
    <p v-else-if="phase === 'installed'" role="status">
      SonicDB {{ release?.version }} is installed. Restart to finish updating.
    </p>
    <template v-else-if="release">
      <p>
        <strong>SonicDB {{ release.version }} is available.</strong>
      </p>
      <pre v-if="release.body" class="update-notes">{{ release.body }}</pre>
      <p v-if="installing" role="status">
        {{
          phase === "installing"
            ? "Installing update…"
            : `Downloading update${percent === undefined ? "…" : `: ${percent}%`}`
        }}
      </p>
      <progress
        v-if="installing"
        :value="phase === 'installing' ? undefined : percent"
        max="100"
        aria-label="Update progress"
      />
      <p v-else class="dialog-notice">
        SonicDB will check for unsaved work before restarting.
      </p>
    </template>
    <p v-else-if="phase === 'current'" role="status">You're up to date.</p>
    <p v-if="error" class="dialog-error" role="alert">{{ error }}</p>
    <div class="update-actions">
      <button class="secondary-button" :disabled="installing" @click="close">
        {{ release ? "Later" : "Close" }}
      </button>
      <button
        v-if="phase === 'installed'"
        class="primary-button"
        @click="restart"
      >
        Restart SonicDB
      </button>
      <button
        v-else-if="release"
        class="primary-button"
        :disabled="busy"
        @click="install"
      >
        Update and Restart
      </button>
      <button
        v-else-if="phase !== 'unavailable'"
        class="primary-button"
        :disabled="busy"
        @click="updates.check"
      >
        Check for Updates
      </button>
    </div>
  </dialog>
</template>
