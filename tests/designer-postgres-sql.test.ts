import { describe, expect, it } from "vitest";
import {
  addCheck,
  addColumn,
  addForeignKey,
  addIndex,
  addKey,
  blankDraft,
  draftFromStructure,
  removeColumn,
  restoreColumn,
  type TableDraft,
} from "../src/designer/model";
import { designScript } from "../src/designer/generate";
import { expectGolden, designerStructure } from "./designerFixtures";

/** The draft behind postgres-create.sql, which the Rust live test runs. */
export function invoicesDraft() {
  const draft = blankDraft("postgresql", "sonicdb", "designer_fixture");
  draft.name = "invoices";
  draft.comment = "Issued invoices";
  draft.keys[0]!.name = "invoices_pkey";
  const number = addColumn(draft);
  Object.assign(number, { name: "number", dataType: "text", notNull: true });
  const issued = addColumn(draft);
  Object.assign(issued, {
    name: "issued_on",
    dataType: "date",
    notNull: true,
    defaultExpression: "CURRENT_DATE",
  });
  const order = addColumn(draft);
  Object.assign(order, { name: "order_id", dataType: "bigint" });
  Object.assign(addKey(draft, false), {
    name: "invoices_number_key",
    columns: [number.uid],
  });
  Object.assign(addForeignKey(draft), {
    name: "invoices_order_fkey",
    columns: [order.uid],
    targetTable: "orders",
    targetColumns: ["id"],
    onDelete: "setNull",
  });
  Object.assign(addCheck(draft), {
    name: "invoices_issued_check",
    expression: "issued_on > '2000-01-01'",
  });
  Object.assign(addIndex(draft), {
    name: "invoices_issued_idx",
    parts: [{ column: issued.uid }],
  });
  return draft;
}

describe("CREATE TABLE on PostgreSQL", () => {
  it("writes the golden script", () => {
    const script = designScript(null, invoicesDraft());
    expect(script.warnings).toEqual([]);
    expectGolden("postgres-create.sql", script.sql);
  });

  it("omits NOT NULL on identity columns and names nothing the user left unnamed", () => {
    const draft = blankDraft("postgresql", "sonicdb", "public");
    draft.name = "t";
    expect(designScript(null, draft).sql).toBe(
      'CREATE TABLE "public"."t" (\n    "id" bigint GENERATED ALWAYS AS IDENTITY,\n    PRIMARY KEY ("id")\n);\n',
    );
  });
});

const ordersStructure = () => designerStructure("postgres-orders.json");
const named = (draft: TableDraft, name: string) =>
  draft.columns.find((item) => item.original === name)!;

/** The draft behind postgres-orders-alter.sql, which the Rust live test runs. */
export function ordersAlterDraft() {
  const draft = draftFromStructure(ordersStructure());
  named(draft, "Status").name = "state";
  removeColumn(draft, named(draft, "note").uid);
  Object.assign(addColumn(draft), {
    name: "shipped_at",
    dataType: "timestamptz",
  });
  named(draft, "заметка").dataType = "character varying(80)";
  named(draft, "заметка").comment = "Free text";
  Object.assign(addCheck(draft), {
    name: "orders_state_check",
    expression: "state <> ''",
  });
  Object.assign(addIndex(draft), {
    name: "orders_customer_idx",
    parts: [{ column: named(draft, "customer_id").uid }],
  });
  draft.indexes.find((item) => item.original === "orders_created_idx")!.name =
    "orders_created_at_idx";
  draft.comment = "Customer orders, 2026";
  return draft;
}

