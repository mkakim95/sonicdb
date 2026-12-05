import { describe, expect, it } from "vitest";
import {
  connectionFieldIssue,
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
  });
});
