import { expect, it } from "vitest";
import { designerStructure } from "./designerFixtures";
import {
  draftFromStructure,
  removeColumn,
  restoreColumn,
  removeItem,
} from "../src/designer/model";
import { designScript } from "../src/designer/generate";
import { validateDraft } from "../src/designer/validate";
import { removalObjects } from "../src/designer/dependencies";

it("lists each object removed with a column once", () => {
  const original = designerStructure("postgres-orders.json");
  const draft = draftFromStructure(original);
  removeColumn(draft, draft.columns.find((c) => c.name === "note")!.uid);
  expect(removalObjects(draft)).toEqual([
    "Column note",
    "index designer_fixture.orders_note_pattern_idx",
    "constraint orders_note_unique on table designer_fixture.orders",
  ]);
  removeItem(draft, "indexes", draft.indexes[0]!.uid);
  expect(removalObjects(draft)).toEqual([
    "Column note",
    "index designer_fixture.orders_note_pattern_idx",
    "constraint orders_note_unique on table designer_fixture.orders",
    "orders_created_idx",
  ]);
});
it("lists ClickHouse expression dependencies once", () => {
  const original = designerStructure("clickhouse-events.json");
  const draft = draftFromStructure(original);
  removeColumn(draft, draft.columns.find((c) => c.name === "payload")!.uid);
  const objects = removalObjects(draft);
  const dropped = draft.indexes.filter((i) => i.dropped);
  expect(dropped.length).toBeGreaterThan(0);
  for (const index of dropped)
    expect(objects.filter((o) => o.includes(index.original!))).toHaveLength(1);
});

it("restores only dependencies removed with a column", () => {
  const original = designerStructure("postgres-orders.json");
  const draft = draftFromStructure(original);
  const note = draft.columns.find((c) => c.name === "note")!;
  removeColumn(draft, note.uid);
  restoreColumn(draft, note.uid);
  expect(designScript(original, draft).statements).toEqual([]);
  removeItem(draft, "indexes", draft.indexes[0]!.uid);
  removeColumn(draft, note.uid);
  restoreColumn(draft, note.uid);
  expect(designScript(original, draft).statements).toEqual([
    'DROP INDEX "designer_fixture"."orders_created_idx";',
  ]);
});
it("blocks a PostgreSQL drop while a generated column survives", () => {
  const original = designerStructure("postgres-orders.json");
  const draft = draftFromStructure(original);
  removeColumn(draft, draft.columns.find((c) => c.name === "total")!.uid);
  expect(
    validateDraft(draft, original).some((p) =>
      p.message.includes("total_cents"),
    ),
  ).toBe(true);
});
it("drops a ClickHouse expression index before its source column", () => {
  const original = designerStructure("clickhouse-events.json");
  const draft = draftFromStructure(original);
  removeColumn(draft, draft.columns.find((c) => c.name === "payload")!.uid);
  expect(designScript(original, draft).statements).toEqual([
    "ALTER TABLE `designer_fixture`.`events` DROP INDEX `payload_tokens`;",
    "ALTER TABLE `designer_fixture`.`events` DROP COLUMN `payload`;",
  ]);
});
it("drops dependent columns before their source after explicit selection", () => {
  const original = designerStructure("postgres-orders.json");
  const draft = draftFromStructure(original);
  removeColumn(draft, draft.columns.find((c) => c.name === "total")!.uid);
  removeColumn(draft, draft.columns.find((c) => c.name === "total_cents")!.uid);
  expect(validateDraft(draft, original)).toEqual([]);
  const sql = designScript(original, draft).sql;
  expect(sql.indexOf('DROP COLUMN "total_cents"')).toBeLessThan(
    sql.indexOf('DROP COLUMN "total"'),
  );
});

