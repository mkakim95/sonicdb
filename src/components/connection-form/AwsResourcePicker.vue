<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { discoverAwsDatabases, discoverSsmNodes } from "../../connections/api";
import type { AwsService } from "../../connections/types";
import type { AwsDatabaseResource } from "../../ipc/generated/AwsDatabaseResource";
import type { AwsManagedNode } from "../../ipc/generated/AwsManagedNode";

type Resource = AwsDatabaseResource | AwsManagedNode;
const props = defineProps<{
  profile: string;
  region: string;
  service?: AwsService;
}>();
const emit = defineEmits<{
  database: [resource: AwsDatabaseResource];
  node: [resource: AwsManagedNode];
}>();
const resources = ref<Resource[] | null>(null);
const selected = ref("");
const busy = ref(false);
const error = ref("");
const warning = ref("");
const label = computed(() => {
  switch (props.service) {
    case "rdsPostgres":
      return "RDS databases";
    case "auroraPostgres":
      return "Aurora clusters";
    case "redshiftProvisioned":
      return "Redshift clusters";
    case "redshiftServerless":
      return "Redshift workgroups";
    default:
      return "SSM managed nodes";
  }
});
let request = 0;

watch(
  () => [props.profile, props.region, props.service] as const,
  ([profile, region, service], [oldProfile, , oldService]) => {
    if (
      profile === oldProfile &&
      service === oldService &&
      resources.value?.length &&
      resources.value[0].region === region
    )
      return;
    request++;
    busy.value = false;
    resources.value = null;
    selected.value = "";
    error.value = "";
    warning.value = "";
  },
);
onBeforeUnmount(() => request++);

async function discover() {
  const current = ++request;
  busy.value = true;
  resources.value = null;
  error.value = "";
  warning.value = "";
  selected.value = "";
  try {
    const { profile, region, service } = props;
    const result = service
      ? await discoverAwsDatabases(profile, region, service)
      : await discoverSsmNodes(profile, region);
    if (current === request) {
      resources.value = result.resources;
      warning.value = result.warning ?? "";
    }
  } catch (failure) {
    if (current === request)
      error.value =
        typeof failure === "string"
          ? failure
          : "Could not discover AWS resources.";
  } finally {
    if (current === request) busy.value = false;
  }
}

function displayName(resource: Resource) {
  if ("host" in resource) {
    const name = resource.role
      ? `${resource.identifier} (${resource.role})`
      : resource.identifier;
    return `${name} · ${resource.host}:${resource.port}`;
  }
  return resource.name ? `${resource.name} (${resource.id})` : resource.id;
}

function choose() {
  if (selected.value === "") return;
  const resource = resources.value?.[Number(selected.value)];
  if (!resource) return;
  if ("host" in resource) emit("database", resource);
  else emit("node", resource);
}
</script>

<template>
  <div class="connection-wide aws-discovery">
    <button
      type="button"
      class="secondary-button"
      :disabled="busy"
      @click="discover"
    >
      {{ busy ? "Discovering…" : `Discover ${label}` }}
    </button>
    <label v-if="resources?.length">
      {{ label }}
      <select v-model="selected" @change="choose">
        <option value="" disabled>Choose a resource</option>
        <option
          v-for="(resource, index) in resources"
          :key="index"
          :value="String(index)"
        >
          {{ displayName(resource) }}
        </option>
      </select>
    </label>
    <span v-else-if="resources" role="status"
      >No {{ label }} found in this region.</span
    >
    <span v-if="warning" role="status">{{ warning }}</span>
    <span v-if="error" class="connection-form-error" role="alert">{{
      error
    }}</span>
  </div>
</template>

<style scoped>
.aws-discovery {
  display: grid;
  gap: 8px;
  min-width: 0;
  color: var(--secondary);
  font-size: 12px;
}
.aws-discovery button {
  justify-self: start;
}
</style>
