<script setup lang="ts">
import ConnectionField from "./connection-form/ConnectionField.vue";
import ConnectionPathField from "./connection-form/ConnectionPathField.vue";
import { QUERY_HISTORY_VISIBLE } from "../features";
import { nextTick, computed, ref, toRef, watch } from "vue";
import {
  CONNECTION_COLORS,
  useConnectionColors,
  type ConnectionColor,
} from "../connections/colors";
import { connectionLabel, REDSHIFT_WAKE_UP_HINT } from "../connections/aws";
import { useConnectionAwsFields } from "../connections/useConnectionAwsFields";
import { useConnectionForm } from "../connections/useConnectionForm";
import type {
  ConnectionDraft,
  ConnectionTestResult,
  PasswordChange,
  SaveConnectionResult,
} from "../connections/types";
import DatabaseFields from "./connection-form/DatabaseFields.vue";
import ConnectionSection from "./connection-form/ConnectionSection.vue";
import AwsFields from "./connection-form/AwsFields.vue";
import ConnectionFields from "./connection-form/ConnectionFields.vue";
import TransportFields from "./connection-form/TransportFields.vue";

const props = defineProps<{
  desktop: boolean;
  busy: boolean;
  /** The folders that already exist, offered beside the one being typed. */
  folders: string[];
  saveProfile: (
    draft: ConnectionDraft,
    password: PasswordChange,
    sshPassphrase?: PasswordChange,
  ) => Promise<SaveConnectionResult | undefined>;
  testProfile: (
    draft: ConnectionDraft,
    password: PasswordChange,
    sshPassphrase?: PasswordChange,
    probeId?: string,
  ) => Promise<ConnectionTestResult | undefined>;
  listDatabases: (
    draft: ConnectionDraft,
    password: PasswordChange,
    sshPassphrase?: PasswordChange,
  ) => Promise<string[] | undefined>;
}>();
const desktop = toRef(props, "desktop");
const { colors, setColor } = useConnectionColors();
const selectedColor = ref<ConnectionColor | "">("");
const form = useConnectionForm({
  desktop,
  busy: toRef(props, "busy"),
  async saveProfile(...args) {
    const result = await props.saveProfile(...args);
    if (result) setColor(result.profile.id, selectedColor.value || null);
    return result;
  },
  testProfile: props.testProfile,
  listDatabases: props.listDatabases,
});
const {
  formDialog,
  original,
  draft,
  summary,
  formError,
  fieldIssues,
  validationAttempt,
  testing,
  saving,
  tested,
  clearHistoryOffered,
  clearHistoryOnSave,
  enableHistory,
  open,
  closeForm,
  save,
  cancelTest,
  cancellingTest,
  testNotice,
  runTest,
} = form;
void formDialog;

const formBusy = computed(() => props.busy || saving.value || testing.value);

// The engine was chosen in the New menu before this dialog opened, so the
// heading says it back: the select below is there to correct the choice, not
// to announce it.
const engineLabel = computed(() => connectionLabel(draft.value));
const formVisible = ref(false);
const awsAvailable = computed(() => desktop.value && formVisible.value);
const awsFields = useConnectionAwsFields(draft, awsAvailable);

const session = ref(0);
const unplacedErrors = ref<string[]>([]);
watch(
  [fieldIssues, validationAttempt],
  ([issues, attempt], [, previousAttempt]) => {
    const submitted = attempt !== previousAttempt;
    const errors = new Set<string>();
    let firstInput: HTMLElement | undefined;
    for (const issue of issues) {
      const input = formDialog.value?.querySelector<HTMLElement>(
        `[data-validation-field="${issue.field}"] [aria-invalid="true"]`,
      );
      if (!input) {
        errors.add(issue.message);
      } else if (submitted) {
        const section = input.closest("details");
        if (section) section.open = true;
        if (!input.matches(":disabled")) firstInput ??= input;
      }
    }
    unplacedErrors.value = [...errors];
    firstInput?.focus();
  },
  { flush: "post" },
);

const ticked = (event: Event) =>
  (event.target as HTMLInputElement | null)?.checked ?? false;

