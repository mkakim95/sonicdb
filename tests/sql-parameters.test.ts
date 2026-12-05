import { expect, it } from "vitest";
import { bindSqlParameters, sqlParameters } from "../src/queries/sqlParameters";

it("collects placeholder occurrences outside SQL literals, casts and comments", () => {
  const sql =
    "select :id::int, $1, :id, ':str', \"$2\", $$:quoted$$ -- :comment\n/* $3 */";
  expect(sqlParameters(sql, "postgresql").map(({ name }) => name)).toEqual([
    ":id",
    "$1",
    ":id",
  ]);
});

it("keeps positional parameters in PREPARE statements and dollar-bearing identifiers", () => {
  expect(
    sqlParameters(
      "PREPARE p(int) AS SELECT $1; SELECT thing$2, $3",
      "postgresql",
    ).map(({ name }) => name),
  ).toEqual(["$3"]);
});

it("keeps native arguments across all statements in an atomic routine body", () => {
  const sql =
    "CREATE FUNCTION f(int) RETURNS int LANGUAGE SQL " +
    "BEGIN ATOMIC SELECT $1; SELECT $1 + 1; END; SELECT $2;";
  expect(sqlParameters(sql, "postgresql").map(({ name }) => name)).toEqual([
    "$2",
  ]);
});

it("renders data as an isolated literal and validates number inputs", () => {
  const sql = "select :id::int, :value, :empty";
  expect(
    bindSqlParameters(
      sql,
      sqlParameters(sql, "postgresql"),
      {
        ":id": { kind: "number", text: "-9" },
        ":value": { kind: "text", text: "O'Reilly" },
        ":empty": { kind: "null", text: "" },
      },
      "postgresql",
    ).sql,
  ).toBe(
    "select (-9)::int, (E'\\x4f\\x27\\x52\\x65\\x69\\x6c\\x6c\\x79'), (NULL)",
  );
  expect(() =>
    bindSqlParameters(
      sql,
      sqlParameters(sql, "postgresql"),
      {
        ":id": { kind: "number", text: "1; SELECT 2" },
      },
      "postgresql",
    ),
  ).toThrow(/number/);
});

it("maps a server error in the expanded query to the original placeholder", async () => {
  const { Text } = await import("@codemirror/state");
  const { positionInEditor } = await import("../src/queries/errors");
  const sql = "SELECT '🙂', :value, missing";
  const document = Text.of([sql]);
  const parameters = bindSqlParameters(
    sql,
    sqlParameters(sql, "postgresql"),
    {
      ":value": { kind: "text", text: "some text" },
    },
    "postgresql",
  );
  const origin = { sql, document, from: 0, parameters };
  const position = (needle: string) =>
    Array.from(parameters.sql.slice(0, parameters.sql.indexOf(needle))).length +
    1;
  const parameter = positionInEditor(origin, document, position("E'"))!;
  expect(sql.slice(parameter.from, parameter.to)).toBe(":value");
  const after = positionInEditor(origin, document, position("missing"))!;
  expect(sql.slice(after.from, after.to)).toBe("missing");
});

it("leaves ClickHouse native parameters and SQL function arguments alone", () => {
  expect(
    sqlParameters("select {id :UInt64}, :app_id", "clickhouse").map(
      ({ name }) => name,
    ),
  ).toEqual([":app_id"]);
  expect(
    sqlParameters(
      "create /* comment */ function f(int) returns int language sql return $1; select $1",
      "postgresql",
    ).map(({ name }) => name),
  ).toEqual(["$1"]);
});

it("preserves PostgreSQL array slice operators and permits explicit subscript parameters", () => {
  const sql = "select a[:upper_bound], a[1 :upper_bound], a[(:index)], a[$1]";
  expect(sqlParameters(sql, "postgresql").map(({ name }) => name)).toEqual([
    ":index",
    "$1",
  ]);
});

it("leaves PostgreSQL JSON object separators intact", () => {
  const sql =
    "SELECT json_object('ok':true, 'nested':json_object('date':current_date)), " +
    "json_objectagg /* comment */ (('key') :false), json_object(k:v)";
  expect(sqlParameters(sql, "postgresql")).toEqual([]);
});

it("finds parameters in PostgreSQL JSON key and value expressions", () => {
  const sql =
    "SELECT json_object(:key VALUE :value, 'ok': :flag, " +
    "('prefix' || :suffix):current_date, :other : :data), " +
    "json_object('prefix' || :last :true), json_object(:keys, :values)";
  expect(sqlParameters(sql, "postgresql").map(({ name }) => name)).toEqual([
    ":key",
    ":value",
    ":flag",
    ":suffix",
    ":other",
    ":data",
    ":last",
    ":keys",
    ":values",
  ]);
});

it("preserves separators after complete PostgreSQL JSON key expressions", () => {
  const sql =
    "SELECT json_object('abc' SIMILAR TO :pattern :true), " +
    "json_object('prefix' OPERATOR(pg_catalog.||) :suffix :true), " +
    "json_object('1' IS JSON VALUE :true), " +
    "json_object(ts::timestamp WITH TIME ZONE :true), " +
    "json_object(ts AT TIME ZONE :zone :true), " +
    "json_object(5 BETWEEN SYMMETRIC :start AND 10 :true)";
  expect(sqlParameters(sql, "postgresql").map(({ name }) => name)).toEqual([
    ":pattern",
    ":suffix",
    ":zone",
    ":start",
  ]);
});

it("recognizes unquoted PostgreSQL JSON keys named like infix operators", () => {
  const sql =
    "SELECT json_object(escape :true, between :false, NOT between :true), " +
    "json_object(5 NOT BETWEEN :low AND 10 :false) " +
    "FROM (VALUES ('key', false)) AS t(escape, between)";
  expect(sqlParameters(sql, "postgresql").map(({ name }) => name)).toEqual([
    ":low",
  ]);
});
