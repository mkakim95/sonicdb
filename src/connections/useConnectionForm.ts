import { computed, nextTick, type Ref, ref, watch } from "vue";
import { chooseSshPrivateKey } from "./api";
import { historyApi, profileHasHistory } from "../queries/history";
import { errorText } from "../connections/errors";
import {
  chosenDatabases,
  connectionPayload,
  connectionSshTargetChanged,
  connectionTargetChanged,
  defaultPort,
  derivedConnectionName,
  draftFromProfile,
  emptyDraft,
  validateConnectionForm,
  type PasswordMode,
} from "./form";
import type {
  ConnectionDraft,
  ConnectionProfile,
  Engine,
  ConnectionTestResult,
  PasswordChange,
  SaveConnectionResult,
  SshAuth,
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
  listDatabases: (
    draft: ConnectionDraft,
    password: PasswordChange,
    sshPassphrase?: PasswordChange,
  ) => Promise<string[] | undefined>;
}) {
  const formDialog = ref<HTMLDialogElement | null>(null);
  const original = ref<ConnectionProfile | null>(null);
  const draft = ref<ConnectionDraft>(emptyDraft("postgresql"));
  const passwordValue = ref("");
  const sshPassphraseValue = ref("");
  // A saved secret is kept unless the user says otherwise, which is one
  // button rather than a vocabulary of keep, replace and forget.
  const forgetPassword = ref(false);
  const forgetSshPassphrase = ref(false);
  const formError = ref("");
  const tested = ref("");
  const targetChanged = computed(() =>
    connectionTargetChanged(draft.value, original.value),
  );
  const sshTargetChanged = computed(() =>
    connectionSshTargetChanged(draft.value, original.value),
  );
  const sshEnabled = computed(() => draft.value.ssh !== null);
  const sshAuth = computed<SshAuth>(
    () => draft.value.ssh?.auth ?? "privateKey",
  );
  const sshUsesPassword = computed(() => sshAuth.value === "password");
  // Switching method is how a user compares the two, not a decision to retype
  // the key path, so it waits here for as long as the form is open.
  const sshKeyPathAside = ref("");
  const useSsl = computed(() => draft.value.tlsMode === "verify-full");
  const passwordSaved = computed(() => Boolean(original.value?.hasPassword));
  const sshPassphraseSaved = computed(() =>
    Boolean(original.value?.hasSshPassphrase),
  );

  // What the store is told to do with each secret, read off the fields the
  // user can see: something typed replaces, a cleared field keeps what is
  // stored, and the Forget button removes it.
  const passwordMode = computed<PasswordMode>(() =>
    passwordValue.value
      ? "replace"
      : passwordSaved.value && !forgetPassword.value
        ? "keep"
        : "forget",
  );
  // Saving without the tunnel has nothing to hold a passphrase for, so
  // unticking the box is itself the decision to drop it.
  const sshPassphraseMode = computed<PasswordMode>(() =>
    !sshEnabled.value
      ? "forget"
      : sshPassphraseValue.value
        ? "replace"
        : sshPassphraseSaved.value && !forgetSshPassphrase.value
          ? "keep"
          : "forget",
  );

  const passwordPlaceholder = computed(() =>
    !passwordSaved.value
      ? ""
      : forgetPassword.value
        ? "Will be removed on save"
        : "Saved password",
  );
  const sshSecretLabel = computed(() =>
    sshUsesPassword.value ? "SSH password" : "SSH key passphrase",
  );
  const sshPassphrasePlaceholder = computed(() =>
    !sshPassphraseSaved.value
      ? sshUsesPassword.value
        ? ""
        : "Only if the key has one"
      : forgetSshPassphrase.value
        ? "Will be removed on save"
        : sshUsesPassword.value
          ? "Saved password"
          : "Saved passphrase",
  );
  const namePlaceholder = computed(
    () => derivedConnectionName(draft.value) || "Connection name",
  );

  // The one line that says where a save would actually connect, in the shape
  // every other client prints it. A tunnel is part of the route, so it shows.
  const summary = computed(() => {
    const current = draft.value;
    const host = current.host.trim();
    if (!host) return "";
    const scheme =
      current.engine === "postgresql"
        ? "postgresql"
        : current.tlsMode === "verify-full"
          ? "https"
          : "http";
    const username = current.username.trim();
    const database = current.database.trim();
    const target = `${scheme}://${username ? `${username}@` : ""}${host}:${current.port}${database ? `/${database}` : ""}`;
    const ssh = current.ssh;
    if (!ssh) return target;
    const bastion = ssh.host.trim();
    if (!bastion) return `${target} through an SSH tunnel`;
    return `${target} through ${ssh.username.trim() ? `${ssh.username.trim()}@` : ""}${bastion}:${ssh.port}`;
  });

  // DESIGN section 11 forbids disabling verification silently. The tick box is
  // the choice; this line is the form saying out loud what the choice means.
  const transportNote = computed(() => {
    if (useSsl.value) return "";
    return sshEnabled.value
      ? "The SSH tunnel encrypts this connection."
      : "This connection is not encrypted.";
  });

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

  // Which databases the explorer shows. An empty list is every one of them,
  // which is what a profile that has never been narrowed has; the tick box is
  // that list being empty rather than a second field to keep in step.
  const offeredDatabases = ref<string[]>([]);
  const loadingDatabases = ref(false);
  const databasesError = ref("");
  const databaseFilter = ref("");
  const allDatabases = computed(() => draft.value.databases.length === 0);
  /**
   * The rows the picker draws: what the server offered, plus anything already
   * chosen that it did not — a database that was renamed or dropped must be
   * visible to be unticked, not silently kept in a profile nobody can see.
   */
  const databaseChoices = computed(() => {
    const offered = offeredDatabases.value;
    const chosen = new Set(chosenDatabases(draft.value));
    const term = databaseFilter.value.trim().toLowerCase();
    return [...new Set([...offered, ...chosen])]
      .sort((a, b) => a.localeCompare(b))
      .filter((name) => !term || name.toLowerCase().includes(term))
      .map((name) => ({
        name,
        chosen: chosen.has(name),
        // Only once a listing has actually been read: before that, nothing is
        // known to be missing.
        missing: offered.length > 0 && !offered.includes(name),
        session: name === draft.value.database.trim(),
      }));
  });
  // The list belongs to the server it was read from, so a route change takes
  // it away rather than offering another server's databases. What the user
  // chose is their decision and stays.
  watch(
    () => [
      draft.value.engine,
      draft.value.host,
      draft.value.port,
      draft.value.username,
      draft.value.tlsMode,
      draft.value.ssh?.host,
      draft.value.ssh?.port,
      draft.value.ssh?.username,
    ],
    () => {
      offeredDatabases.value = [];
      databasesError.value = "";
    },
  );

  watch(
    [
      draft,
      passwordValue,
      sshPassphraseValue,
      forgetPassword,
      forgetSshPassphrase,
    ],
    () => {
      tested.value = "";
      formError.value = "";
    },
    { deep: true },
  );

  function changeEngine() {
    draft.value.port = defaultPort(draft.value.engine, draft.value.tlsMode);
  }

  function enableSsl(enabled: boolean) {
    const previous = draft.value.tlsMode;
    draft.value.tlsMode = enabled ? "verify-full" : "disable";
    if (!enabled) draft.value.caCertificatePem = null;
    // ClickHouse answers HTTP and HTTPS on different ports. Move the port only
    // when it is still the default for the mode being left, never a typed one.
    if (
      draft.value.engine === "clickhouse" &&
      draft.value.port === defaultPort("clickhouse", previous)
    )
      draft.value.port = defaultPort("clickhouse", draft.value.tlsMode);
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
              // The method the user's own client offers first, and the one
              // that needs no file chosen before it can be tried.
              auth: "password",
              privateKeyPath: "",
            };
      }
      // Restored settings are the profile's own again, so a saved passphrase
      // is keepable again; a profile without one still has nothing to keep.
      forgetSshPassphrase.value = false;
    } else {
      if (draft.value.ssh) sshAside.value = { ...draft.value.ssh };
      draft.value.ssh = null;
      sshPassphraseValue.value = "";
      forgetSshPassphrase.value = false;
    }
  }

  // Rust refuses a key path a password login would not use, so the path is put
  // aside rather than sent — and given back if the method is switched again.
  function changeSshAuth(auth: SshAuth) {
    const ssh = draft.value.ssh;
    if (!ssh || ssh.auth === auth) return;
    if (auth === "password") {
      sshKeyPathAside.value = ssh.privateKeyPath;
      ssh.privateKeyPath = "";
    } else if (!ssh.privateKeyPath) {
      ssh.privateKeyPath = sshKeyPathAside.value;
    }
    ssh.auth = auth;
    // The stored secret belongs to the method it was entered for; a switch is
    // never a decision to send it to the other one.
    sshPassphraseValue.value = "";
    forgetSshPassphrase.value = false;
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

  /**
   * Ask the server which databases it has. It connects, so it takes the same
   * secret decisions a test does — a stored password is used as it stands, and
   * one typed here is used before it is saved.
   */
  async function loadDatabases() {
    if (options.busy.value || !options.desktop.value || loadingDatabases.value)
      return;
    databasesError.value = "";
    loadingDatabases.value = true;
    try {
      const request = connectionPayload(
        draft.value,
        passwordMode.value,
        passwordValue.value,
        sshPassphraseMode.value,
        sshPassphraseValue.value,
      );
      const offered = await options.listDatabases(
        request.draft,
        request.password,
        request.sshPassphrase,
      );
      if (offered) offeredDatabases.value = offered;
    } catch (error) {
      // Reported next to the list rather than in the form's own error line:
      // the profile still saves without ever loading it.
      databasesError.value = errorText(error);
    } finally {
      loadingDatabases.value = false;
    }
  }

  /**
   * Show every database, or start from the one queries run in. Unticking the
   * last database empties the list, which is the same state again — the tree
   * is never left with nothing in it.
   */
  function chooseAllDatabases(all: boolean) {
    if (all) {
      draft.value.databases = [];
      return;
    }
    const session = draft.value.database.trim();
    draft.value.databases = session ? [session] : [];
  }

  function chooseDatabase(name: string, chosen: boolean) {
    const kept = chosenDatabases(draft.value).filter(
      (database) => database !== name,
    );
    draft.value.databases = chosen ? [...kept, name].sort() : kept;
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

  async function open(
    profile?: ConnectionProfile,
    engine?: Engine,
    folder?: string,
  ) {
    if (options.busy.value) return;
    original.value = profile ?? null;
    draft.value = draftFromProfile(profile, engine, folder);
    sshAside.value = null;
    sshKeyPathAside.value = "";
    passwordValue.value = "";
    sshPassphraseValue.value = "";
    forgetPassword.value = false;
    forgetSshPassphrase.value = false;
    historyRecorded.value = false;
    clearHistoryOnSave.value = false;
    formError.value = "";
    tested.value = "";
    offeredDatabases.value = [];
    databasesError.value = "";
    databaseFilter.value = "";
    loadingDatabases.value = false;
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
    forgetPassword.value = false;
    forgetSshPassphrase.value = false;
    sshAside.value = null;
    sshKeyPathAside.value = "";
    original.value = null;
    tested.value = "";
    formError.value = "";
    offeredDatabases.value = [];
    databasesError.value = "";
    databaseFilter.value = "";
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
    passwordValue,
    sshPassphraseValue,
    forgetPassword,
    forgetSshPassphrase,
    passwordMode,
    sshPassphraseMode,
    passwordSaved,
    sshPassphraseSaved,
    passwordPlaceholder,
    sshPassphrasePlaceholder,
    namePlaceholder,
    summary,
    transportNote,
    formError,
    tested,
    targetChanged,
    sshTargetChanged,
    sshEnabled,
    sshAuth,
    sshUsesPassword,
    sshSecretLabel,
    useSsl,
    clearHistoryOffered,
    clearHistoryOnSave,
    allDatabases,
    databaseChoices,
    databaseFilter,
    databasesError,
    loadingDatabases,
    chooseAllDatabases,
    chooseDatabase,
    loadDatabases,
    changeEngine,
    enableSsl,
    enableSsh,
    changeSshAuth,
    enableHistory,
    openSshKeyPicker,
    open,
    closeForm,
    validate,
    save,
    runTest,
  };
}
