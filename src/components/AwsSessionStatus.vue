<script lang="ts">
import { ref } from "vue";

const sessionRevision = ref(0);
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from "vue";
import { awsSsoStatus, signInAwsSso } from "../connections/api";
import type { AwsSsoStatus } from "../ipc/generated/AwsSsoStatus";

const props = defineProps<{
  profile: string;
  compact?: boolean;
  signInRequired?: boolean;
}>();
const status = ref<AwsSsoStatus | null>(null);
const statusError = ref("");
const error = ref("");
const signingIn = ref(false);
const now = ref(Date.now());
let request = 0;
let timer: ReturnType<typeof setInterval>;

const expiration = computed(() =>
  status.value?.expiresAt ? Date.parse(status.value.expiresAt) : 0,
);
const timeLeft = computed(() => expiration.value - now.value);
const expirationLabel = computed(() =>
  timeLeft.value > 0
    ? new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(expiration.value)
    : "",
);
const needsSignIn = computed(() => timeLeft.value <= 10 * 60_000);

async function refresh() {
  const current = ++request;
  now.value = Date.now();
  try {
    const next = await awsSsoStatus(props.profile);
    if (current === request) {
      status.value = next ?? null;
      statusError.value = "";
    }
  } catch (failure) {
    if (current === request && !props.compact) {
      statusError.value =
        typeof failure === "string"
          ? failure
          : "Could not read the AWS SSO session.";
    }
  }
}

async function signIn() {
  if (signingIn.value) return;
  const profile = props.profile;
  signingIn.value = true;
  error.value = "";
  try {
    const next = await signInAwsSso(profile);
    if (props.profile === profile) status.value = next;
    sessionRevision.value++;
  } catch (failure) {
    if (props.profile === profile)
      error.value =
        typeof failure === "string"
          ? failure
          : "Could not sign in with AWS SSO.";
  } finally {
    signingIn.value = false;
  }
}

watch(
  () => props.profile,
  () => {
    status.value = null;
    statusError.value = "";
    error.value = "";
    void refresh();
  },
);
watch(sessionRevision, () => void refresh());
onMounted(() => {
  void refresh();
  timer = setInterval(refresh, 30_000);
});
onBeforeUnmount(() => {
  request++;
  clearInterval(timer);
});
</script>

<template>
  <div
    v-if="status || statusError || error"
    class="aws-session"
    :class="{ 'aws-session-compact': compact }"
  >
    <span v-if="status" role="status">
      <template v-if="expirationLabel">
        AWS SSO ({{ status.profile }}) expires {{ expirationLabel }}
      </template>
      <template v-else-if="status.expiresAt">
        AWS SSO expired ({{ status.profile }})
      </template>
      <template v-else
        >AWS SSO sign-in required ({{ status.profile }})</template
      >
    </span>
    <button
      v-if="status && (!compact || needsSignIn || signInRequired || signingIn)"
      class="secondary-button"
      type="button"
      :disabled="signingIn"
      @click="signIn"
    >
      {{ signingIn ? "Waiting for browser sign-in…" : "Sign in with AWS SSO" }}
    </button>
    <span
      v-if="statusError || error"
      class="connection-form-error"
      role="alert"
      >{{ error || statusError }}</span
    >
  </div>
</template>

<style scoped>
.aws-session {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  color: var(--secondary);
  font-size: 12px;
}
.aws-session-compact {
  margin: 4px 14px;
}
</style>
