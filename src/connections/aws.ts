import type {
  AwsService,
  AwsSettings,
  ConnectionDraft,
  ConnectionPreset,
  Engine,
} from "./types";
import type { AwsDatabaseResource } from "../ipc/generated/AwsDatabaseResource";

export const awsRegions = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
export const REDSHIFT_CONNECT_TIMEOUT_SECONDS = 60;
export const REDSHIFT_WAKE_UP_HINT =
  "The Redshift cluster or workgroup may be waking up.";

export const connectionPresets: ReadonlyArray<{
  preset: ConnectionPreset;
  engine: Engine;
  label: string;
}> = [
  { preset: "postgresql", engine: "postgresql", label: "PostgreSQL" },
  { preset: "clickhouse", engine: "clickhouse", label: "ClickHouse" },
  {
    preset: "rdsPostgres",
    engine: "postgresql",
    label: "Amazon RDS PostgreSQL",
  },
  {
    preset: "auroraPostgres",
    engine: "postgresql",
    label: "Amazon Aurora PostgreSQL",
  },
  {
    preset: "redshiftProvisioned",
    engine: "redshift",
    label: "Amazon Redshift",
  },
  {
    preset: "redshiftServerless",
    engine: "redshift",
    label: "Amazon Redshift Serverless",
  },
];

export function connectionLabel(
  draft: Pick<ConnectionDraft, "engine" | "aws">,
) {
  const key =
    draft.aws?.service ??
    (draft.engine === "redshift" ? "redshiftProvisioned" : draft.engine);
  return (
    connectionPresets.find(({ preset }) => preset === key)?.label ??
    "Connection"
  );
}

export function databaseEndpointHostname(
  draft: Pick<ConnectionDraft, "host" | "endpointHostname">,
): string {
  return draft.endpointHostname?.trim() || draft.host;
}

export function awsEndpoint(host: string) {
  const match =
    /^([^.]+)\.([^.]+)\.([^.]+)\.(rds|redshift|redshift-serverless)\.amazonaws\.com(?:\.cn)?$/i.exec(
      host.trim(),
    );
  if (!match || !awsRegions.test(match[3].toLowerCase())) return null;
  const [, identifier, qualifier, region, provider] = match.map((part) =>
    part.toLowerCase(),
  );
  const service: AwsService =
    provider === "rds"
      ? qualifier.startsWith("cluster-")
        ? "auroraPostgres"
        : "rdsPostgres"
      : provider === "redshift"
        ? "redshiftProvisioned"
        : "redshiftServerless";
  return { service, region, identifier };
}

export function awsSettings(service: AwsService): AwsSettings {
  return {
    service,
    auth: "password",
    region: "",
    profile: "",
    clusterIdentifier: "",
    workgroupName: "",
    autoCreateUser: false,
    dbGroups: "",
  };
}

export function redshiftDataApiWarehouse(
  draft: Pick<ConnectionDraft, "aws" | "host" | "endpointHostname">,
): string {
  const aws = draft.aws;
  const endpoint = awsEndpoint(databaseEndpointHostname(draft));
  const identifier =
    aws?.service === "redshiftServerless"
      ? aws.workgroupName
      : aws?.clusterIdentifier;
  return (
    identifier ||
    (endpoint?.service === aws?.service ? endpoint?.identifier : "") ||
    ""
  );
}

export function usesIam(draft: ConnectionDraft) {
  return draft.aws?.auth === "iam";
}

export function usesSecretsManager(draft: ConnectionDraft) {
  return draft.aws?.auth === "secretsManager";
}

export function usesAwsDatabaseCredentials(draft: ConnectionDraft) {
  return usesIam(draft) || usesSecretsManager(draft);
}

export function awsSessionProfiles(draft?: ConnectionDraft): string[] {
  if (!draft) return [];
  const database = draft.aws?.profile || "";
  const profiles = new Set<string>();
  if (usesAwsDatabaseCredentials(draft)) profiles.add(database);
  if (draft.ssm) profiles.add(draft.ssm.awsProfile || database);
  return [...profiles];
}

export function applyAwsDatabase(
  draft: ConnectionDraft,
  resource: AwsDatabaseResource,
) {
  const aws = draft.aws;
  if (!aws) return;
  const externalForward =
    !draft.ssm &&
    !draft.ssh &&
    (Boolean(draft.endpointHostname?.trim()) ||
      ["localhost", "127.0.0.1", "::1"].includes(
        draft.host.trim().toLowerCase(),
      ));
  if (draft.kube || externalForward) {
    draft.endpointHostname = resource.host;
    if (draft.engine === "postgresql") draft.iamEndpointPort = resource.port;
  } else {
    draft.host = resource.host;
    draft.port = resource.port;
    draft.endpointHostname = null;
    draft.iamEndpointPort = null;
  }
  aws.region = resource.region;
  if (aws.service === "redshiftProvisioned")
    aws.clusterIdentifier = resource.identifier;
  if (aws.service === "redshiftServerless")
    aws.workgroupName = resource.identifier;
  if (resource.role === "Reader") draft.readOnly = true;
}
