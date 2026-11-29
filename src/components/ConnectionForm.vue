<script setup lang="ts">
import { QUERY_HISTORY_VISIBLE } from "../features";
import { computed, ref, toRef, watch } from "vue";
import { listAwsProfiles } from "../connections/api";
import { awsEndpoint, connectionLabel, usesIam } from "../connections/aws";
import type { AwsCaBundle, AwsProfileSummary } from "../connections/types";
import { useConnectionForm } from "../connections/useConnectionForm";
import type {
  ConnectionDraft,
  ConnectionTestResult,
  PasswordChange,
  SaveConnectionResult,
} from "../connections/types";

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
const {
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
  connectionUrl,
  urlExpanded,
  urlError,
  urlNotices,
  canImportUrl,
  applyConnectionUrl,
  targetChanged,
  sshTargetChanged,
  sshEnabled,
  sshUsesPassword,
  sshAuth,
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
  openClientCertificatePicker,
  openClientKeyPicker,
  open,
  closeForm,
  save,
  runTest,
} = useConnectionForm({
  desktop: toRef(props, "desktop"),
  busy: toRef(props, "busy"),
  saveProfile: props.saveProfile,
  testProfile: props.testProfile,
  listDatabases: props.listDatabases,
});
void formDialog;

// The engine was chosen in the New menu before this dialog opened, so the
// heading says it back: the select below is there to correct the choice, not
// to announce it.
const engineLabel = computed(() => connectionLabel(draft.value));
const iam = computed(() => usesIam(draft.value));
const endpoint = computed(() => awsEndpoint(draft.value.host));
const awsProfiles = ref<AwsProfileSummary[]>([]);
const profilesError = ref("");
const choosesAwsProfile = computed(() => iam.value || Boolean(draft.value.ssm));
let profileRequest = 0;
async function loadProfiles() {
  if (!props.desktop || !choosesAwsProfile.value) return;
  const request = ++profileRequest;
  try {
    const profiles = await listAwsProfiles();
    if (request === profileRequest) awsProfiles.value = profiles ?? [];
  } catch (error) {
    if (request === profileRequest)
      profilesError.value =
        typeof error === "string" ? error : "Could not read AWS profiles.";
  }
}
watch(choosesAwsProfile, (enabled) => {
  profilesError.value = "";
  if (enabled) void loadProfiles();
  else profileRequest++;
});

