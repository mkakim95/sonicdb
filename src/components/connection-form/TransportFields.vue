<script setup lang="ts">
import ConnectionField from "./ConnectionField.vue";
import ConnectionPathField from "./ConnectionPathField.vue";
import AwsResourcePicker from "./AwsResourcePicker.vue";
import AwsSessionStatus from "../AwsSessionStatus.vue";
import type { AwsManagedNode } from "../../ipc/generated/AwsManagedNode";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import ConnectionSection from "./ConnectionSection.vue";
import { listKubeContexts } from "../../connections/api";
import { awsEndpoint } from "../../connections/aws";
import type { AwsCaBundle, KubeContextSummary } from "../../connections/types";
import type { useConnectionForm } from "../../connections/useConnectionForm";
import type { useConnectionAwsFields } from "../../connections/useConnectionAwsFields";

const props = defineProps<{
  form: ReturnType<typeof useConnectionForm>;
  awsFields: ReturnType<typeof useConnectionAwsFields>;
  desktop: boolean;
  awsAvailable: boolean;
  busy: boolean;
}>();
const {
  original,
  draft,
  sshPassphraseValue,
  forgetSshPassphrase,
  sshPassphraseMode,
  sshPassphraseSaved,
  sshPassphrasePlaceholder,
  transportNote,
  sshTargetChanged,
  sshEnabled,
  sshUsesPassword,
  sshAuth,
  sshSecretLabel,
  useSsl,
  route,
  setRoute,
  loadCaCertificate,
  enableSsl,
  chooseTlsMode,
  changeSshAuth,
  openSshKeyPicker,
  openClientCertificatePicker,
  openClientKeyPicker,
} = props.form;
const {
  iam,
  endpoint,
  awsProfiles,
  profilesError,
  choosesAwsProfile,
  caSelection,
  changeCa,
} = props.awsFields;

const ssmProfile = computed(
  () => draft.value.ssm?.awsProfile || draft.value.aws?.profile || "",
);
const ssmRegion = computed(
  () =>
    draft.value.ssm?.region ||
    draft.value.aws?.region ||
    awsEndpoint(draft.value.host)?.region ||
    endpoint.value?.region ||
    "",
);
function chooseSsmNode(node: AwsManagedNode) {
  if (!draft.value.ssm) return;
  draft.value.ssm.target = node.id;
  draft.value.ssm.region = node.region;
}

const showSecret = ref(false);
watch(sshPassphraseValue, (value) => {
  if (!value) showSecret.value = false;
});
watch([sshAuth, route], () => {
  showSecret.value = false;
});

// Contexts come from the user's kubeconfig through kubectl, which redacts
// credentials; only names are shown.
const kubeContexts = ref<KubeContextSummary[]>([]);
const kubeContextsError = ref("");
let kubeRequest = 0;
async function loadKubeContexts() {
  const kube = draft.value.kube;
  if (!props.desktop || !kube) return;
  const request = ++kubeRequest;
  kubeContextsError.value = "";
  try {
    const contexts = await listKubeContexts(
      kube.kubeconfig.trim(),
      kube.kubectlPath.trim(),
    );
    if (request === kubeRequest) kubeContexts.value = contexts ?? [];
  } catch (error) {
    if (request === kubeRequest) {
      kubeContexts.value = [];
      kubeContextsError.value =
        typeof error === "string"
          ? error
          : "Could not read Kubernetes contexts.";
    }
  }
}
watch(
  () => route.value === "kube",
  (kube) => {
    if (kube) void loadKubeContexts();
    else kubeRequest++;
  },
  { immediate: true },
);
// A different kubeconfig or kubectl lists different contexts. Wait for the
// typing to settle rather than starting kubectl on every keystroke.
let kubeReload: ReturnType<typeof setTimeout> | undefined;
watch(
  () => [draft.value.kube?.kubeconfig, draft.value.kube?.kubectlPath],
  (next, previous) => {
    clearTimeout(kubeReload);
    if (route.value !== "kube" || next.join() === previous?.join()) return;
    kubeReload = setTimeout(() => void loadKubeContexts(), 600);
  },
);
onBeforeUnmount(() => clearTimeout(kubeReload));
const chosenKubeContext = computed(() => {
  const name = draft.value.kube?.context.trim();
  return kubeContexts.value.find((context) =>
    name ? context.name === name : context.current,
  );
});

const ticked = (event: Event) =>
  (event.target as HTMLInputElement | null)?.checked ?? false;

function changeIamEndpointPort(event: Event) {
  const input = event.target as HTMLInputElement;
  draft.value.iamEndpointPort =
    input.value === "" && !input.validity.badInput ? null : input.valueAsNumber;
}
</script>

