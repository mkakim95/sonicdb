<script setup lang="ts">
import type { AwsCaBundle } from "../../connections/types";
import type { useConnectionForm } from "../../connections/useConnectionForm";
import type { useConnectionAwsFields } from "../../connections/useConnectionAwsFields";

const props = defineProps<{
  form: ReturnType<typeof useConnectionForm>;
  awsFields: ReturnType<typeof useConnectionAwsFields>;
  desktop: boolean;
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
  enableSsh,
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

const ticked = (event: Event) =>
  (event.target as HTMLInputElement | null)?.checked ?? false;
</script>

<template>
  <div class="connection-section connection-wide">
    <h3>SSH and TLS</h3>
    <div class="connection-section-fields">
      <template v-if="draft.aws || draft.ssm">
        <label class="connection-wide"
          >Connection route
          <select
            :value="route"
            @change="setRoute(($event.target as HTMLSelectElement).value)"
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
              draft.aws?.region || endpoint?.region || 'Optional override'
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
        <p v-if="sshAuth === 'agent'" class="connection-wide connection-help">
          SonicDB asks the agent to sign the login. No key or passphrase is read
          or saved.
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
          <option value="verify-full">Verify certificate and hostname</option>
          <option value="verify-ca">Verify certificate only</option>
          <option v-if="!iam" value="require">
            Encrypt only, no verification
          </option>
        </select>
      </label>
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
          (caSelection === 'custom' || (!draft.aws && caSelection === 'none'))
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
          (caSelection === 'custom' || (!draft.aws && caSelection === 'none'))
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
    </div>
  </div>
</template>
