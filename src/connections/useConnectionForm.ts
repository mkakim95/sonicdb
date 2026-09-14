import { computed, nextTick, type Ref, ref, watch } from "vue";
import { chooseSshPrivateKey } from "./api";
import { historyApi, profileHasHistory } from "../queries/history";
import { errorText } from "../connections/errors";
import {
  connectionPayload,
  connectionSshTargetChanged,
  connectionTargetChanged,
  draftFromProfile,
  emptyDraft,
  validateConnectionForm,
  type PasswordMode,
} from "./form";
import type {
  ConnectionDraft,
  ConnectionProfile,
  ConnectionTestResult,
  PasswordChange,
  SaveConnectionResult,
  SshSettings,
} from "./types";

export function useConnectionForm(options: {
  desktop: Ref<boolean>;
  busy: Ref<boolean>;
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
}) {
  const formDialog = ref<HTMLDialogElement | null>(null);
  const original = ref<ConnectionProfile | null>(null);
  const draft = ref<ConnectionDraft>(emptyDraft("postgresql"));
  const passwordMode = ref<PasswordMode>("forget");
  const passwordValue = ref("");
  const sshPassphraseMode = ref<PasswordMode>("forget");
  const sshPassphraseValue = ref("");
  const formError = ref("");
  const tested = ref("");
  const targetChanged = computed(() =>
    connectionTargetChanged(draft.value, original.value),
  );
  const sshTargetChanged = computed(() =>
    connectionSshTargetChanged(draft.value, original.value),
  );
  const sshEnabled = computed(() => draft.value.ssh !== null);
  const keepSshPassphrase = computed(
    () =>
      Boolean(original.value?.hasSshPassphrase) &&
      !sshTargetChanged.value &&
      sshEnabled.value,
  );
  const sshPassphraseSectionVisible = computed(
    () => sshEnabled.value || Boolean(original.value?.hasSshPassphrase),
  );
  // Turning recording off says nothing about what was already recorded, so the
  // form asks — but only when this profile has something to forget.
  const historyRecorded = ref(false);
  const clearHistoryOnSave = ref(false);
  const clearHistoryOffered = computed(
    () => !draft.value.historyEnabled && historyRecorded.value,
  );
  // Unticking the box is how a user looks at the form without the tunnel, not
  // a decision to retype the bastion, so the settings wait here while it is
  // off. They belong to one form session and are dropped with it.
  const sshAside = ref<SshSettings | null>(null);

  watch(
    [
      draft,
      passwordMode,
      passwordValue,
      sshPassphraseMode,
      sshPassphraseValue,
      sshEnabled,
    ],
    () => {
      tested.value = "";
      formError.value = "";
    },
    { deep: true },
  );
  watch(passwordMode, (mode) => {
    if (mode !== "replace") passwordValue.value = "";
  });
  watch(sshPassphraseMode, (mode) => {
    if (mode !== "replace") sshPassphraseValue.value = "";
  });

  function changeEngine() {
    draft.value.port =
      draft.value.engine === "postgresql"
        ? 5432
        : draft.value.tlsMode === "verify-full"
          ? 8443
          : 8123;
  }

  function changeTlsMode() {
    if (draft.value.engine === "clickhouse") {
      if (draft.value.tlsMode === "disable" && draft.value.port === 8443)
        draft.value.port = 8123;
      else if (
        draft.value.tlsMode === "verify-full" &&
        draft.value.port === 8123
      )
        draft.value.port = 8443;
    }
    if (draft.value.tlsMode === "disable") draft.value.caCertificatePem = null;
  }

  function enableSsh(enabled: boolean) {
    if (enabled) {
      if (!draft.value.ssh) {
        draft.value.ssh = sshAside.value
          ? { ...sshAside.value }
          : {
              host: "",
              port: 22,
              username: "",
              privateKeyPath: "",
            };
      }
      // Restored settings are the profile's own again, so a saved passphrase
      // is keepable again; a profile without one still has nothing to keep.
      sshPassphraseMode.value = original.value?.hasSshPassphrase
        ? "keep"
        : "forget";
    } else {
      if (draft.value.ssh) sshAside.value = { ...draft.value.ssh };
      draft.value.ssh = null;
      if (original.value?.hasSshPassphrase) {
        sshPassphraseMode.value = "forget";
      }
      sshPassphraseValue.value = "";
    }
  }

  async function enableHistory(enabled: boolean) {
    draft.value.historyEnabled = enabled;
    if (enabled) {
      historyRecorded.value = false;
      clearHistoryOnSave.value = false;
      return;
    }
    const id = original.value?.id;
    if (!id || !options.desktop.value) return;
    try {
      historyRecorded.value = await profileHasHistory(historyApi, id);
    } catch {
      // The offer is a convenience; an unreadable store is reported by the
      // history dialog itself rather than by a form that saves fine without it.
      historyRecorded.value = false;
    }
  }

  // Rust reads the key by its full path, so the path has to come from the
  // native panel. A cancelled panel reports nothing and must leave a key the
  // user already chose exactly where it was.
  async function openSshKeyPicker() {
    if (options.busy.value || !options.desktop.value || !draft.value.ssh)
      return;
    try {
      const chosen = await chooseSshPrivateKey();
      if (chosen && draft.value.ssh) draft.value.ssh.privateKeyPath = chosen;
    } catch (error) {
      formError.value = errorText(error);
    }
  }

  async function open(profile?: ConnectionProfile) {
    if (options.busy.value) return;
    original.value = profile ?? null;
    draft.value = draftFromProfile(profile);
    sshAside.value = null;
    passwordMode.value = profile?.hasPassword ? "keep" : "forget";
    sshPassphraseMode.value = profile?.hasSshPassphrase ? "keep" : "forget";
    passwordValue.value = "";
    sshPassphraseValue.value = "";
    historyRecorded.value = false;
    clearHistoryOnSave.value = false;
    formError.value = "";
    tested.value = "";
    await nextTick();
    formDialog.value?.showModal();
  }

  function closeForm() {
    if (!options.busy.value) resetForm();
  }

  function resetForm() {
    formDialog.value?.close();
    passwordValue.value = "";
    sshPassphraseValue.value = "";
    sshAside.value = null;
    original.value = null;
    tested.value = "";
    formError.value = "";
  }

  function validate() {
    formError.value = validateConnectionForm(
      draft.value,
      passwordMode.value,
      passwordValue.value,
      original.value,
      sshPassphraseMode.value,
      sshPassphraseValue.value,
    );
    return !formError.value;
  }

  async function save() {
    if (options.busy.value || !options.desktop.value || !validate()) return;
    try {
      const request = connectionPayload(
        draft.value,
        passwordMode.value,
        passwordValue.value,
        sshPassphraseMode.value,
        sshPassphraseValue.value,
      );
      const result = await options.saveProfile(
        request.draft,
        request.password,
        request.sshPassphrase,
      );
      if (!result) return;
      // After the save, never before it: a save that fails must not have
      // deleted the history of a profile still set to record.
      const id = result.profile.id;
      if (clearHistoryOnSave.value && id) {
        try {
          await historyApi.clear(id);
        } catch (error) {
          // The profile is saved; say what is left undone and let the user
          // try again rather than closing over a half-done request.
          clearHistoryOnSave.value = false;
          formError.value = errorText(error);
          return;
        }
      }
      resetForm();
    } catch (error) {
      formError.value = errorText(error);
    }
  }

  async function runTest() {
    if (options.busy.value || !options.desktop.value || !validate()) return;
    const request = connectionPayload(
      draft.value,
      passwordMode.value,
      passwordValue.value,
      sshPassphraseMode.value,
      sshPassphraseValue.value,
    );
    tested.value = "";
    try {
      const result = await options.testProfile(
        request.draft,
        request.password,
        request.sshPassphrase,
      );
      if (result) tested.value = `${result.message} (${result.elapsedMs} ms)`;
    } catch (error) {
      formError.value = errorText(error);
    }
  }

  return {
    formDialog,
    original,
    draft,
    passwordMode,
    passwordValue,
    sshPassphraseMode,
    sshPassphraseValue,
    formError,
    tested,
    targetChanged,
    sshTargetChanged,
    sshEnabled,
    keepSshPassphrase,
    sshPassphraseSectionVisible,
    clearHistoryOffered,
    clearHistoryOnSave,
    changeEngine,
    changeTlsMode,
    enableSsh,
    enableHistory,
    openSshKeyPicker,
    open,
    closeForm,
    validate,
    save,
    runTest,
  };
}