<template>
  <ConnectionSection
    title="Route &amp; SSH"
    :expanded="
      Boolean(
        original?.ssh ||
        original?.ssm ||
        original?.kube ||
        original?.redshiftDataApi,
      )
    "
    :detail="
      route === 'redshiftDataApi'
        ? 'Redshift Data API'
        : route === 'ssh'
          ? 'SSH tunnel'
          : route === 'ssm'
            ? 'AWS SSM'
            : route === 'kube'
              ? 'Kubernetes'
              : 'Direct'
    "
  >
    <ConnectionField
      class="connection-wide"
      field="route"
      :issues="form.fieldIssues.value"
      v-slot="{ inputAttrs }"
      >Connection route
      <select
        v-bind="inputAttrs"
        :value="route"
        @change="setRoute(($event.target as HTMLSelectElement).value)"
      >
        <option value="direct">Direct</option>
        <option value="ssh">SSH tunnel</option>
        <option v-if="draft.engine !== 'clickhouse'" value="ssm">
          AWS SSM port forwarding
        </option>
        <option value="kube">Kubernetes port forwarding (kubectl)</option>
        <option v-if="draft.engine === 'redshift'" value="redshiftDataApi">
          Redshift Data API (HTTPS)
        </option>
      </select>
    </ConnectionField>
    <template v-if="draft.kube">
      <ConnectionField
        field="kubeContext"
        :issues="form.fieldIssues.value"
        v-slot="{ inputAttrs }"
        >Kubernetes context
        <input
          v-bind="inputAttrs"
          v-model.trim="draft.kube.context"
          list="sonicdb-kube-contexts"
          :placeholder="
            kubeContexts.find((context) => context.current)?.name ??
            'Current context'
          "
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
        />
      </ConnectionField>
      <ConnectionField
        field="kubeNamespace"
        :issues="form.fieldIssues.value"
        v-slot="{ inputAttrs }"
        >Namespace
        <input
          v-bind="inputAttrs"
          v-model.trim="draft.kube.namespace"
          :placeholder="chosenKubeContext?.namespace ?? 'default'"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
        />
      </ConnectionField>
      <datalist id="sonicdb-kube-contexts">
        <option
          v-for="context in kubeContexts"
          :key="context.name"
          :value="context.name"
          :label="
            [context.current ? 'current' : '', context.namespace]
              .filter(Boolean)
              .join(' · ')
          "
        />
      </datalist>
      <ConnectionField
        class="connection-wide"
        field="kubeTarget"
        :issues="form.fieldIssues.value"
        v-slot="{ inputAttrs }"
        >Pod, service or label selector
        <input
          v-bind="inputAttrs"
          v-model.trim="draft.kube.target"
          placeholder="svc/postgres, pod/postgres-0 or app=postgres"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
        />
      </ConnectionField>
      <ConnectionPathField
        class="connection-wide"
        field="kubeconfig"
        label="Kubeconfig file"
        picker-label="Choose kubeconfig"
        placeholder="Default (KUBECONFIG or ~/.kube/config)"
        v-model="draft.kube.kubeconfig"
        :issues="form.fieldIssues.value"
        :disabled="busy || !desktop"
        @choose="form.openConnectionPathPicker('kubeconfig')"
      />
      <p class="connection-wide connection-help">
        Port is the remote port on the pod or service. Enter the database
        hostname in Host to use it for TLS verification and AWS IAM. SonicDB
        chooses a free local port and stops the forward when idle.
      </p>
      <p
        v-if="kubeContextsError"
        class="connection-wide connection-help"
        role="status"
      >
        {{ kubeContextsError }}
      </p>
    </template>
    <template v-if="draft.ssm">
      <ConnectionField
        class="connection-wide"
        field="ssmTarget"
        :issues="form.fieldIssues.value"
        v-slot="{ inputAttrs }"
        >SSM managed node
        <input
          v-bind="inputAttrs"
          v-model.trim="draft.ssm.target"
          placeholder="i-… or mi-…"
          spellcheck="false"
        />
      </ConnectionField>
      <ConnectionField
        field="ssmRegion"
        :issues="form.fieldIssues.value"
        v-slot="{ inputAttrs }"
        >SSM region
        <input
          v-bind="inputAttrs"
          v-model.trim="draft.ssm.region"
          :placeholder="
            draft.aws?.region ||
            awsEndpoint(draft.host)?.region ||
            endpoint?.region ||
            'Optional override'
          "
          spellcheck="false"
        />
      </ConnectionField>
      <label
        >SSM AWS profile
        <input
          v-model.trim="draft.ssm.awsProfile"
          list="sonicdb-aws-profiles"
          :placeholder="draft.aws?.profile || 'Optional override'"
          spellcheck="false"
        />
      </label>
      <AwsSessionStatus
        v-if="awsAvailable && (!draft.aws || ssmProfile !== draft.aws.profile)"
        class="connection-wide"
        :profile="ssmProfile"
      />
      <AwsResourcePicker
        v-if="awsAvailable"
        :profile="ssmProfile"
        :region="ssmRegion"
        @node="chooseSsmNode"
      />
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
        <ConnectionField
          class="connection-grow"
          field="sshHost"
          :issues="form.fieldIssues.value"
          v-slot="{ inputAttrs }"
          >SSH host<input
            v-bind="inputAttrs"
            v-model="draft.ssh!.host"
            placeholder="bastion.example.com"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
        /></ConnectionField>
        <ConnectionField
          class="connection-port"
          field="sshPort"
          :issues="form.fieldIssues.value"
          v-slot="{ inputAttrs }"
          >SSH port<input
            v-model.number="draft.ssh!.port"
            v-bind="inputAttrs"
            name="ssh-port"
            type="number"
            min="1"
            max="65535"
        /></ConnectionField>
      </div>
      <ConnectionField
        class="connection-wide connection-nested"
        field="sshUsername"
        :issues="form.fieldIssues.value"
        v-slot="{ inputAttrs }"
        >SSH username<input
          v-bind="inputAttrs"
          v-model="draft.ssh!.username"
          placeholder="root"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
      /></ConnectionField>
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
      <ConnectionField
        v-if="sshAuth === 'privateKey'"
        class="connection-wide connection-nested"
        field="sshKey"
        :issues="form.fieldIssues.value"
        v-slot="{ inputAttrs }"
        >SSH private key
        <div class="connection-inline-input">
          <input
            v-model="draft.ssh!.privateKeyPath"
            v-bind="inputAttrs"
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
        </div>
      </ConnectionField>
      <ConnectionPathField
        v-if="sshAuth === 'agent'"
        class="connection-wide connection-nested"
        field="sshSocket"
        label="Agent socket"
        picker-label="Choose SSH agent socket"
        name="ssh-agent-socket"
        placeholder="Leave empty to use SSH_AUTH_SOCK"
        v-model="draft.ssh!.agentSocketPath"
        :issues="form.fieldIssues.value"
        :disabled="busy || !desktop"
        @choose="form.openConnectionPathPicker('sshAgentSocket')"
      />
      <p v-if="sshAuth === 'agent'" class="connection-wide connection-help">
        SonicDB asks the agent to sign the login. No key or passphrase is read
        or saved.
      </p>
      <div
        v-if="sshAuth !== 'agent'"
        class="connection-wide connection-row connection-nested"
      >
        <ConnectionField
          class="connection-grow"
          field="sshSecret"
          :issues="form.fieldIssues.value"
          v-slot="{ inputAttrs }"
          >{{ sshSecretLabel
          }}<input
            v-model="sshPassphraseValue"
            @input="forgetSshPassphrase = false"
            :type="showSecret ? 'text' : 'password'"
            v-bind="inputAttrs"
            name="ssh-passphrase"
            :placeholder="sshPassphrasePlaceholder"
            spellcheck="false"
            autocorrect="off"
            autocapitalize="off"
            autocomplete="new-password"
        /></ConnectionField>
        <button
          type="button"
          class="secondary-button connection-row-button"
          :aria-label="(showSecret ? 'Hide ' : 'Show ') + sshSecretLabel"
          :disabled="!sshPassphraseValue"
          :aria-pressed="showSecret"
          @click="showSecret = !showSecret"
        >
          {{ showSecret ? "Hide" : "Show" }}
        </button>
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
        {{ sshUsesPassword ? "password" : "passphrase" }} again — the tunnel
        settings changed.
      </p>
    </template>
    <p
      v-if="original && !sshEnabled && original.hasSshPassphrase"
      class="connection-wide connection-help"
    >
      Saving without the tunnel removes the saved SSH credential.
    </p>
  </ConnectionSection>
  <ConnectionSection
    v-if="!draft.redshiftDataApi"
    title="TLS / SSL"
    :expanded="
      Boolean(
        original &&
        (original.tlsMode !== 'disable' ||
          original.endpointHostname ||
          original.iamEndpointPort != null),
      )
    "
    :detail="useSsl ? draft.tlsMode : 'Off'"
  >
    <ConnectionField
      class="connection-wide"
      checkbox
      field="tlsEnabled"
      :issues="form.fieldIssues.value"
      v-slot="{ inputAttrs }"
    >
      <input
        type="checkbox"
        v-bind="inputAttrs"
        :checked="useSsl"
        :disabled="iam || !!draft.ssm"
        @change="enableSsl(ticked($event))"
      />
      Use SSL
    </ConnectionField>
    <ConnectionField
      v-if="useSsl && !draft.ssm"
      class="connection-wide connection-nested"
      field="tlsMode"
      :issues="form.fieldIssues.value"
      v-slot="{ inputAttrs }"
    >
      Certificate check<select
        v-bind="inputAttrs"
        :value="draft.tlsMode"
        @change="
          chooseTlsMode(
            ($event.target as HTMLSelectElement).value as
              'verify-full' | 'verify-ca' | 'require',
          )
        "
      >
        <option value="verify-full">Verify certificate and hostname</option>
        <option value="verify-ca">Verify certificate only</option>
        <option v-if="!iam" value="require">
          Encrypt only, no verification
        </option>
      </select>
    </ConnectionField>
    <ConnectionField
      v-if="draft.engine !== 'clickhouse' && (useSsl || draft.endpointHostname)"
      class="connection-wide connection-nested"
      field="endpointHostname"
      :issues="form.fieldIssues.value"
      v-slot="{ inputAttrs }"
    >
      Endpoint hostname
      <input
        v-bind="inputAttrs"
        v-model.trim="draft.endpointHostname"
        placeholder="Uses Host when blank"
        autocomplete="off"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
      />
    </ConnectionField>
    <ConnectionField
      v-if="
        draft.engine === 'postgresql' && (iam || draft.iamEndpointPort != null)
      "
      class="connection-wide connection-nested"
      field="iamEndpointPort"
      :issues="form.fieldIssues.value"
      v-slot="{ inputAttrs }"
    >
      IAM endpoint port
      <input
        v-bind="inputAttrs"
        type="number"
        min="1"
        max="65535"
        :value="draft.iamEndpointPort ?? ''"
        :placeholder="String(draft.port)"
        @input="changeIamEndpointPort"
      />
    </ConnectionField>
    <p
      v-if="
        draft.engine === 'postgresql' && (iam || draft.iamEndpointPort != null)
      "
      class="connection-wide connection-nested connection-help"
    >
      Enter the RDS or Aurora port if the forward uses a different port.
    </p>
    <label
      v-if="
        useSsl && draft.tlsMode !== 'require' && draft.engine !== 'clickhouse'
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
        (draft.engine === 'clickhouse' || caSelection === 'custom')
      "
      class="connection-wide connection-nested"
      >CA certificate (PEM)<textarea
        v-model="draft.caCertificatePem"
        rows="3"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        :placeholder="
          draft.engine === 'clickhouse'
            ? 'Optional — leave empty to use the system trust store'
            : 'Paste the PEM certificate'
        "
      ></textarea>
    </label>
    <div
      v-if="
        useSsl &&
        draft.tlsMode !== 'require' &&
        (draft.engine === 'clickhouse' || caSelection === 'custom')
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
      <ConnectionField
        class="connection-wide connection-nested"
        field="clientCertificate"
        :issues="form.fieldIssues.value"
        v-slot="{ inputAttrs }"
        >Client certificate
        <div class="connection-inline-input">
          <input
            v-model="draft.clientCertificatePath"
            v-bind="inputAttrs"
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
      </ConnectionField>
      <ConnectionField
        class="connection-wide connection-nested"
        field="clientKey"
        :issues="form.fieldIssues.value"
        v-slot="{ inputAttrs }"
        >Client key (PKCS#8)
        <div class="connection-inline-input">
          <input
            v-model="draft.clientKeyPath"
            v-bind="inputAttrs"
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
      </ConnectionField>
      <p class="connection-wide connection-help">
        Optional. Both files are read when connecting and never copied.
      </p>
      <label
        v-if="draft.engine === 'clickhouse'"
        class="connection-wide connection-checkbox"
      >
        <input v-model="draft.clientCertificateAuth" type="checkbox" />Use
        certificate to log in to ClickHouse
      </label>
      <p
        v-if="draft.engine === 'clickhouse' && !draft.clientCertificateAuth"
        class="connection-wide connection-help"
      >
        The identity is used for TLS; the database login uses your password.
      </p>
    </template>
    <p v-if="transportNote" class="connection-wide connection-transport-note">
      {{ transportNote }}
    </p>
  </ConnectionSection>
</template>
