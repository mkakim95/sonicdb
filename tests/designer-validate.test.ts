import { describe, expect, it } from "vitest";
import {
  addColumn,
  addCheck,
  addIndex,
  addForeignKey,
  addKey,
  blankDraft,
  draftFromStructure,
} from "../src/designer/model";
import { expressionProblem, validateDraft } from "../src/designer/validate";
import { designerStructure } from "./designerFixtures";

const fresh = () => {
  const draft = blankDraft("postgresql", "sonicdb", "public");
  draft.name = "invoices";
  return draft;
};
const messages = (draft: ReturnType<typeof fresh>) =>
  validateDraft(draft, null).map(
    (problem) => `${problem.field}: ${problem.message}`,
  );

describe("expression text", () => {
  it.each([
    ["1; DROP TABLE users", "semicolon"],
    ["now() -- tomorrow", "Comments"],
    ["now() /* tomorrow */", "Comments"],
    ["'open", "quote"],
    ["lower(name", "Brackets"],
    ["(a))", "Brackets"],
    ["$$body", "dollar"],
  ])("refuses %s", (text, reason) => {
    expect(expressionProblem(text, "postgresql")).toContain(reason);
  });

  it.each([
    "'it''s ; fine'",
    "E'a\\'b'",
    '"weird;name" + 1',
    "$tag$ -- ; $tag$",
    "numeric(12,2)",
    "ARRAY[1, 2]",
  ])("accepts %s", (text) => {
    expect(expressionProblem(text, "postgresql")).toBeNull();
  });

  it("knows ClickHouse backticks, backslash escapes and # comments", () => {
    expect(expressionProblem("`a;b` + 1", "clickhouse")).toBeNull();
    expect(expressionProblem("'a\\'b'", "clickhouse")).toBeNull();
    expect(expressionProblem("1 # note", "clickhouse")).toContain("Comments");
    expect(expressionProblem("1 // note", "clickhouse")).toContain("Comments");
  });

  it("does not treat a keyword ending in E as a PostgreSQL E-string prefix", () => {
    expect(
      expressionProblem(
        "CASE WHEN x THEN 'a' ELSE 'b\\'; DROP TABLE users; --'",
        "postgresql",
      ),
    ).toContain("semicolon");
    expect(
      expressionProblem("ELSE'x\\'; DROP TABLE users; --'", "postgresql"),
    ).toContain("semicolon");
  });
});

describe("a draft", () => {
  it.each(["MATERIALIZED", "ALIAS"] as const)(
    "requires an expression for a ClickHouse %s column",
    (kind) => {
      const original = designerStructure("clickhouse-events.json");
      const draft = draftFromStructure(original);
      const column = addColumn(draft);
      Object.assign(column, { name: "computed_value", defaultKind: kind });
      expect(validateDraft(draft, original)).toContainEqual({
        field: `columns.${column.uid}.defaultExpression`,
        message: `${kind} needs an expression.`,
      });
      column.defaultExpression = "length(payload)";
      expect(validateDraft(draft, original)).toEqual([]);
    },
  );

  it.each(["DEFAULT", "EPHEMERAL"] as const)(
    "allows a ClickHouse %s column without an expression",
    (kind) => {
      const original = designerStructure("clickhouse-events.json");
      const draft = draftFromStructure(original);
      Object.assign(addColumn(draft), {
        name: "optional_value",
        defaultKind: kind,
      });
      expect(validateDraft(draft, original)).toEqual([]);
    },
  );

  it.each(["check", "foreignKey"])(
    "allows an index to share a name with a %s constraint",
    (kind) => {
      const original = designerStructure("postgres-orders.json");
      const constraint =
        kind === "check" ? original.checks[0]! : original.foreignKeys[0]!;
      constraint.name = original.indexes[0]!.name;
      const draft = draftFromStructure(original);
      draft.comment = "An unrelated edit";
      expect(validateDraft(draft, original)).toEqual([]);
    },
  );

  it("still refuses duplicate constraint names", () => {
    const draft = fresh();
    const one = addCheck(draft);
    Object.assign(one, { name: "shared", expression: "id > 0" });
    const duplicate = addCheck(draft);
    Object.assign(duplicate, { name: "shared", expression: "id < 10" });
    expect(
      validateDraft(draft, null).some(
        (p) => p.field === `checks.${duplicate.uid}.name`,
      ),
    ).toBe(true);
  });

  it("reserves key names for their backing indexes", () => {
    const draft = fresh();
    draft.keys[0]!.name = "shared";
    const index = addIndex(draft);
    Object.assign(index, {
      name: "shared",
      parts: [{ column: draft.columns[0]!.uid }],
    });
    expect(
      validateDraft(draft, null).some(
        (p) => p.field === `indexes.${index.uid}.name`,
      ),
    ).toBe(true);
  });

  it("reserves exclusion constraint names for their backing indexes", () => {
    const original = designerStructure("postgres-orders.json");
    original.constraints = [
      { name: "shared", definition: "EXCLUDE USING gist (id WITH =)" },
    ];
    const draft = draftFromStructure(original);
    draft.indexes[0]!.name = "shared";
    expect(
      validateDraft(draft, original).some(
        (p) => p.field === `indexes.${draft.indexes[0]!.uid}.name`,
      ),
    ).toBe(true);
  });
  it("is valid as a named blank table", () => {
    expect(messages(fresh())).toEqual([]);
  });

  it("refuses PostgreSQL names the server would truncate", () => {
    const draft = fresh();
    draft.name = "т".repeat(32);
    expect(messages(draft)).toEqual([
      "name: PostgreSQL limits names to 63 bytes; this one is 64 and would be cut short.",
    ]);
  });

  it("refuses empty and duplicate column names", () => {
    const draft = fresh();
    addColumn(draft).name = "id";
    addColumn(draft);
    expect(messages(draft).join("\n")).toMatch(/Another column is named "id"/);
    expect(messages(draft).join("\n")).toMatch(/Name the column/);
  });

  it("refuses an identity that is not an integer or also has a default", () => {
    const draft = fresh();
    draft.columns[0]!.dataType = "text";
    draft.columns[0]!.defaultExpression = "'x'";
    const text = messages(draft).join("\n");
    expect(text).toMatch(/identity column needs smallint, integer or bigint/);
    expect(text).toMatch(/identity column cannot also have a default/);
  });

  it("refuses two primary keys, an empty key and mismatched foreign key columns", () => {
    const draft = fresh();
    addKey(draft, true);
    const fk = addForeignKey(draft);
    fk.columns = [draft.columns[0]!.uid];
    fk.targetTable = "orders";
    fk.targetColumns = ["id", "customer_id"];
    const text = messages(draft).join("\n");
    expect(text).toMatch(/only one primary key/);
    expect(text).toMatch(/Choose at least one column/);
    expect(text).toMatch(/1 column but references 2/);
  });

  it("refuses changes the server cannot make to existing columns", () => {
    const original = designerStructure("postgres-orders.json");
    const draft = draftFromStructure(original);
    draft.columns.find((item) => item.original === "total_cents")!.generated =
      "total";
    expect(
      validateDraft(draft, original).map((problem) => problem.message),
    ).toContain(
      "PostgreSQL cannot change a generated column's expression here. Drop the column and add it again.",
    );
  });
});

