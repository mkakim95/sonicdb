import type { ConnectionDraft, KubeSettings } from "./types";
import { redshiftDataApiWarehouse } from "./aws";

// Mirrors `kube::model` in Rust, which has the final say.
const kinds = new Set([
  "po",
  "pod",
  "pods",
  "svc",
  "service",
  "services",
  "deploy",
  "deployment",
  "deployments",
  "sts",
  "statefulset",
  "statefulsets",
  "rs",
  "replicaset",
  "replicasets",
]);
const subdomain = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const namespace = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const selectorCharacters = /^[A-Za-z0-9\-_./=!,() ]+$/;

export const kubeTargetHelp =
  "Enter svc/name, pod/name, deployment/name, statefulset/name, or a label selector such as app=postgres";

export function emptyKubeSettings(): KubeSettings {
  return {
    context: "",
    namespace: "",
    target: "",
    kubeconfig: "",
    kubectlPath: "",
  };
}

export function validKubeTarget(target: string): boolean {
  const slash = target.indexOf("/");
  if (slash >= 0 && kinds.has(target.slice(0, slash).toLowerCase()))
    return subdomain.test(target.slice(slash + 1));
  return (
    target.length <= 1024 &&
    /[=!]| in /.test(target) &&
    !target.startsWith("-") &&
    /[A-Za-z0-9]/.test(target) &&
    selectorCharacters.test(target)
  );
}

const hasControl = (value: string) =>
  [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });

export function kubeFieldIssue(
  draft: ConnectionDraft,
): { field: KubeField; message: string } | null {
  const kube = draft.kube;
  if (!kube) return null;
  if (draft.ssh || draft.ssm)
    return {
      field: "route",
      message: "Choose a single compatible connection route",
    };
  const context = kube.context.trim();
  if (context.length > 256 || hasControl(context))
    return {
      field: "kubeContext",
      message: "Enter a valid Kubernetes context",
    };
  const ns = kube.namespace.trim();
  if (ns && !namespace.test(ns))
    return {
      field: "kubeNamespace",
      message: "Enter a valid Kubernetes namespace",
    };
  if (!validKubeTarget(kube.target.trim()))
    return { field: "kubeTarget", message: kubeTargetHelp };
  for (const [field, value, name] of [
    ["kubeconfig", kube.kubeconfig.trim(), "the kubeconfig file"],
    ["kubectlPath", kube.kubectlPath.trim(), "kubectl"],
  ] as const) {
    if (value && (!value.startsWith("/") || hasControl(value)))
      return { field, message: `Enter the full path to ${name}` };
  }
  return null;
}

type KubeField =
  | "route"
  | "kubeContext"
  | "kubeNamespace"
  | "kubeTarget"
  | "kubeconfig"
  | "kubectlPath";

/**
 * Where a forwarded connection really goes. `localhost` says nothing once
 * several clusters are forwarded at once, so the route names the context,
 * namespace and target instead.
 */
export function kubeRouteLabel(kube: KubeSettings): string {
  const context = kube.context.trim() || "current context";
  const ns = kube.namespace.trim();
  return `${context}${ns ? `/${ns}` : ""} · ${kube.target.trim()}`;
}

/** The address a profile is shown by in lists, menus and tab details. */
export function connectionAddress(
  profile: Pick<
    ConnectionDraft,
    "host" | "kube" | "aws" | "endpointHostname" | "redshiftDataApi"
  >,
): string {
  if (profile.redshiftDataApi)
    return redshiftDataApiWarehouse(profile) || "Redshift Data API";
  return profile.kube ? `k8s ${kubeRouteLabel(profile.kube)}` : profile.host;
}
