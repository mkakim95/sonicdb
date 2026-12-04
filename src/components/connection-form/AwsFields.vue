<script setup lang="ts">
import ConnectionField from "./ConnectionField.vue";
import type { useConnectionForm } from "../../connections/useConnectionForm";
import type { useConnectionAwsFields } from "../../connections/useConnectionAwsFields";

const props = defineProps<{
  form: ReturnType<typeof useConnectionForm>;
  awsFields: ReturnType<typeof useConnectionAwsFields>;
}>();
const { draft, enableAws, changeAwsAuth } = props.form;
const { iam, endpoint } = props.awsFields;

const ticked = (event: Event) =>
  (event.target as HTMLInputElement | null)?.checked ?? false;
</script>

<template>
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
              <option value="auroraPostgres">Amazon Aurora PostgreSQL</option>
            </template>
            <template v-else>
              <option value="redshiftProvisioned">Provisioned cluster</option>
              <option value="redshiftServerless">Serverless workgroup</option>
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
            IAM requires verified TLS. Temporary database credentials refresh
            automatically.
          </p>
          <ConnectionField
            field="awsRegion"
            :issue="form.fieldIssue.value"
            v-slot="{ inputAttrs }"
            >AWS region
            <input
              v-bind="inputAttrs"
              v-model.trim="draft.aws.region"
              :placeholder="endpoint?.region ?? 'us-east-1'"
              spellcheck="false"
            />
          </ConnectionField>
          <label
            >AWS profile
            <input
              v-model.trim="draft.aws.profile"
              list="sonicdb-aws-profiles"
              placeholder="Default credential chain"
              spellcheck="false"
            />
          </label>
          <ConnectionField
            v-if="draft.aws.service === 'redshiftProvisioned'"
            class="connection-wide"
            field="awsCluster"
            :issue="form.fieldIssue.value"
            v-slot="{ inputAttrs }"
            >Cluster identifier
            <input
              v-bind="inputAttrs"
              v-model.trim="draft.aws.clusterIdentifier"
              :placeholder="
                endpoint?.service === 'redshiftProvisioned'
                  ? endpoint.identifier
                  : ''
              "
              spellcheck="false"
            />
          </ConnectionField>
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
              <input v-model="draft.aws.autoCreateUser" type="checkbox" />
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
</template>
