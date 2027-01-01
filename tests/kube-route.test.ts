import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import {
  connectionFieldIssue,
  connectionPayload,
  connectionTargetChanged,
  draftFromProfile,
  emptyDraft,
} from "../src/connections/form";
import {
  connectionAddress,
  emptyKubeSettings,
  kubeRouteLabel,
  validKubeTarget,
} from "../src/connections/kube";
import { objectProfileTarget } from "../src/metadata/objectActions";
import { useConnectionForm } from "../src/connections/useConnectionForm";
import type {
  ConnectionDraft,
  ConnectionProfile,
  KubeSettings,
} from "../src/connections/types";

vi.mock("../src/connections/api", () => ({
  chooseSshPrivateKey: vi.fn(),
  chooseClientTlsFile: vi.fn(),
}));
vi.mock("../src/queries/history", () => ({
  historyApi: { page: vi.fn(), sql: vi.fn(), clear: vi.fn() },
  profileHasHistory: vi.fn(),
}));

const kube: KubeSettings = {
  context: "staging",
  namespace: "data",
  target: "svc/postgres",
  kubeconfig: "",
  kubectlPath: "",
};

const forwarded: ConnectionProfile = {
  ...emptyDraft("postgresql"),
  id: "profile-1",
  name: "Staging",
  host: "localhost",
  database: "app",
  username: "me",
  hasPassword: true,
  kube: { ...kube },
};

function draft(changes: Partial<KubeSettings>): ConnectionDraft {
  return { ...draftFromProfile(forwarded), kube: { ...kube, ...changes } };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("Kubernetes targets", () => {
  it("accepts resources and label selectors and rejects anything else", () => {
    for (const target of [
      "svc/postgres",
      "pod/postgres-0",
      "deployment/clickhouse",
      "app=postgres",
      "app.kubernetes.io/name=postgres,tier!=replica",
    ])
      expect(validKubeTarget(target), target).toBe(true);
    for (const target of [
      "",
      "postgres",
      "svc/",
      "svc/Postgres",
      "-app=db",
      "app=$(id)",
    ])
      expect(validKubeTarget(target), target).toBe(false);
  });

  it("reports the field that needs fixing", () => {
    expect(connectionFieldIssue(draft({}), "keep", "", forwarded)).toBeNull();
    expect(
      connectionFieldIssue(draft({ target: "postgres" }), "keep", "", null)
        ?.field,
    ).toBe("kubeTarget");
    expect(
      connectionFieldIssue(draft({ namespace: "Data" }), "keep", "", null)
        ?.field,
    ).toBe("kubeNamespace");
    expect(
      connectionFieldIssue(draft({ kubeconfig: "config" }), "keep", "", null)
        ?.field,
    ).toBe("kubeconfig");
  });
});

describe("Kubernetes route identity", () => {
  it("treats another context, namespace or target as another server", () => {
    expect(connectionTargetChanged(draft({}), forwarded)).toBe(false);
    for (const change of [
      { context: "prod" },
      { namespace: "other" },
      { target: "svc/replica" },
    ])
      expect(connectionTargetChanged(draft(change), forwarded)).toBe(true);
    const base = objectProfileTarget(forwarded);
    expect(
      objectProfileTarget({ ...forwarded, kube: { ...kube, context: "prod" } }),
    ).not.toBe(base);
    expect(
      objectProfileTarget({
        ...forwarded,
        kube: { ...kube, kubectlPath: "/usr/local/bin/kubectl" },
      }),
    ).toBe(base);
  });

  it("names the cluster route instead of localhost", () => {
    expect(kubeRouteLabel(kube)).toBe("staging/data · svc/postgres");
    expect(kubeRouteLabel({ ...kube, context: "", namespace: "" })).toBe(
      "current context · svc/postgres",
    );
    expect(connectionAddress(forwarded)).toBe(
      "k8s staging/data · svc/postgres",
    );
    expect(connectionAddress({ ...forwarded, kube: null })).toBe("localhost");
  });

  it("trims settings in the saved payload", () => {
    const payload = connectionPayload(
      draft({ context: " staging ", target: " svc/postgres " }),
      "keep",
      "",
    );
    expect(payload.draft.kube).toEqual(kube);
  });
});

describe("Kubernetes route in the form", () => {
  it("keeps settings aside while another route is chosen", async () => {
    const view = useConnectionForm({
      desktop: ref(true),
      busy: ref(false),
      saveProfile: vi.fn(),
      testProfile: vi.fn(),
      listDatabases: vi.fn(),
    });
    await view.open();
    view.setRoute("kube");
    expect(view.route.value).toBe("kube");
    expect(view.draft.value.kube).toEqual(emptyKubeSettings());
    expect(view.draft.value.host).toBe("localhost");
    view.draft.value.kube!.target = "svc/postgres";
    view.setRoute("ssh");
    expect(view.draft.value.kube).toBeNull();
    expect(view.route.value).toBe("ssh");
    view.setRoute("kube");
    expect(view.draft.value.kube?.target).toBe("svc/postgres");
    expect(view.draft.value.ssh).toBeNull();

    await view.open(forwarded);
    expect(view.route.value).toBe("kube");
    expect(view.summary.value).toContain(
      "through kubectl port-forward (staging/data · svc/postgres)",
    );
    expect(view.transportNote.value).toBe("");
    view.enableSsl(false);
    expect(view.transportNote.value).toMatch(/Kubernetes API server/);
  });
});
