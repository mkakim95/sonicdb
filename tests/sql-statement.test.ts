import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { captureExecution } from "../src/queries/errors";
import { splitSqlStatements } from "../src/queries/statement";

function at(
  doc: string,
  cursor: number,
  engine: "postgresql" | "clickhouse" = "postgresql",
) {
  return captureExecution(
    EditorState.create({ doc, selection: { anchor: cursor } }),
    engine,
  );
}

describe("statement at cursor", () => {
  it("ignores empty commands and ClickHouse line-comment semicolons", () => {
    const sql = ";; // note;\nSELECT 1; # note;\nSELECT 2; -- trailing;";
    expect(splitSqlStatements(sql, "clickhouse")).toEqual([
      "SELECT 1;",
      "SELECT 2;",
    ]);
  });
  it("keeps ClickHouse raw INSERT FORMAT data as the last statement", () => {
    const sql = "SELECT 1; INSERT INTO sample FORMAT CSV\n7;raw'value\n8;value";
    expect(splitSqlStatements(sql, "clickhouse")).toEqual([
      "SELECT 1;",
      "INSERT INTO sample FORMAT CSV\n7;raw'value\n8;value",
    ]);
  });
  it("splits result SQL only at statement terminators outside literals and comments", () => {
    expect(
      splitSqlStatements(
        "SELECT ';' FROM users; /* ; */ SELECT * FROM orders;",
      ),
    ).toEqual(["SELECT ';' FROM users;", "SELECT * FROM orders;"]);
  });
  it.each([
    "CREATE FUNCTION answer() RETURNS integer LANGUAGE SQL\n" +
      "BEGIN ATOMIC SELECT CASE WHEN true THEN 42 ELSE 0 END; SELECT 43; END;",
    "CREATE OR REPLACE PROCEDURE p() LANGUAGE SQL\n" +
      "BEGIN /* body */ ATOMIC SELECT 1 AS end; END;",
  ])("keeps a PostgreSQL atomic routine body together", (routine) => {
    const doc = `SELECT 0;\n${routine}\nSELECT 2;`;
    expect(at(doc, doc.indexOf("ATOMIC")).sql).toBe(routine);
    expect(splitSqlStatements(doc)).toEqual([
      "SELECT 0;",
      routine,
      "SELECT 2;",
    ]);
  });
  it("keeps semicolons inside strings, identifiers, comments and dollar quotes", () => {
    const sql =
      "SELECT ';', \"a;b\", $$x;y$$, $tag$z;w$tag$ /* ; */;\nDELETE FROM items;";
    expect(at(sql, 12).sql).toBe(
      "SELECT ';', \"a;b\", $$x;y$$, $tag$z;w$tag$ /* ; */;",
    );
    expect(at(sql, sql.indexOf("DELETE") + 3).sql).toBe("DELETE FROM items;");
  });

  it("maps errors from the executed statement to its actual document offset", () => {
    const doc = "SELECT 1;\nSELECT bad_name;";
    const origin = at(doc, doc.indexOf("bad_name"));
    expect(origin).toMatchObject({ from: 10, sql: "SELECT bad_name;" });
    expect(origin.document.toString()).toBe(doc);
  });

  it("chooses the preceding statement on separator whitespace and never submits comments alone", () => {
    const doc = "SELECT 1;\n-- explanation\n\nDELETE FROM items;";
    expect(at(doc, doc.indexOf("explanation")).sql).toBe("SELECT 1;");
    expect(at("-- only a note", 3).sql).toBe("");
    expect(at("-- note\nDELETE FROM items;", 3).sql).toBe("");
  });

  it("runs the next statement when the cursor is at its first character", () => {
    const doc = "SELECT 1;SELECT 2;";
    expect(at(doc, doc.indexOf("SELECT 2")).sql).toBe("SELECT 2;");
    expect(at(doc, doc.length).sql).toBe("SELECT 2;");
  });
  it("does not mistake a PostgreSQL plain-string backslash for an escaped quote", () => {
    const sql = String.raw`SELECT '\'; DELETE FROM important;`;
    expect(at(sql, 3).sql).toBe(String.raw`SELECT '\';`);
  });

  it("recognizes escaped quotes in PostgreSQL E strings and ClickHouse strings", () => {
    const postgres = String.raw`SELECT E'one\'; still'; DELETE FROM important;`;
    expect(at(postgres, 3).sql).toBe(String.raw`SELECT E'one\'; still';`);
    const clickhouse = String.raw`SELECT 'one\'; still'; DELETE FROM important;`;
    expect(at(clickhouse, 3, "clickhouse").sql).toBe(
      String.raw`SELECT 'one\'; still';`,
    );
  });
});
