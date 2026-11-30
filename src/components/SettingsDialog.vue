<script setup lang="ts">
import { reactive, useTemplateRef } from "vue";
import { PAGE_SIZES } from "../queries/paging";
import {
  INTERFACE_SCALES,
  MAX_EDITOR_FONT_SIZE,
  MIN_EDITOR_FONT_SIZE,
  warningFromInput,
  type ThemePreference,
} from "../settings/preferences";
import { usePreferences } from "../settings/usePreferences";

import {
  DEFAULT_RESULT_LIMITS,
  KIB,
  useResultLimits,
} from "../settings/resultLimits";

const limits = useResultLimits();
const limitFields = reactive({ maxRows: 0, queryKiB: 0, globalKiB: 0 });
function readLimits() {
  const value = limits.values.value;
  Object.assign(limitFields, {
    maxRows: value.maxRows,
    queryKiB: value.queryBytes / KIB,
    globalKiB: value.globalBytes / KIB,
  });
}
async function applyLimits() {
  if (
    await limits.apply({
      maxRows: Number(limitFields.maxRows),
      queryBytes: Number(limitFields.queryKiB) * KIB,
      globalBytes: Number(limitFields.globalKiB) * KIB,
    })
  )
    readLimits();
}
async function reset() {
  if (await limits.apply(DEFAULT_RESULT_LIMITS)) {
    preferences.reset();
    readLimits();
  }
}

const preferences = usePreferences();
const { values } = preferences;
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const warningInput = useTemplateRef<HTMLInputElement>("warningInput");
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

/** Whatever had focus when the dialog opened gets it back when it closes. */
let opener: HTMLElement | null = null;
function open() {
  readLimits();
  opener = document.activeElement as HTMLElement | null;
  dialog.value?.showModal();
}

/**
 * The warning is read by the rule it always had, on change, on blur, and when
 * the dialog closes with the field still being typed in. The field is written
 * back, because a refused value leaves the stored one — and so the binding —
 * unchanged.
 */
function commitWarning() {
  const input = warningInput.value;
  if (!input) return;
  preferences.update({
    transactionWarningSeconds: warningFromInput(input.value),
  });
  input.value = String(values.transactionWarningSeconds);
}

function closed() {
  commitWarning();
  if (opener?.isConnected) opener.focus();
  opener = null;
}

const selected = (event: Event) => (event.target as HTMLSelectElement).value;

defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="discard-dialog settings-dialog"
    aria-label="Settings"
    @close="closed"
  >
    <h2>Settings</h2>
    <fieldset class="settings-group">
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
    <fieldset class="settings-group">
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
    <fieldset class="settings-group">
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
        Applies to new Open Data tabs.
      </p>
    </fieldset>
    <fieldset class="settings-group" :disabled="limits.busy.value">
      <legend>Result limits</legend>
      <div class="settings-row">
        <label for="settings-result-rows">Maximum rows per query</label>
        <input
          id="settings-result-rows"
          type="number"
          min="1"
          max="1000000"
          v-model.number="limitFields.maxRows"
        />
      </div>
      <div class="settings-row">
        <label for="settings-query-budget">Memory per query</label>
        <span class="settings-unit">
          <input
            id="settings-query-budget"
            type="number"
            min="1"
            max="65536"
            v-model.number="limitFields.queryKiB"
          />
          KiB
        </span>
      </div>
      <div class="settings-row">
        <label for="settings-global-budget">Total result memory</label>
        <span class="settings-unit">
          <input
            id="settings-global-budget"
            type="number"
            min="1"
            max="262144"
            v-model.number="limitFields.globalKiB"
          />
          KiB
        </span>
      </div>
      <p class="settings-note">
        Applies to retained query results. Release large results before lowering
        their limits.
      </p>
      <p v-if="limits.error.value" class="settings-save-error" role="alert">
        {{ limits.error.value }}
      </p>
      <p
        v-if="limits.saveFailed.value"
        class="settings-save-error"
        role="status"
      >
        Result limits apply for this session. They could not be saved.
      </p>
      <button class="secondary-button" @click="applyLimits">
        Apply result limits
      </button>
    </fieldset>
    <fieldset class="settings-group">
      <legend>Transactions</legend>
      <div class="settings-row">
        <label for="settings-warning">Warn about open transactions after</label>
        <span class="settings-unit">
          <input
            id="settings-warning"
            ref="warningInput"
            aria-label="Transaction warning seconds"
            type="number"
            min="1"
            step="1"
            :value="values.transactionWarningSeconds"
            @change="commitWarning"
            @blur="commitWarning"
          />
          seconds
        </span>
      </div>
    </fieldset>
    <p
      v-if="preferences.saveFailed.value"
      role="status"
      class="settings-save-error"
    >
      Settings could not be saved. Changes apply for this session.
    </p>
    <div class="settings-actions">
      <button
        class="secondary-button"
        aria-describedby="settings-reset-note"
        :disabled="limits.busy.value"
        @click="reset"
      >
        Reset settings
      </button>
      <span id="settings-reset-note" class="settings-note">
        Resets only the settings shown here.
      </span>
      <button class="secondary-button" @click="dialog?.close()">Done</button>
    </div>
  </dialog>
</template>
