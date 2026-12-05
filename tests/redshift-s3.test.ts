import { describe, expect, it } from "vitest";
import {
  buildRedshiftS3Sql,
  type RedshiftS3Options,
} from "../src/queries/redshiftS3";

const unload = {
  command: "unload",
  query: "SELECT * FROM orders",
  s3Uri: "s3://example-bucket/orders/",
  format: "parquet",
  roleArn: null,
  region: "",
  csvHeader: false,
} satisfies RedshiftS3Options;

describe("Redshift S3 statements", () => {
  it("escapes an entire SELECT and an S3 key as Redshift string literals", () => {
    expect(
      buildRedshiftS3Sql({
        ...unload,
        query: String.raw`WITH x AS (SELECT 1 LIMIT 1) SELECT 'a\b;''c' FROM x; -- Done`,
        s3Uri: String.raw`s3://example-bucket/a\b'c/`,
      }),
    ).toEqual({
      sql: [
        String.raw`UNLOAD ('WITH x AS (SELECT 1 LIMIT 1) SELECT ''a\\b;''''c'' FROM x')`,
        String.raw`TO 's3://example-bucket/a\\b''c/'`,
        "IAM_ROLE default",
        "FORMAT AS PARQUET;",
      ].join("\n"),
    });
  });

  it("uses a quoted IAM role ARN, CSV headers and a cross-region destination", () => {
    expect(
      buildRedshiftS3Sql({
        ...unload,
        format: "csv",
        roleArn: "arn:aws-us-gov:iam::123456789012:role/team/RedshiftS3",
        region: "us-gov-west-1",
        csvHeader: true,
      }),
    ).toEqual({
      sql: [
        "UNLOAD ('SELECT * FROM orders')",
        "TO 's3://example-bucket/orders/'",
        "IAM_ROLE 'arn:aws-us-gov:iam::123456789012:role/team/RedshiftS3'",
        "FORMAT AS CSV",
        "HEADER",
        "REGION 'us-gov-west-1';",
      ].join("\n"),
    });
  });

  it("finds the SELECT after multiple CTEs with unquoted names and column lists", () => {
    const query =
      "WITH insert(id) AS (SELECT 1), second AS (SELECT id FROM insert) SELECT id FROM second";
    expect(buildRedshiftS3Sql({ ...unload, query })).toHaveProperty(
      "sql",
      expect.stringContaining(`UNLOAD ('${query}')`),
    );
  });

  it.each([
    "SELECT;",
    "SELECT 1; DROP TABLE orders",
    "WITH x AS (SELECT 1) DELETE FROM orders",
    "SELECT * INTO output FROM orders",
    "SELECT * FROM orders LIMIT 5",
    "SELECT * FROM orders WHERE id = :id",
    "SELECT 'unfinished",
    "SELECT (1",
  ])("rejects unsupported UNLOAD input %s", (query) => {
    expect(buildRedshiftS3Sql({ ...unload, query })).toHaveProperty("problem");
  });

  it.each([
    { s3Uri: "https://example.com/orders" },
    { s3Uri: "s3://example-bucket" },
    { region: "US West" },
    { roleArn: "arn:aws:iam::111:role/redshift" },
    { roleArn: "" },
  ])("rejects invalid S3 settings %o", (overrides) => {
    expect(buildRedshiftS3Sql({ ...unload, ...overrides })).toHaveProperty(
      "problem",
    );
  });

  it("quotes schema and table separately and skips the header in CSV COPY", () => {
    expect(
      buildRedshiftS3Sql({
        ...unload,
        command: "copy",
        schema: "order.data",
        table: 'sales"archive',
        format: "csv",
        csvHeader: true,
      }),
    ).toEqual({
      sql: [
        'COPY "order.data"."sales""archive"',
        "FROM 's3://example-bucket/orders/'",
        "IAM_ROLE default",
        "FORMAT AS CSV",
        "IGNOREHEADER 1;",
      ].join("\n"),
    });
  });

  it("rejects an explicit region option for Parquet COPY", () => {
    expect(
      buildRedshiftS3Sql({
        ...unload,
        command: "copy",
        schema: "",
        table: "orders",
        region: "us-east-1",
      }),
    ).toHaveProperty("problem");
  });
});
