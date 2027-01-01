<script setup lang="ts">
import { version } from "../../package.json";
import { computed, nextTick, reactive, ref, useTemplateRef } from "vue";
import { useModalDialog } from "../platform/useModalDialog";
import { PAGE_SIZES } from "../queries/paging";
import {
  INTERFACE_SCALES,
  MAX_EDITOR_FONT_SIZE,
  MIN_EDITOR_FONT_SIZE,
  type ThemePreference,
} from "../settings/preferences";
import { usePreferences } from "../settings/usePreferences";

import {
  DEFAULT_RESULT_LIMITS,
  KIB,
  MIB,
  useResultLimits,
} from "../settings/resultLimits";

const props = defineProps<{ clearDrafts: () => Promise<boolean> }>();
const clearing = ref(false);
const draftNotice = ref("");
async function clearWorkspaceDrafts() {
  finishing.value = true;
  clearing.value = false;
  draftNotice.value =
    "Could not clear all draft storage. Keep this window open and save important SQL to files.";
  try {
    if (await props.clearDrafts())
      draftNotice.value = "Drafts cleared. Open SQL tabs are now private.";
  } catch {
    // A blocked browser store may still contain a legacy recovery copy.
  } finally {
    finishing.value = false;
  }
}
const limits = useResultLimits();
const preferences = usePreferences();
const { values } = preferences;
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const modal = useModalDialog(dialog);
const confirming = ref(false);
const finishing = ref(false);
const saveError = ref("");
const resetButton = useTemplateRef<HTMLButtonElement>("resetButton");
const keepButton = useTemplateRef<HTMLButtonElement>("keepButton");

const fields = reactive({
  maxRows: "",
  queryMiB: "",
  globalMiB: "",
  warning: "",
});
type Field = keyof typeof fields;
const rows = [
  {
    field: "maxRows",
    id: "settings-result-rows",
    label: "Maximum rows per query",
    unit: "",
    min: 1,
    max: 1000000,
    step: "1",
  },
  {
    field: "queryMiB",
    id: "settings-query-budget",
    label: "Memory per query",
    unit: "MiB",
    min: KIB / MIB,
    max: 64,
    step: "any",
  },
  {
    field: "globalMiB",
    id: "settings-global-budget",
    label: "Total result memory",
    unit: "MiB",
    min: KIB / MIB,
    max: 256,
    step: "any",
  },
] as const;
const candidate = computed(() => ({
  maxRows: Number(fields.maxRows),
  queryBytes: Number(fields.queryMiB) * MIB,
  globalBytes: Number(fields.globalMiB) * MIB,
}));
const errors = computed(() => {
  const { maxRows, queryBytes, globalBytes } = candidate.value;
  const result: Partial<Record<Field, string>> = {};
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 1000000)
    result.maxRows = "Enter a whole number from 1 to 1,000,000.";
  if (
    !Number.isSafeInteger(queryBytes) ||
    queryBytes < KIB ||
    queryBytes > 64 * MIB
  )
    result.queryMiB =
      "Enter at least 1 KiB and at most 64 MiB, in whole bytes.";
  if (
    !Number.isSafeInteger(globalBytes) ||
    globalBytes < KIB ||
    globalBytes > 256 * MIB
  )
    result.globalMiB =
      "Enter at least 1 KiB and at most 256 MiB, in whole bytes.";
  else if (!result.queryMiB && globalBytes < queryBytes)
    result.globalMiB = "Total result memory must cover at least one query.";
  if (
    !Number.isSafeInteger(Number(fields.warning)) ||
    Number(fields.warning) < 1
  )
    result.warning = "Enter a positive whole number of seconds.";
  return result;
});
function readValues() {
  const limit = limits.values.value;
  Object.assign(fields, {
    maxRows: String(limit.maxRows),
    queryMiB: String(limit.queryBytes / MIB),
    globalMiB: String(limit.globalBytes / MIB),
    warning: String(values.transactionWarningSeconds),
  });
}
function edit(field: Field, event: Event) {
  fields[field] = (event.target as HTMLInputElement).value;
  saveError.value = "";
}
function commitWarning() {
  if (
    !errors.value.warning &&
    Number(fields.warning) !== values.transactionWarningSeconds
  )
    preferences.update({ transactionWarningSeconds: Number(fields.warning) });
}
// Serialize accepted edits so an older native response cannot overwrite a newer limit.
let queue: Promise<boolean> = Promise.resolve(true);
function commitLimits() {
  if (rows.some((row) => errors.value[row.field]))
    return Promise.resolve(false);
  const next = candidate.value;
  queue = queue.then(async () => {
    const applied = await limits.apply(next);
    saveError.value = applied ? "" : limits.error.value;
    return applied;
  });
  return queue;
}
async function requestReset() {
  confirming.value = true;
  await nextTick();
  keepButton.value?.focus();
}
async function keepSettings() {
  confirming.value = false;
  await nextTick();
  resetButton.value?.focus();
}
async function reset() {
  if (finishing.value) return;
  finishing.value = true;
  try {
    await queue;
    if (await limits.apply(DEFAULT_RESULT_LIMITS)) {
      preferences.reset();
      readValues();
      saveError.value = "";
    } else saveError.value = limits.error.value;
  } finally {
    finishing.value = false;
    await keepSettings();
  }
}
async function discardUnapplied() {
  await queue;
  readValues();
  saveError.value = "";
}
async function close({ discardInvalid = false } = {}) {
  if (finishing.value) return;
  if (confirming.value) {
    await keepSettings();
    return;
  }
  commitWarning();
  const invalid = Object.keys(errors.value).length > 0;
  if (invalid && !discardInvalid) {
    await nextTick();
    dialog.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    return;
  }
  finishing.value = true;
  try {
    if (invalid) {
      await discardUnapplied();
      modal.close();
    } else if (await commitLimits()) modal.close();
  } finally {
    finishing.value = false;
  }
}
const fontSizes = Array.from(
  { length: MAX_EDITOR_FONT_SIZE - MIN_EDITOR_FONT_SIZE + 1 },
  (_, index) => MIN_EDITOR_FONT_SIZE + index,
);
const themes: { value: ThemePreference; label: string }[] = [
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" },
  { value: "umber", label: "Umber" },
  { value: "system", label: "System" },
];

