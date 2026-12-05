import { describe, expect, it } from "vitest";
import {
  connectionFieldIssue,
  connectionPayload,
  derivedConnectionName,
  emptyDraft,
} from "../src/connections/form";

describe("Redshift Data API profiles", () => {
  it("accepts a Serverless workgroup without a database host or database user", () => {
    const draft = {
      ...emptyDraft("redshiftServerless"),
      database: "analytics",
      redshiftDataApi: true,
    };
    Object.assign(draft.aws!, {
      auth: "iam",
      region: "us-east-1",
      workgroupName: "warehouse",
    });
    expect(connectionFieldIssue(draft, "forget", "", null)).toBeNull();
    expect(derivedConnectionName(draft)).toBe("warehouse");
  });

  it("requires a warehouse identifier when the connection has no endpoint", () => {
    const draft = {
      ...emptyDraft("redshiftProvisioned"),
      database: "analytics",
      redshiftDataApi: true,
    };
    Object.assign(draft.aws!, { auth: "iam", region: "us-east-1" });
    expect(connectionFieldIssue(draft, "forget", "", null)?.field).toBe(
      "awsCluster",
    );
    draft.username = "db_user";
    draft.aws!.clusterIdentifier = "warehouse";
    draft.aws!.workgroupName = "w".repeat(129);
    expect(connectionPayload(draft, "forget", "").draft).toMatchObject({
      username: "db_user",
      aws: { clusterIdentifier: "warehouse", workgroupName: "" },
    });
  });

  it("preserves endpoint inference while dropping database-wire settings from the API request", () => {
    const draft = {
      ...emptyDraft("redshiftServerless"),
      redshiftDataApi: true,
      database: "analytics",
      endpointHostname:
        "warehouse.123456789012.us-east-1.redshift-serverless.amazonaws.com",
      port: 0,
      iamEndpointPort: 0,
      username: "u".repeat(257),
      tlsMode: "disable" as const,
      caCertificatePem: "unfinished CA",
      clientCertificatePath: "relative.crt",
      clientCertificateAuth: true,
    };
    draft.aws!.auth = "iam";
    draft.aws!.clusterIdentifier = "c".repeat(129);

    expect(connectionFieldIssue(draft, "forget", "", null)).toBeNull();
    expect(connectionPayload(draft, "forget", "").draft).toMatchObject({
      name: "warehouse",
      host: "",
      port: 5439,
      username: "",
      endpointHostname: null,
      iamEndpointPort: null,
      caCertificatePem: null,
      awsCaBundle: "none",
      clientCertificatePath: "",
      clientCertificateAuth: false,
      aws: {
        region: "us-east-1",
        clusterIdentifier: "",
        workgroupName: "warehouse",
      },
    });
    expect(draft.port).toBe(0);
    expect(draft.username).toHaveLength(257);
    expect(draft.aws!.clusterIdentifier).toHaveLength(129);
    expect(draft.clientCertificatePath).toBe("relative.crt");
  });
});