it("refuses changes to ClickHouse key columns and a MergeTree without ORDER BY", () => {
  const original = designerStructure("clickhouse-events.json");
  const draft = draftFromStructure(original);
  draft.columns.find((item) => item.original === "at")!.dataType =
    "DateTime64(3)";
  expect(
    validateDraft(draft, original).map((problem) => problem.message),
  ).toContain("This column is part of the table's sorting or primary key.");
  const created = blankDraft("clickhouse", "analytics", "analytics");
  created.name = "t";
  created.clickhouse.orderBy = "";
  expect(
    validateDraft(created, null).map((problem) => problem.message),
  ).toContain("A MergeTree table needs ORDER BY; use tuple() for no order.");
});

it("refuses clearing an existing object's name instead of producing an empty identifier", () => {
  const original = designerStructure("postgres-orders.json");
  const draft = draftFromStructure(original);
  draft.keys[0]!.name = "";
  expect(
    validateDraft(draft, original).some(
      (p) => p.field === `keys.${draft.keys[0]!.uid}.name`,
    ),
  ).toBe(true);
});

it("validates all referenced PostgreSQL identifiers before SQL can truncate them", () => {
  const draft = fresh();
  const fk = addForeignKey(draft);
  fk.columns = [draft.columns[0]!.uid];
  fk.targetNamespace = "т".repeat(32);
  fk.targetTable = "т".repeat(32);
  fk.targetColumns = ["т".repeat(32)];
  expect(
    validateDraft(draft, null)
      .filter((p) => p.message.includes("63 bytes"))
      .map((p) => p.field),
  ).toEqual([
    `foreignKeys.${fk.uid}.targetNamespace`,
    `foreignKeys.${fk.uid}.targetTable`,
    `foreignKeys.${fk.uid}.targetColumns.0`,
  ]);
});

it("refuses renaming an existing ClickHouse skipping index without rebuilding it", () => {
  const original = designerStructure("clickhouse-events.json");
  const draft = draftFromStructure(original);
  draft.indexes[0]!.name = "renamed";
  expect(
    validateDraft(draft, original).some((p) =>
      p.message.includes("cannot rename"),
    ),
  ).toBe(true);
});

it("identifies the exact invalid expression and operator class in an index", () => {
  const draft = fresh();
  const index = addIndex(draft);
  index.parts = [
    { column: draft.columns[0]!.uid },
    { expression: "(", operatorClass: "bad class" },
  ];
  expect(validateDraft(draft, null).map((p) => p.field)).toEqual([
    `indexes.${index.uid}.parts.1.operatorClass`,
    `indexes.${index.uid}.parts.1.expression`,
  ]);
});

it("links method conflicts to a control that stays editable", () => {
  const draft = fresh();
  const index = addIndex(draft);
  index.parts = [{ column: draft.columns[0]!.uid }, { expression: "id + 1" }];
  index.method = "hash";
  index.include = [draft.columns[0]!.uid];
  const errors = validateDraft(draft, null);
  expect(
    errors.find((p) => p.message.includes("supports only one"))?.field,
  ).toBe(`indexes.${index.uid}.method`);
  expect(
    errors.find((p) => p.message.includes("does not support INCLUDE"))?.field,
  ).toBe(`indexes.${index.uid}.method`);
  expect(
    errors.find((p) => p.message.includes("distinct live columns"))?.field,
  ).toBe(`indexes.${index.uid}.include.0`);
});