import { useTableDesigner } from "../src/designer/useTableDesigner";
import type { ConnectionProfile } from "../src/connections/types";
it("retains remaining drops and comments after a partially applied ClickHouse script", async () => {
  let snapshot = designerStructure("clickhouse-events.json");
  const profile = {
    id: "audit",
    engine: "clickhouse",
    host: "localhost",
    port: 8123,
    database: snapshot.database,
    username: "default",
    readOnly: false,
    ssh: null,
  } as ConnectionProfile;
  const designer = useTableDesigner(
    {
      tableStructure: async () => structuredClone(snapshot),
      columnTypes: async () => [],
      listing: async () => [],
    },
    profile,
    {
      kind: "modify",
      database: snapshot.database,
      namespace: snapshot.namespace,
      name: snapshot.name,
      nodeId: "audit",
    },
    { profile: () => profile },
  );
  await designer.load();
  removeColumn(
    designer.draft.value,
    designer.draft.value.columns.find((c) => c.name === "payload")!.uid,
  );
  designer.draft.value.comment = "Keep this intent";
  snapshot = { ...snapshot, indexes: [] };
  await designer.recoverExecution("Column drop failed.");
  expect(designer.canApply.value).toBe(true);
  expect(designer.script.value?.sql).not.toContain("DROP INDEX");
  expect(designer.script.value?.sql).toContain("DROP COLUMN `payload`");
  expect(designer.script.value?.sql).toContain("Keep this intent");
  expect(await designer.prepare(true)).not.toBeNull();
});

