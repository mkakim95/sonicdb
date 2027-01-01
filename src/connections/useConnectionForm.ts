import { useModalDialog } from "../platform/useModalDialog";
import { computed, nextTick, onScopeDispose, type Ref, ref, watch } from "vue";
import {
  cancelConnectionTest,
  chooseSshPrivateKey,
  chooseClientTlsFile,
  chooseConnectionPath,
  readCaCertificateFile,
  type ConnectionPathKind,
} from "./api";
import {
  awsEndpoint,
  awsSettings,
  databaseEndpointHostname,
  usesAwsDatabaseCredentials,
  usesIam,
} from "./aws";
import { useDatabasePicker } from "./useDatabasePicker";
import { parseConnectionUrl } from "./connectionUrl";
import { emptyKubeSettings, kubeRouteLabel } from "./kube";
import { historyApi, profileHasHistory } from "../queries/history";
import { errorText } from "../connections/errors";
import {
  connectionPayload,
  connectionSshTargetChanged,
  connectionTargetChanged,
  defaultPort,
  derivedConnectionName,
  draftFromProfile,
  emptyDraft,
  connectionFieldIssues,
  type PasswordMode,
} from "./form";
import type {
  ConnectionDraft,
  ConnectionProfile,
  Engine,
  ConnectionPreset,
  SsmSettings,
  KubeSettings,
  ConnectionTestResult,
  PasswordChange,
  SaveConnectionResult,
  SshAuth,
  SshSettings,
  TlsMode,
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
    probeId?: string,
  ) => Promise<ConnectionTestResult | undefined>;
  listDatabases: (
    draft: ConnectionDraft,
    password: PasswordChange,
    sshPassphrase?: PasswordChange,
  ) => Promise<string[] | undefined>;
}) {
  const formDialog = ref<HTMLDialogElement | null>(null);
  const modal = useModalDialog(formDialog);
  const original = ref<ConnectionProfile | null>(null);
  const draft = ref<ConnectionDraft>(emptyDraft("postgresql"));
  const passwordValue = ref("");
  const sshPassphraseValue = ref("");
  // A saved secret is kept unless the user says otherwise, which is one
  // button rather than a vocabulary of keep, replace and forget.
  const forgetPassword = ref(false);
  const forgetSshPassphrase = ref(false);
  const formError = ref("");
  const showFieldIssues = ref(false);
  const validationAttempt = ref(0);
  const tested = ref("");
  const connectionUrl = ref("");
  const urlExpanded = ref(false);
  const urlError = ref("");
  const urlNotices = ref<string[]>([]);
  const testing = ref(false);
  const saving = ref(false);
  let formGeneration = 0,
    probeRevision = 0;
  const cancellingTest = ref(false),
    testNotice = ref("");
  let activeProbe: string | null = null;
  onScopeDispose(() => {
    const id = activeProbe;
    activeProbe = null;
    if (id) void cancelConnectionTest(id).catch(() => {});
  }, true);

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
  const useSsl = computed(() => draft.value.tlsMode !== "disable");
  const passwordSaved = computed(() => Boolean(original.value?.hasPassword));
  const sshPassphraseSaved = computed(() =>
    Boolean(original.value?.hasSshPassphrase),
  );

  // What the store is told to do with each secret, read off the fields the
  // user can see: something typed replaces, a cleared field keeps what is
  // stored, and the Forget button removes it.
  const passwordMode = computed<PasswordMode>(() =>
    usesAwsDatabaseCredentials(draft.value)
      ? "forget"
      : passwordValue.value
        ? "replace"
        : passwordSaved.value && !forgetPassword.value
          ? "keep"
          : "forget",
  );
  // Saving without the tunnel has nothing to hold a passphrase for, so
  // unticking the box is itself the decision to drop it.
  const sshPassphraseMode = computed<PasswordMode>(() =>
    !sshEnabled.value || sshAuth.value === "agent"
      ? "forget"
      : sshPassphraseValue.value
        ? "replace"
        : sshPassphraseSaved.value && !forgetSshPassphrase.value
          ? "keep"
          : "forget",
  );
  const fieldIssues = computed(() =>
    showFieldIssues.value
      ? [
          ...connectionFieldIssues(
            draft.value,
            passwordMode.value,
            passwordValue.value,
            original.value,
            sshPassphraseMode.value,
            sshPassphraseValue.value,
          ),
        ]
      : [],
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
    if (current.redshiftDataApi) {
      const target = derivedConnectionName(current);
      return target
        ? `${target}${current.database ? ` / ${current.database}` : ""} through Redshift Data API`
        : "";
    }
    const host = current.host.trim();
    if (!host) return "";
    const scheme =
      current.engine !== "clickhouse"
        ? current.engine
        : current.tlsMode !== "disable"
          ? "https"
          : "http";
    const username = current.username.trim();
    const database = current.database.trim();
    const displayHost =
      host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const target = `${scheme}://${username ? `${username}@` : ""}${displayHost}:${current.port}${database ? `/${database}` : ""}`;
    if (current.ssm) return `${target} through AWS SSM`;
    if (current.kube)
      return `${target} through kubectl port-forward (${kubeRouteLabel(current.kube)})`;
    const ssh = current.ssh;
    if (!ssh) return target;
    const bastion = ssh.host.trim();
    if (!bastion) return `${target} through an SSH tunnel`;
    return `${target} through ${ssh.username.trim() ? `${ssh.username.trim()}@` : ""}${bastion}:${ssh.port}`;
  });

  // DESIGN section 11 forbids disabling verification silently. The tick box is
  // the choice; this line is the form saying out loud what the choice means.
  const transportNote = computed(() => {
    if (draft.value.redshiftDataApi) return "";
    if (draft.value.ssm)
      return "AWS SSM requires certificate and hostname verification.";
    if (draft.value.kube && !useSsl.value)
      return "kubectl encrypts this connection to the Kubernetes API server; it is not encrypted inside the cluster.";
    if (draft.value.tlsMode === "require")
      return "This connection is encrypted, but the server's identity is not verified.";
    if (draft.value.tlsMode === "verify-ca")
      return "The server certificate is verified, but its hostname is not checked.";
    if (useSsl.value) return "";
    return sshEnabled.value
      ? "SSH encrypts the connection to the bastion. The database connection beyond it has TLS off."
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
  const ssmAside = ref<SsmSettings | null>(null);
  const kubeAside = ref<KubeSettings | null>(null);
  const route = computed(() =>
    draft.value.redshiftDataApi
      ? "redshiftDataApi"
      : draft.value.ssm
        ? "ssm"
        : draft.value.kube
          ? "kube"
          : sshEnabled.value
            ? "ssh"
            : "direct",
  );
  function setRoute(value: string) {
    const dataApi =
      value === "redshiftDataApi" && draft.value.engine === "redshift";
    draft.value.redshiftDataApi = dataApi || undefined;
    if (dataApi) {
      if (!draft.value.aws) enableAws(true);
      if (draft.value.aws) draft.value.aws.auth = "iam";
      changeAwsAuth();
    }
    enableSsh(value === "ssh");
    if (value === "kube") {
      draft.value.kube = kubeAside.value ?? emptyKubeSettings();
      // A fresh profile can use the loopback label until a TLS hostname is set.
      if (!draft.value.host.trim()) draft.value.host = "localhost";
    } else if (draft.value.kube) {
      kubeAside.value = { ...draft.value.kube };
      draft.value.kube = null;
    }
    if (value === "ssm") {
      draft.value.ssm = ssmAside.value ?? {
        target: "",
        region: "",
        awsProfile: "",
        pluginPath: "",
      };
      enableSsl(true);
    } else if (draft.value.ssm) {
      ssmAside.value = { ...draft.value.ssm };
      draft.value.ssm = null;
    }
  }
  function enableAws(enabled: boolean) {
    if (!enabled) {
      draft.value.aws = null;
      return;
    }
    const inferred = awsEndpoint(databaseEndpointHostname(draft.value));
    const service =
      draft.value.engine === "redshift"
        ? inferred?.service === "redshiftServerless"
          ? "redshiftServerless"
          : "redshiftProvisioned"
        : inferred?.service === "auroraPostgres"
          ? "auroraPostgres"
          : "rdsPostgres";
    draft.value.aws = awsSettings(service);
    if (!["verify-full", "verify-ca"].includes(draft.value.tlsMode))
      enableSsl(true);
    if (!draft.value.caCertificatePem)
      draft.value.awsCaBundle =
        draft.value.engine === "redshift" ? "awsRedshift" : "awsRds";
  }
  function changeAwsAuth() {
    if (usesAwsDatabaseCredentials(draft.value)) passwordValue.value = "";
    if (
      usesIam(draft.value) &&
      !["verify-full", "verify-ca"].includes(draft.value.tlsMode)
    )
      enableSsl(true);
  }

  async function loadCaCertificate() {
    const generation = formGeneration;
    try {
      const value = await readCaCertificateFile();
      if (value && generation === formGeneration && useSsl.value) {
        draft.value.caCertificatePem = value;
        draft.value.awsCaBundle = "none";
      }
    } catch (error) {
      if (generation === formGeneration) formError.value = errorText(error);
    }
  }

  const {
    allDatabases,
    databaseChoices,
    databaseFilter,
    databasesError,
    loadingDatabases,
    chooseAllDatabases,
    chooseDatabase,
    loadDatabases,
    resetDatabases,
  } = useDatabasePicker({
    draft,
    desktop: options.desktop,
    busy: options.busy,
    listDatabases: () => {
      const request = prepareConnectionPayload();
      return options.listDatabases(
        request.draft,
        request.password,
        request.sshPassphrase,
      );
    },
  });
  const canImportUrl = computed(
    () =>
      !options.busy.value &&
      !testing.value &&
      !saving.value &&
      !loadingDatabases.value,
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
      formError.value = "";
    },
    { deep: true, flush: "sync" },
  );

  // These presentation fields are never used to establish the test connection.
  const probeSettings = computed(() =>
    JSON.stringify({
      ...draft.value,
      name: undefined,
      folder: undefined,
      readOnly: undefined,
    }),
  );
  watch(
    [
      probeSettings,
      passwordValue,
      sshPassphraseValue,
      forgetPassword,
      forgetSshPassphrase,
    ],
    () => {
      probeRevision++;
      tested.value = "";
      testNotice.value = "";
    },
    { flush: "sync" },
  );
  async function cancelTest() {
    const id = activeProbe;
    if (!id || cancellingTest.value) return;
    cancellingTest.value = true;
    try {
      await cancelConnectionTest(id);
    } catch (error) {
      if (activeProbe === id) {
        cancellingTest.value = false;
        formError.value = errorText(error);
      }
    }
  }

  function changeEngine() {
    if (draft.value.engine !== "redshift")
      draft.value.redshiftDataApi = undefined;
    if (draft.value.engine !== "postgresql") draft.value.iamEndpointPort = null;
    if (draft.value.engine === "redshift") enableAws(true);
    else if (draft.value.engine === "clickhouse") {
      draft.value.endpointHostname = null;
      setRoute(draft.value.ssh ? "ssh" : "direct");
      if (draft.value.aws) draft.value.aws = null;
      if (draft.value.awsCaBundle) draft.value.awsCaBundle = "none";
    } else if (draft.value.aws?.service.startsWith("redshift")) enableAws(true);
    if (draft.value.engine !== "clickhouse")
      draft.value.clientCertificateAuth = false;
    draft.value.port = defaultPort(draft.value.engine, draft.value.tlsMode);
    urlNotices.value = [];
  }

  function enableSsl(enabled: boolean) {
    urlNotices.value = [];
    const previous = draft.value.tlsMode;
    draft.value.tlsMode = enabled ? "verify-full" : "disable";
    if (!enabled) {
      draft.value.caCertificatePem = null;
      if (draft.value.awsCaBundle) draft.value.awsCaBundle = "none";
      draft.value.clientCertificatePath = "";
      draft.value.clientKeyPath = "";
      draft.value.clientCertificateAuth = false;
    }
    // ClickHouse answers HTTP and HTTPS on different ports. Move the port only
    // when it is still the default for the mode being left, never a typed one.
    if (
      draft.value.engine === "clickhouse" &&
      draft.value.port === defaultPort("clickhouse", previous)
    )
      draft.value.port = defaultPort("clickhouse", draft.value.tlsMode);
  }

  function chooseTlsMode(mode: Exclude<TlsMode, "disable">) {
    const previous = draft.value.tlsMode;
    urlNotices.value = [];
    draft.value.tlsMode = mode;
    if (mode === "require") {
      draft.value.caCertificatePem = null;
      if (draft.value.awsCaBundle) draft.value.awsCaBundle = "none";
    }
    if (
      draft.value.engine === "clickhouse" &&
      draft.value.port === defaultPort("clickhouse", previous)
    )
      draft.value.port = defaultPort("clickhouse", mode);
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
              agentSocketPath: "",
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
    if (ssh.auth === "privateKey" && auth !== "privateKey") {
      sshKeyPathAside.value = ssh.privateKeyPath;
      ssh.privateKeyPath = "";
    } else if (auth === "privateKey" && !ssh.privateKeyPath) {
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

  async function openClientFilePicker(
    field: "clientCertificatePath" | "clientKeyPath",
  ) {
    if (options.busy.value || !options.desktop.value || !useSsl.value) return;
    const generation = formGeneration;
    try {
      const chosen = await chooseClientTlsFile();
      if (chosen && generation === formGeneration && useSsl.value)
        draft.value[field] = chosen;
    } catch (error) {
      if (generation === formGeneration) formError.value = errorText(error);
    }
  }
  const openClientCertificatePicker = () =>
    openClientFilePicker("clientCertificatePath");
  const openClientKeyPicker = () => openClientFilePicker("clientKeyPath");

  let choosingPath = false;
  async function openConnectionPathPicker(kind: ConnectionPathKind) {
    if (choosingPath || options.busy.value || !options.desktop.value) return;
    const generation = formGeneration;
    const currentRoute = route.value;
    const current = draft.value;
    choosingPath = true;
    try {
      const chosen = await chooseConnectionPath(kind);
      if (
        !chosen ||
        generation !== formGeneration ||
        route.value !== currentRoute
      )
        return;
      if (kind === "kubeconfig" && current.kube)
        current.kube.kubeconfig = chosen;
      if (kind === "kubectl" && current.kube) current.kube.kubectlPath = chosen;
      if (kind === "sessionManagerPlugin" && current.ssm)
        current.ssm.pluginPath = chosen;
      if (kind === "sshAgentSocket" && current.ssh?.auth === "agent")
        current.ssh.agentSocketPath = chosen;
    } catch (error) {
      if (generation === formGeneration) formError.value = errorText(error);
    } finally {
      choosingPath = false;
    }
  }

  async function open(
    profile?: ConnectionProfile,
    engine?: Engine | ConnectionPreset,
    folder?: string,
  ) {
    if (options.busy.value) return;
    formGeneration++;
    showFieldIssues.value = false;
    original.value = profile ?? null;
    resetDatabases({ resetLoading: true });
    draft.value = draftFromProfile(profile, engine, folder);
    if (draft.value.ssm) enableSsl(true);
    sshAside.value = null;
    ssmAside.value = null;
    kubeAside.value = null;
    sshKeyPathAside.value = "";
    passwordValue.value = "";
    sshPassphraseValue.value = "";
    forgetPassword.value = false;
    forgetSshPassphrase.value = false;
    historyRecorded.value = false;
    clearHistoryOnSave.value = false;
    formError.value = "";
    tested.value = "";
    testNotice.value = "";
    connectionUrl.value = "";
    urlExpanded.value = false;
    urlError.value = "";
    urlNotices.value = [];
    await nextTick();
    modal.open();
  }

  function closeForm() {
    if (!options.busy.value && !saving.value && !testing.value) resetForm();
  }

  function resetForm() {
    formGeneration++;
    showFieldIssues.value = false;
    testNotice.value = "";
    modal.close();
    passwordValue.value = "";
    sshPassphraseValue.value = "";
    forgetPassword.value = false;
    forgetSshPassphrase.value = false;
    sshAside.value = null;
    ssmAside.value = null;
    kubeAside.value = null;
    sshKeyPathAside.value = "";
    original.value = null;
    tested.value = "";
    formError.value = "";
    connectionUrl.value = "";
    urlExpanded.value = false;
    urlError.value = "";
    urlNotices.value = [];
    resetDatabases();
  }
  function applyConnectionUrl(): boolean {
    if (!canImportUrl.value) return false;
    const result = parseConnectionUrl(connectionUrl.value);
    if (!result.ok) {
      urlError.value = result.message;
      return false;
    }
    const parsed = result.value;
    const editing = Boolean(original.value);
    const current = draft.value;
    if (
      editing &&
      current.ssm &&
      (parsed.engine === "clickhouse" || parsed.tlsMode !== "verify-full")
    ) {
      urlError.value =
        "This URL is incompatible with the AWS SSM route. Choose a compatible URL or change the route first.";
      return false;
    }
    const endpoint = awsEndpoint(parsed.host);
    const service =
      endpoint &&
      (parsed.engine === "redshift"
        ? endpoint.service.startsWith("redshift")
        : parsed.engine === "postgresql" &&
          endpoint.service.endsWith("Postgres"))
        ? endpoint.service
        : parsed.engine;
    const next = {
      ...emptyDraft(service),
      id: current.id,
      ...(editing && {
        ssh: current.ssh,
        ssm: current.ssm,
        kube: current.kube,
        queryTimeoutSeconds: current.queryTimeoutSeconds,
        databases: [...current.databases],
      }),
      name: draft.value.name,
      folder: draft.value.folder,
      historyEnabled: draft.value.historyEnabled,
      ...(current.privateSession && { privateSession: true }),
      readOnly: draft.value.readOnly,
      host: parsed.host,
      port: parsed.port,
      database: parsed.database,
      username: parsed.username,
      tlsMode: parsed.tlsMode,
      ...(parsed.tlsMode === "disable" &&
      (endpoint || parsed.engine === "redshift")
        ? { awsCaBundle: "none" as const }
        : {}),
      connectTimeoutSeconds: parsed.connectTimeoutSeconds,
    };
    formGeneration++;
    showFieldIssues.value = false;
    resetDatabases({ resetLoading: true });
    draft.value = next;
    passwordValue.value = parsed.password || "";
    if (!editing) {
      sshPassphraseValue.value = "";
      forgetSshPassphrase.value = false;
      sshAside.value = null;
      ssmAside.value = null;
      kubeAside.value = null;
      sshKeyPathAside.value = "";
    }
    if (!editing || parsed.password !== null)
      forgetPassword.value = parsed.password === "";
    urlExpanded.value = false;
    tested.value = "";
    formError.value = "";
    urlNotices.value = [...parsed.notices];
    urlError.value = "";
    connectionUrl.value = "";
    return true;
  }

  function validate() {
    formError.value = "";
    showFieldIssues.value = true;
    const valid = fieldIssues.value.length === 0;
    showFieldIssues.value = !valid;
    validationAttempt.value++;
    return valid;
  }

  function prepareConnectionPayload() {
    return connectionPayload(
      draft.value,
      passwordMode.value,
      passwordValue.value,
      sshPassphraseMode.value,
      sshPassphraseValue.value,
    );
  }

  async function save() {
    if (
      options.busy.value ||
      saving.value ||
      !options.desktop.value ||
      !validate()
    )
      return;
    saving.value = true;
    try {
      const request = prepareConnectionPayload();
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
    } finally {
      saving.value = false;
    }
  }

  async function runTest() {
    if (
      options.busy.value ||
      testing.value ||
      !options.desktop.value ||
      !validate()
    )
      return;
    testing.value = true;
    cancellingTest.value = false;
    testNotice.value = "";
    const generation = formGeneration,
      revision = probeRevision;
    const id = crypto.randomUUID();
    activeProbe = id;
    const request = prepareConnectionPayload();
    tested.value = "";
    try {
      const result = await options.testProfile(
        request.draft,
        request.password,
        request.sshPassphrase,
        id,
      );
      if (
        result &&
        activeProbe === id &&
        !cancellingTest.value &&
        generation === formGeneration &&
        revision === probeRevision
      )
        tested.value = `${result.message} (${result.elapsedMs} ms)`;
    } catch (error) {
      if (
        activeProbe === id &&
        !cancellingTest.value &&
        generation === formGeneration &&
        revision === probeRevision
      )
        formError.value = errorText(error);
    } finally {
      if (activeProbe === id) {
        if (cancellingTest.value && generation === formGeneration)
          testNotice.value = "Connection test canceled.";
        activeProbe = null;
        testing.value = false;
        cancellingTest.value = false;
      }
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
    fieldIssues,
    validationAttempt,
    testing,
    saving,
    tested,
    connectionUrl,
    urlExpanded,
    urlError,
    urlNotices,
    canImportUrl,
    applyConnectionUrl,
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
    route,
    setRoute,
    enableAws,
    changeAwsAuth,
    loadCaCertificate,
    enableSsl,
    chooseTlsMode,
    enableSsh,
    changeSshAuth,
    enableHistory,
    openSshKeyPicker,
    openConnectionPathPicker,
    openClientCertificatePicker,
    openClientKeyPicker,
    open,
    closeForm,
    validate,
    save,
    cancelTest,
    cancellingTest,
    testNotice,
    runTest,
  };
}