const chooseCustomCa = ref(false);
const caSelection = computed(() =>
  draft.value.caCertificatePem || chooseCustomCa.value
    ? "custom"
    : (draft.value.awsCaBundle ?? "none"),
);
function changeCa(value: AwsCaBundle | "custom") {
  chooseCustomCa.value = value === "custom";
  if (value !== "custom") draft.value.caCertificatePem = null;
  draft.value.awsCaBundle = value === "custom" ? "none" : value;
}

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
  chooseCustomCa.value = Boolean(profile?.caCertificatePem);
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
          <div class="connection-section connection-wide">
            <h3>Connection</h3>
            <div class="connection-section-fields">
              <div
                v-if="!original"
                class="connection-wide connection-url-import"
              >
                <button
                  type="button"
                  class="secondary-button"
                  :aria-expanded="urlExpanded"
                  @click="urlExpanded = !urlExpanded"
                >
                  Import URL
                </button>
                <template v-if="urlExpanded">
                  <p class="connection-help">
                    Applying a URL replaces connection settings.
                  </p>
                  <label class="connection-wide"
                    >Connection URL
                    <textarea
                      v-model="connectionUrl"
                      rows="2"
                      autocomplete="off"
                      spellcheck="false"
                      autocapitalize="off"
                      autocorrect="off"
                      placeholder="postgresql://user:password@host/database"
                    ></textarea>
                  </label>
                  <button
                    type="button"
                    class="secondary-button"
                    :disabled="!canImportUrl || !connectionUrl.trim()"
                    @click="applyConnectionUrl"
                  >
                    Apply URL
                  </button>
                  <p
                    v-if="urlError"
                    class="connection-url-error connection-form-error"
                    role="alert"
                  >
                    {{ urlError }}
                  </p>
                </template>
                <p
                  v-for="notice in urlNotices"
                  :key="notice"
                  class="connection-help"
                  role="status"
                >
                  {{ notice }}
                </p>
              </div>
              <label class="connection-wide"
                >Name<input
                  v-model="draft.name"
                  name="name"
                  :placeholder="namePlaceholder"
                  autocomplete="off"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck="false"
              /></label>
              <label class="connection-wide"
                >Engine<select v-model="draft.engine" @change="changeEngine">
                  <option value="postgresql">PostgreSQL</option>
                  <option value="redshift">Redshift</option>
                  <option value="clickhouse">ClickHouse</option>
                </select></label
              >
              <div class="connection-wide connection-row">
                <label class="connection-grow"
                  >Host<input
                    v-model="draft.host"
                    name="host"
                    placeholder="localhost"
                    autocomplete="off"
                    autocapitalize="off"
                    autocorrect="off"
                    spellcheck="false"
                /></label>
                <label class="connection-port"
                  >Port<input
                    v-model.number="draft.port"
                    name="port"
                    type="number"
                    min="1"
                    max="65535"
                /></label>
              </div>
              <label
                >{{
                  iam && draft.engine === "redshift"
                    ? "Database user (optional)"
                    : "Username"
                }}<input
                  :disabled="iam && draft.aws?.service === 'redshiftServerless'"
                  v-model="draft.username"
                  name="username"
                  autocomplete="off"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck="false"
              /></label>
              <label
                >Database<input
                  v-model="draft.database"
                  name="database"
                  autocomplete="off"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck="false"
              /></label>
              <div v-if="!iam" class="connection-wide connection-row">
                <label class="connection-grow"
                  >Password<input
                    v-model="passwordValue"
                    @input="forgetPassword = false"
                    type="password"
                    name="password"
                    :placeholder="passwordPlaceholder"
                    autocomplete="new-password"
                /></label>
                <button
                  v-if="passwordSaved"
                  type="button"
                  class="secondary-button connection-row-button"
                  @click="
                    passwordValue = '';
                    forgetPassword = !forgetPassword;
                  "
                >
                  {{ forgetPassword ? "Keep it" : "Forget it" }}
                </button>
              </div>
              <p
                v-if="
                  endpoint?.service === 'auroraPostgres' &&
                  draft.host.toLowerCase().includes('.cluster-ro-') &&
                  !draft.readOnly
                "
                class="connection-wide connection-help"
              >
                This Aurora reader endpoint serves read queries.
              </p>
              <p
                v-if="iam && passwordSaved"
                class="connection-wide connection-help"
              >
                Saving with IAM removes the database password from Keychain.
              </p>
              <p
                v-if="targetChanged && passwordMode === 'keep'"
                class="connection-wide connection-help"
              >
                Enter the password again — the connection target changed.
              </p>

              <label class="connection-wide connection-checkbox">
                <input type="checkbox" v-model="draft.readOnly" />
                Read-only connection
              </label>
              <p v-if="draft.readOnly" class="connection-wide connection-help">
                SQL writes, table editing and CSV import are disabled for this
                connection.
              </p>

              <label class="connection-wide connection-checkbox">
                <input
                  type="checkbox"
                  :checked="allDatabases"
                  @change="chooseAllDatabases(ticked($event))"
                />
                Show all databases in the explorer
              </label>
              <template v-if="!allDatabases">
                <div class="connection-wide connection-row connection-nested">
                  <label class="connection-grow"
                    >Databases shown<input
                      v-model="databaseFilter"
                      type="search"
                      name="database-filter"
                      placeholder="Filter this list"
                      autocomplete="off"
                      autocapitalize="off"
                      autocorrect="off"
                      spellcheck="false"
                  /></label>
                  <button
                    type="button"
                    class="secondary-button connection-row-button"
                    :disabled="busy || !desktop || loadingDatabases"
                    @click="loadDatabases"
                  >
                    {{ loadingDatabases ? "Loading…" : "Load from server" }}
                  </button>
                </div>
                <div
                  v-if="databaseChoices.length"
                  class="connection-wide connection-nested connection-database-list"
                  role="group"
                  aria-label="Databases shown in the explorer"
                >
                  <label
                    v-for="choice in databaseChoices"
                    :key="choice.name"
                    class="connection-checkbox"
                  >
                    <input
                      type="checkbox"
                      :checked="choice.chosen"
                      @change="chooseDatabase(choice.name, ticked($event))"
                    />
                    <span>{{ choice.name }}</span>
                    <span v-if="choice.session" class="connection-database-note"
                      >queries run here</span
                    >
                    <span
                      v-else-if="choice.missing"
                      class="connection-database-note"
                      >not on this server</span
                    >
                  </label>
                </div>
                <p
                  v-else
                  class="connection-wide connection-nested connection-help"
                >
                  Load the list from the server, or keep all databases.
                </p>
                <p
                  v-if="databasesError"
                  class="connection-wide connection-nested connection-form-error"
                  role="alert"
                >
                  {{ databasesError }}
                </p>
              </template>
            </div>
          </div>

          <div
            v-if="draft.engine !== 'clickhouse'"
            class="connection-section connection-wide"
          >
            <h3>AWS Configuration</h3>
            <div class="connection-section-fields">
              <label
                v-if="draft.engine === 'postgresql'"
                class="connection-wide connection-checkbox"
              >
                <input
                  type="checkbox"
                  :checked="!!draft.aws"
                  @change="enableAws(ticked($event))"
                />
                Configure Amazon RDS or Aurora
              </label>
              <template v-if="draft.aws">
                <label class="connection-wide"
                  >Deployment
                  <select v-model="draft.aws.service">
                    <template v-if="draft.engine === 'postgresql'">
                      <option value="rdsPostgres">Amazon RDS PostgreSQL</option>
                      <option value="auroraPostgres">
                        Amazon Aurora PostgreSQL
                      </option>
                    </template>
                    <template v-else>
                      <option value="redshiftProvisioned">
                        Provisioned cluster
                      </option>
                      <option value="redshiftServerless">
                        Serverless workgroup
                      </option>
                    </template>
                  </select>
                </label>
                <label class="connection-wide"
                  >Authentication
                  <select v-model="draft.aws.auth" @change="changeAwsAuth">
                    <option value="password">Username &amp; password</option>
                    <option value="iam">AWS IAM</option>
                  </select>
                </label>
                <template v-if="iam">
                  <p class="connection-wide connection-help">
                    IAM requires verified TLS. Temporary database credentials
                    refresh automatically.
                  </p>
                  <label
                    >AWS region
                    <input
                      v-model.trim="draft.aws.region"
                      :placeholder="endpoint?.region ?? 'us-east-1'"
                      spellcheck="false"
                    />
                  </label>
                  <label
                    >AWS profile
                    <input
                      v-model.trim="draft.aws.profile"
                      list="sonicdb-aws-profiles"
                      placeholder="Default credential chain"
                      spellcheck="false"
                    />
                  </label>
                  <label
                    v-if="draft.aws.service === 'redshiftProvisioned'"
                    class="connection-wide"
                    >Cluster identifier
                    <input
                      v-model.trim="draft.aws.clusterIdentifier"
                      :placeholder="
                        endpoint?.service === 'redshiftProvisioned'
                          ? endpoint.identifier
                          : ''
                      "
                      spellcheck="false"
                    />
                  </label>
                  <label
                    v-if="draft.aws.service === 'redshiftServerless'"
                    class="connection-wide"
                    >Workgroup name
                    <input
                      v-model.trim="draft.aws.workgroupName"
                      :placeholder="
                        endpoint?.service === 'redshiftServerless'
                          ? endpoint.identifier
                          : 'Optional for a custom domain'
                      "
                      spellcheck="false"
                    />
                  </label>
                  <template
                    v-if="
                      draft.aws.service === 'redshiftProvisioned' &&
                      draft.username.trim()
                    "
                  >
                    <label class="connection-wide connection-checkbox">
                      <input
                        v-model="draft.aws.autoCreateUser"
                        type="checkbox"
                      />
                      Auto-create database user
                    </label>
                    <label class="connection-wide"
                      >Database groups
                      <input
                        v-model="draft.aws.dbGroups"
                        placeholder="Optional, comma-separated"
                        spellcheck="false"
                      />
                    </label>
                  </template>
                </template>
              </template>
            </div>
          </div>
          <div class="connection-section connection-wide">
            <h3>SSH and TLS</h3>
            <div class="connection-section-fields">
              <template v-if="draft.aws || draft.ssm">
                <label class="connection-wide"
                  >Connection route
                  <select
                    :value="route"
                    @change="
                      setRoute(($event.target as HTMLSelectElement).value)
                    "
                  >
                    <option value="direct">Direct</option>
                    <option value="ssh">SSH tunnel</option>
                    <option value="ssm">AWS SSM port forwarding</option>
                  </select>
                </label>
              </template>
              <template v-else>
                <label class="connection-wide connection-checkbox">
                  <input
                    type="checkbox"
                    :checked="sshEnabled"
                    @change="enableSsh(ticked($event))"
                  />
                  Use SSH tunnel
                </label>
                <label
                  v-if="draft.engine === 'postgresql'"
                  class="connection-wide connection-checkbox"
                >
                  <input
                    type="checkbox"
                    @change="setRoute(ticked($event) ? 'ssm' : 'direct')"
                  />
                  Use AWS SSM port forwarding
                </label>
              </template>
              <template v-if="draft.ssm">
                <label class="connection-wide"
                  >SSM managed node
                  <input
                    v-model.trim="draft.ssm.target"
                    placeholder="i-… or mi-…"
                    spellcheck="false"
                  />
                </label>
                <label
                  >SSM region
                  <input
                    v-model.trim="draft.ssm.region"
                    :placeholder="
                      draft.aws?.region ||
                      endpoint?.region ||
                      'Optional override'
                    "
                    spellcheck="false"
                  />
                </label>
                <label
                  >SSM AWS profile
                  <input
                    v-model.trim="draft.ssm.awsProfile"
                    list="sonicdb-aws-profiles"
                    :placeholder="draft.aws?.profile || 'Optional override'"
                    spellcheck="false"
                  />
                </label>
              </template>
              <datalist v-if="choosesAwsProfile" id="sonicdb-aws-profiles">
                <option
                  v-for="profile in awsProfiles"
                  :key="profile.name"
                  :value="profile.name"
                  :label="
                    [profile.isSso ? 'SSO' : '', profile.region]
                      .filter(Boolean)
                      .join(' · ')
                  "
                />
              </datalist>
              <p
                v-if="profilesError"
                class="connection-wide connection-help"
                role="status"
              >
                {{ profilesError }}
              </p>
              <template v-if="sshEnabled">
                <div class="connection-wide connection-row connection-nested">
                  <label class="connection-grow"
                    >SSH host<input
                      v-model="draft.ssh!.host"
                      placeholder="bastion.example.com"
                      autocomplete="off"
                      autocapitalize="off"
                      autocorrect="off"
                      spellcheck="false"
                  /></label>
                  <label class="connection-port"
                    >SSH port<input
                      v-model.number="draft.ssh!.port"
                      name="ssh-port"
                      type="number"
                      min="1"
                      max="65535"
                  /></label>
                </div>
                <label class="connection-wide connection-nested"
                  >SSH username<input
                    v-model="draft.ssh!.username"
                    placeholder="root"
                    autocomplete="off"
                    autocapitalize="off"
                    autocorrect="off"
                    spellcheck="false"
                /></label>
                <label class="connection-wide connection-nested"
                  >Authentication<select
                    :value="draft.ssh!.auth"
                    @change="
                      changeSshAuth(
                        ($event.target as HTMLSelectElement).value as
                          'password' | 'privateKey' | 'agent',
                      )
                    "
                  >
                    <option value="password">Password</option>
                    <option value="privateKey">Private key</option>
                    <option value="agent">SSH agent</option>
                  </select></label
                >
                <label
                  v-if="sshAuth === 'privateKey'"
                  class="connection-wide connection-nested"
                  >SSH private key
                  <div class="connection-inline-input">
                    <input
                      v-model="draft.ssh!.privateKeyPath"
                      name="ssh-key-path"
                      autocomplete="off"
                      autocapitalize="off"
                      autocorrect="off"
                      spellcheck="false"
                      placeholder="/Users/you/.ssh/id_ed25519"
                    />
                    <button
                      type="button"
                      class="secondary-button"
                      @click="openSshKeyPicker"
                      :disabled="busy"
                    >
                      Choose…
                    </button>
                  </div></label
                >
                <label
                  v-if="sshAuth === 'agent'"
                  class="connection-wide connection-nested"
                  >Agent socket
                  <input
                    v-model="draft.ssh!.agentSocketPath"
                    name="ssh-agent-socket"
                    placeholder="Leave empty to use SSH_AUTH_SOCK"
                    autocomplete="off"
                    autocapitalize="off"
                    autocorrect="off"
                    spellcheck="false"
                  />
                </label>
                <p
                  v-if="sshAuth === 'agent'"
                  class="connection-wide connection-help"
                >
                  SonicDB asks the agent to sign the login. No key or passphrase
                  is read or saved.
                </p>
                <div
                  v-if="sshAuth !== 'agent'"
                  class="connection-wide connection-row connection-nested"
                >
                  <label class="connection-grow"
                    >{{ sshSecretLabel
                    }}<input
                      v-model="sshPassphraseValue"
                      @input="forgetSshPassphrase = false"
                      type="password"
                      name="ssh-passphrase"
                      :placeholder="sshPassphrasePlaceholder"
                      autocomplete="new-password"
                  /></label>
                  <button
                    v-if="sshPassphraseSaved"
                    type="button"
                    class="secondary-button connection-row-button"
                    @click="
                      sshPassphraseValue = '';
                      forgetSshPassphrase = !forgetSshPassphrase;
                    "
                  >
                    {{ forgetSshPassphrase ? "Keep it" : "Forget it" }}
                  </button>
                </div>
                <p
                  v-if="
                    sshAuth !== 'agent' &&
                    sshTargetChanged &&
                    sshPassphraseMode === 'keep'
                  "
                  class="connection-wide connection-help"
                >
                  Enter the
                  {{ sshUsesPassword ? "password" : "passphrase" }} again — the
                  tunnel settings changed.
                </p>
              </template>
              <p
                v-if="original && !sshEnabled && original.hasSshPassphrase"
                class="connection-wide connection-help"
              >
                Saving without the tunnel removes the saved SSH credential.
              </p>

              <label class="connection-wide connection-checkbox">
                <input
                  type="checkbox"
                  :checked="useSsl"
                  :disabled="iam || !!draft.ssm"
                  @change="enableSsl(ticked($event))"
                />
                Use SSL
              </label>
              <label
                v-if="useSsl && !draft.ssm"
                class="connection-wide connection-nested"
              >
                Certificate check<select
                  :value="draft.tlsMode"
                  @change="
                    chooseTlsMode(
                      ($event.target as HTMLSelectElement).value as
                        'verify-full' | 'verify-ca' | 'require',
                    )
                  "
                >
                  <option value="verify-full">
                    Verify certificate and hostname
                  </option>
                  <option value="verify-ca">Verify certificate only</option>
                  <option v-if="!iam" value="require">
                    Encrypt only, no verification
                  </option>
                </select>
              </label>
              <label
                v-if="
                  useSsl &&
                  draft.tlsMode !== 'require' &&
                  draft.engine !== 'clickhouse'
                "
                class="connection-wide connection-nested"
              >
                CA trust
                <select
                  :value="caSelection"
                  @change="
                    changeCa(
                      ($event.target as HTMLSelectElement).value as
                        AwsCaBundle | 'custom',
                    )
                  "
                >
                  <option value="none">System trust store</option>
                  <option value="awsRds">AWS RDS / Aurora CA bundle</option>
                  <option value="awsRedshift">AWS Redshift CA bundle</option>
                  <option value="custom">Custom CA certificate (PEM)</option>
                </select>
              </label>
              <label
                v-if="
                  useSsl &&
                  draft.tlsMode !== 'require' &&
                  (caSelection === 'custom' ||
                    (!draft.aws && caSelection === 'none'))
                "
                class="connection-wide connection-nested"
                >CA certificate (PEM)<textarea
                  v-model="draft.caCertificatePem"
                  rows="3"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck="false"
                  placeholder="Optional — leave empty to use the system trust store"
                ></textarea>
              </label>
              <div
                v-if="
                  useSsl &&
                  draft.tlsMode !== 'require' &&
                  (caSelection === 'custom' ||
                    (!draft.aws && caSelection === 'none'))
                "
                class="connection-wide connection-nested"
              >
                <button
                  type="button"
                  class="secondary-button"
                  :disabled="!desktop"
                  @click="loadCaCertificate"
                >
                  Load PEM file…
                </button>
              </div>
              <template v-if="useSsl">
                <label class="connection-wide connection-nested"
                  >Client certificate
                  <div class="connection-inline-input">
                    <input
                      v-model="draft.clientCertificatePath"
                      name="client-certificate"
                      placeholder="/Users/you/.postgresql/postgresql.crt"
                      autocomplete="off"
                      autocapitalize="off"
                      autocorrect="off"
                      spellcheck="false"
                    />
                    <button
                      type="button"
                      class="secondary-button"
                      :disabled="busy"
                      @click="openClientCertificatePicker"
                    >
                      Choose…
                    </button>
                  </div>
                </label>
                <label class="connection-wide connection-nested"
                  >Client key (PKCS#8)
                  <div class="connection-inline-input">
                    <input
                      v-model="draft.clientKeyPath"
                      name="client-key"
                      placeholder="/Users/you/.postgresql/postgresql.key"
                      autocomplete="off"
                      autocapitalize="off"
                      autocorrect="off"
                      spellcheck="false"
                    />
                    <button
                      type="button"
                      class="secondary-button"
                      :disabled="busy"
                      @click="openClientKeyPicker"
                    >
                      Choose…
                    </button>
                  </div>
                </label>
                <p class="connection-wide connection-help">
                  Optional. Both files are read when connecting and never
                  copied.
                </p>
                <label
                  v-if="draft.engine === 'clickhouse'"
                  class="connection-wide connection-checkbox"
                >
                  <input
                    v-model="draft.clientCertificateAuth"
                    type="checkbox"
                  />Use certificate to log in to ClickHouse
                </label>
                <p
                  v-if="
                    draft.engine === 'clickhouse' &&
                    !draft.clientCertificateAuth
                  "
                  class="connection-wide connection-help"
                >
                  The identity is used for TLS; the database login uses your
                  password.
                </p>
              </template>
              <p
                v-if="transportNote"
                class="connection-wide connection-transport-note"
              >
                {{ transportNote }}
              </p>
            </div>
          </div>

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
