import type {
  AwsService,
  AwsSettings,
  ConnectionDraft,
  ConnectionPreset,
  Engine,
} from "./types";

export const awsRegions = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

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

export function usesIam(draft: ConnectionDraft) {
  return draft.aws?.auth === "iam";
}