import { recoverDraft } from "../src/designer/recover";
import { addColumn } from "../src/designer/model";
import { referencesColumn } from "../src/designer/dependencies";
it("blocks recovery when a concurrent column reuses a pending new name", () => {
  const original = designerStructure("clickhouse-events.json");
  const desired = draftFromStructure(original);
  const added = addColumn(desired);
  added.name = "new_data";
  added.dataType = "String";
  const fresh = structuredClone(original);
  fresh.columns.push({
    ...fresh.columns[0]!,
    name: "new_data",
    dataType: "UInt64",
    locked: null,
  });
  expect(
    recoverDraft(original, desired, fresh).conflicts.length,
  ).toBeGreaterThan(0);
});
it("keeps live expression dependencies after the draft rewrites them", () => {
  const original = designerStructure("clickhouse-events.json");
  original.columns.push({
    ...original.columns[3]!,
    name: "payload_alias",
    defaultKind: "ALIAS",
    defaultExpression: "lower(payload)",
    codec: null,
  });
  const draft = draftFromStructure(original);
  draft.columns.find((c) => c.name === "payload_alias")!.defaultExpression =
    "'constant'";
  removeColumn(draft, draft.columns.find((c) => c.name === "payload")!.uid);
  expect(
    validateDraft(draft, original).some((p) =>
      p.message.includes("payload_alias"),
    ),
  ).toBe(true);
});
it("does not mistake strings and function names for column references", () => {
  expect(referencesColumn("concat('payload', toString(id))", "payload")).toBe(
    false,
  );
  expect(referencesColumn("payload(id)", "payload")).toBe(false);
  expect(referencesColumn("lower(`payload`)", "payload")).toBe(true);
  expect(referencesColumn('lower("payload")', "payload")).toBe(true);
  expect(referencesColumn("$$payload$$", "payload")).toBe(false);
});
it("retains the ADD half of an interrupted index rebuild", () => {
  const original = designerStructure("clickhouse-events.json");
  const desired = draftFromStructure(original);
  desired.indexes[0]!.parts = [{ expression: "kind" }];
  const fresh = { ...original, indexes: [] };
  const result = recoverDraft(original, desired, fresh);
  expect(result.conflicts).toEqual([]);
  expect(designScript(fresh, result.draft).sql).toContain(
    "ADD INDEX `payload_tokens` kind",
  );
  expect(designScript(fresh, result.draft).sql).not.toContain("DROP INDEX");
});
it("does not replay an already completed column name swap", () => {
  const original = designerStructure("clickhouse-events.json");
  original.indexes = [];
  const desired = draftFromStructure(original);
  desired.columns.find((c) => c.original === "kind")!.name = "payload";
  desired.columns.find((c) => c.original === "payload")!.name = "kind";
  desired.comment = "Remaining comment";
  const fresh = structuredClone(original);
  fresh.columns.find((c) => c.name === "kind")!.name = "temporary";
  fresh.columns.find((c) => c.name === "payload")!.name = "kind";
  fresh.columns.find((c) => c.name === "temporary")!.name = "payload";
  expect(
    recoverDraft(original, desired, fresh).conflicts.length,
  ).toBeGreaterThan(0);
});
it("recognizes doubled and escaped quoted identifiers", () => {
  expect(referencesColumn('length("a""b")', 'a"b')).toBe(true);
  expect(referencesColumn('length("a\\"b")', 'a"b')).toBe(true);
});
it("plans newly discovered automatic dependencies when recovering a pending drop", () => {
  const original = designerStructure("clickhouse-events.json");
  const desired = draftFromStructure(original);
  removeColumn(desired, desired.columns.find((c) => c.name === "payload")!.uid);
  const fresh = structuredClone(original);
  fresh.indexes[0]!.name = "concurrent_payload_index";
  const result = recoverDraft(original, desired, fresh);
  expect(result.conflicts).toEqual([]);
  expect(designScript(fresh, result.draft).sql).toContain(
    "DROP INDEX `concurrent_payload_index`",
  );
});
it("requires explicit selection for ambiguous lambda expression dependencies", () => {
  const original = designerStructure("clickhouse-events.json");
  original.indexes[0]!.parts = [
    { expression: "arrayMap(payload -> payload, [1,2])" },
  ];
  const draft = draftFromStructure(original);
  removeColumn(draft, draft.columns.find((c) => c.name === "payload")!.uid);
  expect(draft.indexes[0]!.dropped).toBe(false);
  expect(
    validateDraft(draft, original).some((p) =>
      p.message.includes("payload_tokens"),
    ),
  ).toBe(true);
});
it("recognizes Nested column paths without matching an unrelated suffix", () => {
  expect(referencesColumn("length(nested.value)", "nested.value")).toBe(true);
  expect(referencesColumn("length(obj.payload)", "payload")).toBe(false);
});
it("keeps shared dependencies dropped until every source is restored", () => {
  const original = designerStructure("postgres-orders.json");
  const draft = draftFromStructure(original);
  const status = draft.columns.find((c) => c.name === "Status")!;
  const total = draft.columns.find((c) => c.name === "total")!;
  removeColumn(draft, status.uid);
  removeColumn(draft, total.uid);
  restoreColumn(draft, status.uid);
  expect(
    draft.indexes.find((i) => i.name === "orders_status_lower_idx")!.dropped,
  ).toBe(true);
  restoreColumn(draft, total.uid);
  expect(
    draft.indexes.find((i) => i.name === "orders_status_lower_idx")!.dropped,
  ).toBe(false);
});
it("keeps an edited index replacement that no longer uses the dropped column", () => {
  const original = designerStructure("clickhouse-events.json");
  const draft = draftFromStructure(original);
  draft.indexes[0]!.parts = [{ expression: "kind" }];
  removeColumn(draft, draft.columns.find((c) => c.name === "payload")!.uid);
  expect(draft.indexes[0]!.dropped).toBe(false);
  expect(designScript(original, draft).sql).toContain(
    "ADD INDEX `payload_tokens` kind",
  );
});
it("keeps an edited PostgreSQL check replacement after dropping its old source", () => {
  const original = designerStructure("postgres-orders.json");
  const draft = draftFromStructure(original);
  draft.checks[0]!.expression = "id > 0";
  removeColumn(draft, draft.columns.find((c) => c.name === "total")!.uid);
  removeColumn(draft, draft.columns.find((c) => c.name === "total_cents")!.uid);
  expect(draft.checks[0]!.dropped).toBe(false);
  expect(designScript(original, draft).sql).toContain("CHECK (id > 0)");
});
