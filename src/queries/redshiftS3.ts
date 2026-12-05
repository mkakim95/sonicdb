import { scanCompletionTokens } from "../editor/completionContext";
import { quoteIdentifier } from "../metadata/tableData";
import { scanSqlParameters } from "./statement";

type S3Settings = {
  s3Uri: string;
  format: "parquet" | "csv";
  roleArn: string | null;
  region: string;
  csvHeader: boolean;
};

export type RedshiftS3Options = S3Settings &
  (
    | { command: "unload"; query: string }
    | { command: "copy"; schema: string; table: string }
  );

type SqlPreview = { sql: string } | { problem: string };

function literal(value: string) {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

function unloadQuery(query: string): SqlPreview {
  let selectEnd = 0;
  let previousWord = "";
  let cteBody = false;
  let cteClosed = false;
  let depth = 0;
  let end = 0;
  let terminated = false;
  let problem = "";
  const invalid = "Enter one complete SELECT query to unload.";
  if (query.includes("\0")) return { problem: invalid };

  scanCompletionTokens(
    query,
    0,
    query.length,
    "redshift",
    -1,
    (kind, from, to, closed, first) => {
      if (kind === "comment" && (closed || first === "-")) return;
      if (!closed || terminated) {
        problem = invalid;
        return false;
      }
      if (first === ";") {
        if (depth) problem = invalid;
        terminated = true;
        return;
      }
      const word = kind === "word" ? query.slice(from, to).toUpperCase() : "";
      if (!end || (cteClosed && !selectEnd)) {
        if (word === "SELECT") selectEnd = to;
        else if ((!end && word !== "WITH") || (cteClosed && first !== ",")) {
          problem = invalid;
          return false;
        }
        cteClosed = false;
      }
      end = to;
      if (first === "(") {
        // AS opens a CTE body. The optional column list also uses parentheses.
        if (depth === 0 && !selectEnd) cteBody = previousWord === "AS";
        depth++;
      }
      if (first === ")") {
        depth--;
        if (depth === 0 && !selectEnd) cteClosed = cteBody;
      }
      if (depth < 0) {
        problem = invalid;
        return false;
      }
      if (depth === 0) {
        previousWord = word;
        if (selectEnd && word === "INTO")
          problem = "UNLOAD requires a SELECT without INTO.";
        if (selectEnd && word === "LIMIT") {
          problem = "Redshift UNLOAD requires LIMIT to be inside a subquery.";
        }
        if (problem) return false;
      }
    },
  );

  if (problem) return { problem };
  if (!selectEnd || selectEnd === end || depth !== 0)
    return { problem: invalid };

  const sql = query.slice(0, end).trim();
  scanSqlParameters(sql, "redshift", () => {
    problem = "Replace query parameters with SQL values before using UNLOAD.";
  });
  return problem ? { problem } : { sql };
}

const controlCharacter = /[\u0000-\u001f\u007f]/;
const roleArnPattern =
  /^arn:aws(?:-[a-z0-9]+)*:iam::[0-9]{12}:role\/(?:[!-~]+\/)?[\w+=,.@-]+$/;
const regionPattern = /^[a-z]{2,}(?:-[a-z0-9]+)+-[0-9]+$/;

export function buildRedshiftS3Sql(options: RedshiftS3Options): SqlPreview {
  const { command, format, csvHeader, s3Uri } = options;
  const bucket = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])\//.exec(
    s3Uri,
  )?.[1];
  if (!bucket || bucket.includes("..") || controlCharacter.test(s3Uri))
    return { problem: "Enter an S3 path such as s3://bucket/path/." };

  const roleArn = options.roleArn?.trim();
  if (roleArn !== undefined && !roleArnPattern.test(roleArn))
    return { problem: "Enter a valid IAM role ARN." };

  const region = options.region.trim();
  if (region && command === "copy" && format === "parquet")
    return {
      problem: "Parquet COPY requires an S3 bucket in the Redshift region.",
    };
  if (region && !regionPattern.test(region))
    return { problem: "Enter an AWS Region code such as us-east-1." };

  let statement: string[];
  if (command === "unload") {
    const query = unloadQuery(options.query);
    if ("problem" in query) return query;
    statement = [`UNLOAD (${literal(query.sql)})`, `TO ${literal(s3Uri)}`];
  } else {
    const { schema, table } = options;
    if (!table || controlCharacter.test(table) || controlCharacter.test(schema))
      return { problem: "Enter the name of an existing target table." };
    const target = [schema, table]
      .filter(Boolean)
      .map((name) => quoteIdentifier("redshift", name))
      .join(".");
    statement = [`COPY ${target}`, `FROM ${literal(s3Uri)}`];
  }

  statement.push(
    `IAM_ROLE ${roleArn ? literal(roleArn) : "default"}`,
    `FORMAT AS ${format.toUpperCase()}`,
  );
  if (format === "csv" && csvHeader)
    statement.push(command === "unload" ? "HEADER" : "IGNOREHEADER 1");
  if (region) statement.push(`REGION ${literal(region)}`);
  return { sql: `${statement.join("\n")};` };
}