describe("ALTER TABLE on PostgreSQL", () => {
  it("is empty when nothing changed, for every fixture table", () => {
    for (const name of [
      "postgres-orders.json",
      "postgres-invoices.json",
      "postgres-orders-altered.json",
    ]) {
      const structure = designerStructure(name);
      expect(designScript(structure, draftFromStructure(structure))).toEqual({
        statements: [],
        sql: "",
        warnings: [],
      });
    }
  });

  it("renames a column without touching the keys and indexes that use it", () => {
    const draft = draftFromStructure(ordersStructure());
    named(draft, "id").name = "order_id";
    named(draft, "Status").name = "state";
    expect(designScript(ordersStructure(), draft).statements).toEqual([
      'ALTER TABLE "designer_fixture"."orders" RENAME COLUMN "id" TO "order_id";',
      'ALTER TABLE "designer_fixture"."orders" RENAME COLUMN "Status" TO "state";',
    ]);
  });

  it("renames keys, checks and indexes in place", () => {
    const draft = draftFromStructure(ordersStructure());
    draft.keys.find((item) => item.primary)!.name = "orders_pk";
    draft.checks[0]!.name = "orders_total_nonnegative";
    draft.indexes.find(
      (item) => item.original === "orders_note_pattern_idx",
    )!.name = "orders_note_like_idx";
    expect(designScript(ordersStructure(), draft).statements).toEqual([
      'ALTER TABLE "designer_fixture"."orders" RENAME CONSTRAINT "orders_pkey" TO "orders_pk";',
      'ALTER TABLE "designer_fixture"."orders" RENAME CONSTRAINT "orders_total_check" TO "orders_total_nonnegative";',
      'ALTER INDEX "designer_fixture"."orders_note_pattern_idx" RENAME TO "orders_note_like_idx";',
    ]);
  });

  it("orders column changes so identity and NOT NULL never conflict", () => {
    const draft = draftFromStructure(ordersStructure());
    const total = named(draft, "total");
    total.defaultExpression = "";
    total.notNull = false;
    named(draft, "id").identity = "always";
    const customer = named(draft, "customer_id");
    customer.identity = "byDefault";
    expect(designScript(ordersStructure(), draft).statements).toEqual([
      'ALTER TABLE "designer_fixture"."orders" ALTER COLUMN "id" SET GENERATED ALWAYS;',
      'ALTER TABLE "designer_fixture"."orders" ALTER COLUMN "customer_id" ADD GENERATED BY DEFAULT AS IDENTITY;',
      'ALTER TABLE "designer_fixture"."orders" ALTER COLUMN "total" DROP DEFAULT;',
      'ALTER TABLE "designer_fixture"."orders" ALTER COLUMN "total" DROP NOT NULL;',
    ]);
  });

  it("drops and adds a changed key, warning when other tables use it", () => {
    const draft = draftFromStructure(ordersStructure());
    draft.keys.find((item) => item.primary)!.columns = [
      named(draft, "id").uid,
      named(draft, "customer_id").uid,
    ];
    const script = designScript(ordersStructure(), draft);
    expect(script.statements).toEqual([
      'ALTER TABLE "designer_fixture"."orders" DROP CONSTRAINT "orders_pkey";',
      'ALTER TABLE "designer_fixture"."orders" ADD CONSTRAINT "orders_pkey" PRIMARY KEY ("id", "customer_id");',
    ]);
    expect(script.warnings.map((warning) => warning.kind)).toEqual([
      "dropReferencedKey",
    ]);
    expect(script.sql).not.toMatch(/CASCADE/);
  });

  it("restoring a dropped column leaves no trace", () => {
    const draft = draftFromStructure(ordersStructure());
    const note = named(draft, "note");
    removeColumn(draft, note.uid);
    restoreColumn(draft, note.uid);
    for (const item of [...draft.keys, ...draft.indexes]) item.dropped = false;
    expect(designScript(ordersStructure(), draft).statements).toEqual([]);
  });

  it("writes the golden script with its warnings", () => {
    const script = designScript(ordersStructure(), ordersAlterDraft());
    expect(script.warnings.map((warning) => warning.kind)).toEqual([
      "dropColumn",
      "typeChange",
    ]);
    expectGolden("postgres-orders-alter.sql", script.sql);
  });
});
