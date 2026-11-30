<script setup lang="ts">
import { QUERY_HISTORY_VISIBLE } from "../features";
import { computed, ref, toRef, watch } from "vue";
import { connectionLabel } from "../connections/aws";
import { useConnectionAwsFields } from "../connections/useConnectionAwsFields";
import { useConnectionForm } from "../connections/useConnectionForm";
import type {
  ConnectionDraft,
  ConnectionTestResult,
  PasswordChange,
  SaveConnectionResult,
} from "../connections/types";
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
  ) => Promise<ConnectionTestResult | undefined>;
  listDatabases: (
    draft: ConnectionDraft,
    password: PasswordChange,
    sshPassphrase?: PasswordChange,
  ) => Promise<string[] | undefined>;
}>();
const desktop = toRef(props, "desktop");
const form = useConnectionForm({
  desktop,
  busy: toRef(props, "busy"),
  saveProfile: props.saveProfile,
  testProfile: props.testProfile,
  listDatabases: props.listDatabases,
});
const {
  formDialog,
  original,
  draft,
  summary,
  formError,
  tested,
  clearHistoryOffered,
  clearHistoryOnSave,
  enableHistory,
  open,
  closeForm,
  save,
  runTest,
} = form;
void formDialog;

// The engine was chosen in the New menu before this dialog opened, so the
// heading says it back: the select below is there to correct the choice, not
// to announce it.
const engineLabel = computed(() => connectionLabel(draft.value));
const awsFields = useConnectionAwsFields(draft, desktop);

// The timeouts live out of the way, so a complaint about one has to open the
// place it is set rather than pointing at a section the user cannot see.
const advancedOpen = ref(false);
watch(formError, (message) => {
  if (/timeout/i.test(message)) advancedOpen.value = true;
});

const ticked = (event: Event) =>
  (event.target as HTMLInputElement | null)?.checked ?? false;

async function openDialog(
  profile?: Parameters<typeof open>[0],
  engine?: Parameters<typeof open>[1],
  folder?: Parameters<typeof open>[2],
) {
  advancedOpen.value = Boolean(profile?.folder || folder);
  awsFields.resetCa(Boolean(profile?.caCertificatePem));
  await open(profile, engine, folder);
}

defineExpose({ open: openDialog });
</script>

<template>
  <dialog
    ref="formDialog"
    class="connection-dialog"
    @cancel.prevent="closeForm"
  >
    <form novalidate @submit.prevent="save">
      <h2 class="connection-form-heading">
        {{
          original ? `Edit ${original.name}` : `Add ${engineLabel} connection`
        }}
      </h2>
      <div class="connection-form-body">
        <p v-if="!desktop" class="connection-desktop-note">
          Connections are available in the desktop app.
        </p>
        <fieldset class="connection-fields" :disabled="busy">
          <ConnectionFields
            :form="form"
            :aws-fields="awsFields"
            :desktop="desktop"
            :busy="busy"
          />
          <AwsFields :form="form" :aws-fields="awsFields" />
          <TransportFields
            :form="form"
            :aws-fields="awsFields"
            :desktop="desktop"
            :busy="busy"
          />

          <details
            class="connection-wide connection-section connection-advanced"
            :open="advancedOpen"
            @toggle="
              advancedOpen =
                ($event.target as HTMLDetailsElement)?.open ?? false
            "
          >
            <summary>Additional settings</summary>
            <div class="connection-advanced-fields">
              <label class="connection-wide"
                >Folder<input
                  v-model="draft.folder"
                  name="folder"
                  list="connection-folders"
                  placeholder="Optional — groups connections in the sidebar"
                  autocomplete="off"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck="false" /><datalist id="connection-folders">
                  <option
                    v-for="name in folders"
                    :key="name"
                    :value="name"
                  /></datalist
              ></label>
              <label v-if="draft.ssm" class="connection-wide"
                >Session Manager plugin path
                <input
                  v-model.trim="draft.ssm.pluginPath"
                  placeholder="Detect automatically"
                  spellcheck="false"
                />
              </label>
              <label
                >Connect timeout (seconds)<input
                  v-model.number="draft.connectTimeoutSeconds"
                  type="number"
                  min="1"
                  max="120"
              /></label>
              <label
                >Query timeout (seconds)<input
                  v-model.number="draft.queryTimeoutSeconds"
                  type="number"
                  min="1"
                  max="3600"
              /></label>
              <label
                v-if="QUERY_HISTORY_VISIBLE"
                class="connection-wide connection-checkbox"
              >
                <input
                  type="checkbox"
                  :checked="draft.historyEnabled"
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
            </div>
          </details>
        </fieldset>
        <p v-if="summary" class="connection-summary">{{ summary }}</p>
      </div>
      <div class="connection-form-footer">
        <p v-if="formError" class="connection-form-error" role="alert">
          {{ formError }}
        </p>
        <p v-if="tested" class="connection-test-result" role="status">
          {{ tested }}
        </p>
        <div class="dialog-actions connection-actions">
          <button
            type="button"
            class="secondary-button"
            aria-label="Test connection"
            :disabled="busy || !desktop"
            @click="runTest"
          >
            {{ busy ? "Working…" : "Test connection" }}
          </button>
          <span class="connection-actions-gap"></span>
          <button
            type="button"
            class="secondary-button"
            :disabled="busy"
            @click="closeForm"
          >
            Cancel</button
          ><button
            type="submit"
            class="primary-button"
            aria-label="Save connection"
            :disabled="busy || !desktop"
          >
            Save connection
          </button>
        </div>
      </div>
    </form>
  </dialog>
</template>
