import { computed, ref, watch, type Ref } from "vue";
import { listAwsProfiles } from "./api";
import {
  awsEndpoint,
  databaseEndpointHostname,
  usesIam,
  usesSecretsManager,
} from "./aws";
import type { AwsCaBundle, AwsProfileSummary, ConnectionDraft } from "./types";

export function useConnectionAwsFields(
  draft: Readonly<Ref<ConnectionDraft>>,
  desktop: Readonly<Ref<boolean>>,
) {
  const iam = computed(() => usesIam(draft.value));
  const secretsManager = computed(() => usesSecretsManager(draft.value));
  const endpointHostname = computed(() =>
    databaseEndpointHostname(draft.value),
  );
  const endpoint = computed(() => awsEndpoint(endpointHostname.value));
  const awsProfiles = ref<AwsProfileSummary[]>([]);
  const profilesError = ref("");
  const choosesAwsProfile = computed(() =>
    Boolean(draft.value.aws || draft.value.ssm),
  );
  let profileRequest = 0;
  async function loadProfiles() {
    if (!desktop.value || !choosesAwsProfile.value) return;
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
  watch([choosesAwsProfile, desktop], ([enabled, available]) => {
    profilesError.value = "";
    if (enabled && available) void loadProfiles();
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

  function resetCa(custom: boolean) {
    chooseCustomCa.value = custom;
  }

  return {
    iam,
    secretsManager,
    endpoint,
    endpointHostname,
    awsProfiles,
    profilesError,
    choosesAwsProfile,
    caSelection,
    changeCa,
    resetCa,
  };
}