const issueUrl = "https://github.com/mkakim95/sonicdb/issues/new/choose";
const supportStatus = ref("");
async function copyIssueUrl() {
  try {
    await navigator.clipboard.writeText(issueUrl);
    supportStatus.value = "Link copied.";
  } catch {
    supportStatus.value = "Select and copy the link above.";
  }
}

function open() {
  if (dialog.value?.open) return;
  readValues();
  supportStatus.value = "";
  clearing.value = false;
  draftNotice.value = "";
  saveError.value = limits.error.value;
  confirming.value = false;
  modal.open();
}
const selected = (event: Event) => (event.target as HTMLSelectElement).value;

defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="modal-dialog settings-dialog"
    aria-label="Settings"
    @cancel.prevent="close({ discardInvalid: true })"
  >
    <h2>Settings</h2>
    <fieldset class="settings-group" :disabled="finishing || confirming">
      <legend>Appearance</legend>
      <div class="settings-row">
        <label for="settings-theme">Theme</label>
        <select
          id="settings-theme"
          :value="values.theme"
          @change="
            preferences.update({ theme: selected($event) as ThemePreference })
          "
        >
          <option
            v-for="theme in themes"
            :key="theme.value"
            :value="theme.value"
          >
            {{ theme.label }}
          </option>
        </select>
      </div>
      <div class="settings-row">
        <label for="settings-interface-scale">Interface scale</label>
        <select
          id="settings-interface-scale"
          :value="values.interfaceScale"
          @change="
            preferences.update({ interfaceScale: Number(selected($event)) })
          "
        >
          <option v-for="scale in INTERFACE_SCALES" :key="scale" :value="scale">
            {{ scale }}%
          </option>
        </select>
      </div>
    </fieldset>
    <fieldset class="settings-group" :disabled="finishing || confirming">
      <legend>Editor</legend>
      <div class="settings-row">
        <label for="settings-font-size">SQL font size</label>
        <select
          id="settings-font-size"
          :value="values.editorFontSize"
          @change="
            preferences.update({ editorFontSize: Number(selected($event)) })
          "
        >
          <option v-for="size in fontSizes" :key="size" :value="size">
            {{ size }} px
          </option>
        </select>
      </div>
      <div class="settings-row settings-check">
        <input
          id="settings-wrap"
          type="checkbox"
          :checked="values.editorLineWrapping"
          @change="
            preferences.update({
              editorLineWrapping: ($event.target as HTMLInputElement).checked,
            })
          "
        />
        <label for="settings-wrap">Wrap long lines</label>
      </div>
    </fieldset>
    <fieldset class="settings-group" :disabled="finishing || confirming">
      <legend>Data</legend>
      <div class="settings-row">
        <label for="settings-page-size">Default page size</label>
        <select
          id="settings-page-size"
          aria-describedby="settings-page-size-note"
          :value="values.defaultPageSize"
          @change="
            preferences.update({ defaultPageSize: Number(selected($event)) })
          "
        >
          <option v-for="size in PAGE_SIZES" :key="size" :value="size">
            {{ size }}
          </option>
        </select>
      </div>
      <p id="settings-page-size-note" class="settings-note">
        Applies to new Open data tabs.
      </p>
    </fieldset>
    <fieldset class="settings-group" :disabled="finishing || confirming">
      <legend>Result limits</legend>
      <template v-for="row in rows" :key="row.field">
        <div class="settings-row">
          <label :for="row.id">{{ row.label }}</label
          ><span class="settings-unit">
            <input
              :id="row.id"
              type="number"
              :min="row.min"
              :max="row.max"
              :step="row.step"
              :value="fields[row.field]"
              :aria-invalid="!!errors[row.field]"
              :aria-describedby="
                [
                  row.unit ? row.id + '-unit' : '',
                  errors[row.field] ? row.id + '-error' : '',
                ]
                  .filter(Boolean)
                  .join(' ') || undefined
              "
              @input="edit(row.field, $event)"
              @change="commitLimits()"
              @keydown.enter.prevent="commitLimits()"
            />
            <span v-if="row.unit" :id="row.id + '-unit'">{{ row.unit }}</span>
          </span>
        </div>
        <p
          v-if="errors[row.field]"
          :id="row.id + '-error'"
          class="settings-field-error"
        >
          {{ errors[row.field] }}
        </p>
      </template>
      <p class="settings-note">
        Applies to retained query results. Release large results before lowering
        their limits.
      </p>
      <p v-if="saveError" class="settings-save-error" role="alert">
        {{ saveError }}
      </p>
      <p
        v-if="limits.saveFailed.value"
        class="settings-save-error"
        role="status"
      >
        Result limits apply for this session. They could not be saved.
      </p>
    </fieldset>
    <fieldset class="settings-group" :disabled="finishing || confirming">
      <legend>Transactions</legend>
      <div class="settings-row">
        <label for="settings-warning">Warn about open transactions after</label>
        <span class="settings-unit">
          <input
            id="settings-warning"
            :aria-invalid="!!errors.warning"
            :aria-describedby="
              errors.warning ? 'settings-warning-error' : undefined
            "
            aria-label="Transaction warning seconds"
            type="number"
            min="1"
            step="1"
            :value="fields.warning"
            @input="edit('warning', $event)"
            @change="commitWarning"
            @keydown.enter.prevent="commitWarning"
          />
          seconds
        </span>
      </div>
      <p
        v-if="errors.warning"
        class="settings-field-error"
        id="settings-warning-error"
      >
        {{ errors.warning }}
      </p>
    </fieldset>
    <fieldset class="settings-group" :disabled="finishing || confirming">
      <legend>Sessions</legend>
      <div class="settings-row settings-check">
        <input
          id="settings-auto-reconnect"
          type="checkbox"
          :checked="values.autoReconnect"
          @change="
            preferences.update({
              autoReconnect: ($event.target as HTMLInputElement).checked,
            })
          "
        />
        <label for="settings-auto-reconnect"
          >Reconnect dropped sessions on Run when no session state would be
          lost</label
        >
      </div>
    </fieldset>
    <fieldset class="settings-group" :disabled="finishing || confirming">
      <legend>SQL drafts</legend>
      <p class="settings-note">
        Use History to manage recorded queries. Saved queries and files are
        separate.
      </p>
      <button
        class="secondary-button"
        v-if="!clearing"
        @click="clearing = true"
      >
        Clear local drafts…
      </button>
      <template v-else>
        <p role="alert">
          Remove stored SQL drafts and recovery copies? Open SQL tabs will stay
          open in private mode. Closed tabs cannot be reopened.
        </p>
        <button class="secondary-button" @click="clearing = false">
          Keep drafts
        </button>
        <button class="danger-button" @click="clearWorkspaceDrafts">
          Clear drafts
        </button>
      </template>
      <p v-if="draftNotice" role="status">{{ draftNotice }}</p>
    </fieldset>
    <fieldset class="settings-group" :disabled="finishing || confirming">
      <legend>Help and feedback</legend>
      <p>SonicDB {{ version }}</p>
      <p>Report a bug or request a feature on GitHub. Issues are public.</p>
      <p style="user-select: text; overflow-wrap: anywhere">{{ issueUrl }}</p>
      <button type="button" class="secondary-button" @click="copyIssueUrl">
        Copy issue link
      </button>
      <p role="status">{{ supportStatus }}</p>
    </fieldset>
    <p
      v-if="preferences.saveFailed.value"
      role="status"
      class="settings-save-error"
    >
      Settings could not be saved. Changes apply for this session.
    </p>
    <button
      v-if="Object.keys(errors).length || saveError"
      class="secondary-button"
      @click="discardUnapplied"
    >
      Discard unapplied values
    </button>
    <div
      v-if="confirming"
      class="settings-actions"
      role="group"
      aria-label="Confirm settings reset"
    >
      <span>Restore all settings shown here to their defaults?</span>
      <button
        ref="keepButton"
        class="secondary-button"
        :disabled="finishing"
        @click="keepSettings"
      >
        Keep settings
      </button>
      <button class="danger-button" :disabled="finishing" @click="reset">
        Confirm reset
      </button>
    </div>
    <div v-else class="settings-actions">
      <button
        class="secondary-button"
        aria-describedby="settings-reset-note"
        :disabled="finishing"
        ref="resetButton"
        @click="requestReset"
      >
        Reset settings
      </button>
      <span id="settings-reset-note" class="settings-note">
        Resets only the settings shown here.
      </span>
      <button class="secondary-button" :disabled="finishing" @click="close()">
        Done
      </button>
    </div>
  </dialog>
</template>

<style scoped>
.settings-field-error {
  margin: 2px 0 6px;
  color: var(--error-text);
  font-size: 12px;
}
.settings-dialog .settings-row input[type="number"] {
  width: 14ch;
  max-width: 100%;
  font-variant-numeric: tabular-nums;
}
.settings-row input[aria-invalid="true"] {
  border-color: var(--error-text);
}
</style>