async function openDialog(
  profile?: Parameters<typeof open>[0],
  engine?: Parameters<typeof open>[1],
  folder?: Parameters<typeof open>[2],
) {
  selectedColor.value = (profile && colors.value[profile.id]) || "";
  session.value++;
  awsFields.resetCa(Boolean(profile?.caCertificatePem));
  await open(profile, engine, folder);
  formVisible.value = formDialog.value?.open ?? false;
  // Left alone, the dialog focuses its first section heading.
  formDialog.value?.querySelector<HTMLInputElement>('[name="name"]')?.focus();
}

defineExpose({
  open: openDialog,
  async openUrl() {
    await openDialog();
    form.urlExpanded.value = true;
    await nextTick();
    formDialog.value?.querySelector("textarea")?.focus();
  },
});
</script>

<template>
  <dialog
    ref="formDialog"
    class="connection-dialog"
    aria-labelledby="connection-form-title"
    @cancel.prevent="closeForm"
    @close="formVisible = formDialog?.open ?? false"
  >
    <form novalidate @submit.prevent="save">
      <h2 id="connection-form-title" class="connection-form-heading">
        {{
          original ? `Edit ${original.name}` : `Add ${engineLabel} connection`
        }}
      </h2>
      <div class="connection-form-body">
        <p v-if="!desktop" class="connection-desktop-note">
          Connections are available in the desktop app.
        </p>
        <fieldset :key="session" class="connection-fields" :disabled="formBusy">
          <ConnectionSection title="General" :detail="engineLabel" expanded>
            <ConnectionFields :form="form" :aws-fields="awsFields">
              <template #before-endpoint>
                <label class="connection-wide"
                  >Folder<input
                    v-model="draft.folder"
                    name="folder"
                    list="connection-folders"
                    placeholder="Optional — groups connections in the sidebar"
                    autocomplete="off"
                    autocapitalize="off"
                    autocorrect="off"
                    spellcheck="false"
                  />
                </label>
                <datalist id="connection-folders">
                  <option v-for="name in folders" :key="name" :value="name" />
                </datalist>
                <AwsFields
                  :form="form"
                  :aws-fields="awsFields"
                  :aws-available="awsAvailable"
                />
              </template>
            </ConnectionFields>
            <fieldset class="connection-wide connection-color-picker">
              <legend>Connection color</legend>
              <label
                v-for="color in [
                  { name: '' as const, label: 'None', value: 'transparent' },
                  ...CONNECTION_COLORS,
                ]"
                :key="color.name"
              >
                <input
                  type="radio"
                  name="connection-color"
                  :value="color.name"
                  v-model="selectedColor"
                />
                <span
                  class="connection-swatch"
                  :style="{ backgroundColor: color.value }"
                  aria-hidden="true"
                ></span>
                {{ color.label }}
              </label>
            </fieldset>
          </ConnectionSection>
          <TransportFields
            :form="form"
            :aws-fields="awsFields"
            :desktop="desktop"
            :aws-available="awsAvailable"
            :busy="formBusy"
          />

          <ConnectionSection
            title="Databases"
            :expanded="Boolean(original?.databases?.length)"
            :detail="
              form.allDatabases.value
                ? 'Show all'
                : draft.databases.length + ' selected'
            "
          >
            <DatabaseFields :form="form" :desktop="desktop" :busy="formBusy" />
          </ConnectionSection>
          <ConnectionSection
            title="Advanced"
            detail="Timeouts and history"
            class="connection-advanced"
          >
            <ConnectionPathField
              v-if="draft.ssm"
              class="connection-wide"
              field="pluginPath"
              label="Session Manager plugin path"
              picker-label="Choose Session Manager plugin"
              placeholder="Detect automatically"
              v-model="draft.ssm.pluginPath"
              :issues="form.fieldIssues.value"
              :disabled="formBusy || !desktop"
              @choose="form.openConnectionPathPicker('sessionManagerPlugin')"
            />
            <ConnectionPathField
              v-if="draft.kube"
              class="connection-wide"
              field="kubectlPath"
              label="kubectl path"
              picker-label="Choose kubectl"
              placeholder="Detect automatically"
              v-model="draft.kube.kubectlPath"
              :issues="form.fieldIssues.value"
              :disabled="formBusy || !desktop"
              @choose="form.openConnectionPathPicker('kubectl')"
            />
            <ConnectionField
              field="connectTimeout"
              :issues="form.fieldIssues.value"
              v-slot="{ inputAttrs }"
              >Connect timeout (seconds)<input
                v-bind="inputAttrs"
                v-model.number="draft.connectTimeoutSeconds"
                type="number"
                min="1"
                max="120"
            /></ConnectionField>
            <ConnectionField
              field="queryTimeout"
              :issues="form.fieldIssues.value"
              v-slot="{ inputAttrs }"
              >Query timeout (seconds)<input
                v-bind="inputAttrs"
                v-model.number="draft.queryTimeoutSeconds"
                type="number"
                min="1"
                max="3600"
            /></ConnectionField>
            <label class="connection-wide connection-checkbox">
              <input
                type="checkbox"
                :checked="!!draft.privateSession"
                @change="
                  draft.privateSession = ticked($event);
                  if (draft.privateSession) enableHistory(false);
                "
              />
              Private SQL tabs for this connection
            </label>
            <p class="connection-wide connection-help">
              {{
                draft.privateSession
                  ? "Open tabs on this connection become private. Their drafts and history will no longer be saved, even after switching connections. Explicit saves still write to disk."
                  : "Turning off history alone still saves open SQL drafts on this Mac."
              }}
            </p>
            <label
              v-if="QUERY_HISTORY_VISIBLE"
              class="connection-wide connection-checkbox"
            >
              <input
                type="checkbox"
                :checked="!draft.privateSession && draft.historyEnabled"
                :disabled="!!draft.privateSession"
                @change="enableHistory(ticked($event))"
              />
              Record query history for this connection
            </label>
            <label
              v-if="QUERY_HISTORY_VISIBLE && clearHistoryOffered"
              class="connection-wide connection-checkbox"
            >
              <input type="checkbox" v-model="clearHistoryOnSave" />
              Also delete the statements already recorded for it
            </label>
          </ConnectionSection>
        </fieldset>
        <ul
          v-if="unplacedErrors.length"
          class="connection-form-error"
          role="alert"
        >
          <li v-for="message in unplacedErrors" :key="message">
            {{ message }}
          </li>
        </ul>
        <p v-if="summary" class="connection-summary">{{ summary }}</p>
      </div>
      <div class="connection-form-footer">
        <p v-if="formError" class="connection-form-error" role="alert">
          {{ formError }}
        </p>
        <p
          v-if="testing && !cancellingTest && draft.engine === 'redshift'"
          role="status"
        >
          {{ REDSHIFT_WAKE_UP_HINT }}
        </p>
        <p v-if="testNotice" role="status">{{ testNotice }}</p>
        <p v-if="tested" class="connection-test-result" role="status">
          {{ tested }}
        </p>
        <div class="dialog-actions connection-actions">
          <button
            type="button"
            class="secondary-button"
            aria-label="Test connection"
            :disabled="formBusy || !desktop"
            :aria-busy="testing"
            @click="runTest"
          >
            {{ testing ? "Testing…" : "Test connection" }}
          </button>
          <button
            v-if="testing"
            type="button"
            class="secondary-button"
            :disabled="cancellingTest"
            @click="cancelTest"
          >
            {{ cancellingTest ? "Canceling…" : "Cancel test" }}
          </button>
          <span class="connection-actions-gap"></span>
          <button
            type="button"
            class="secondary-button"
            :disabled="formBusy"
            @click="closeForm"
          >
            Cancel</button
          ><button
            type="submit"
            class="primary-button"
            aria-label="Save connection"
            :aria-busy="saving"
            :disabled="formBusy || !desktop"
          >
            {{ saving ? "Saving…" : "Save connection" }}
          </button>
        </div>
      </div>
    </form>
  </dialog>
</template>
