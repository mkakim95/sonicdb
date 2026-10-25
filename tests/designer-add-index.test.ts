import { expect, it } from "vitest";
import { designerStructure } from "./designerFixtures";
import { addIndex, draftFromStructure } from "../src/designer/model";
import { designScript } from "../src/designer/generate";
import { validateDraft } from "../src/designer/validate";
import { recoverDraft } from "../src/designer/recover";

function pg() {
  const original = designerStructure("postgres-orders.json");
  const draft = draftFromStructure(original);
  const index = addIndex(draft);
  index.name = "qa_index";
  index.parts = [{ column: draft.columns[0]!.uid }];
  return { original, draft, index };
}
it.each(["hash", "gin", "gist", "spgist", "brin"])(
  "rejects unique %s before execution",
  (method) => {
    const { original, draft, index } = pg();
    index.method = method;
    index.unique = true;
    expect(
      validateDraft(draft, original).some((p) => /unique/i.test(p.message)),
    ).toBe(true);
  },
);
it.each(["hash", "spgist"])(
  "rejects multicolumn %s before execution",
  (method) => {
    const { original, draft, index } = pg();
    index.method = method;
    index.parts.push({ column: draft.columns[1]!.uid });
    expect(
      validateDraft(draft, original).some((p) => /one key/i.test(p.message)),
    ).toBe(true);
  },
);
it("rejects names occupied by any relation in the schema", () => {
  const { original, draft, index } = pg();
  original.relationNames = ["orders", "another_table_idx"];
  index.name = "another_table_idx";
  expect(
    validateDraft(draft, original).some((p) =>
      /already.*schema/i.test(p.message),
    ),
  ).toBe(true);
  index.name = "orders";
  expect(
    validateDraft(draft, original).some((p) =>
      /already.*schema/i.test(p.message),
    ),
  ).toBe(true);
});
it("warns about an exact duplicate and ordinary build write locks", () => {
  const { original, draft, index } = pg();
  index.parts = structuredClone(draft.indexes[0]!.parts);
  const warnings = designScript(original, draft).warnings;
  expect(warnings.some((w) => /same definition/.test(w.message))).toBe(true);
  expect(warnings.some((w) => /blocks writes/.test(w.message))).toBe(true);
});
it("renders concurrent builds with ordered keys, operator classes and INCLUDE", () => {
  const { original, draft, index } = pg();
  index.parts = [
    {
      column: draft.columns.find((c) => c.name === "Status")!.uid,
      order: "DESC",
      nulls: "LAST",
      operatorClass: "text_pattern_ops",
    },
  ];
  index.include = [draft.columns.find((c) => c.name === "note")!.uid];
  index.concurrently = true;
  expect(validateDraft(draft, original)).toEqual([]);
  expect(designScript(original, draft).statements).toEqual([
    'CREATE INDEX CONCURRENTLY "qa_index" ON "designer_fixture"."orders" USING btree ("Status" text_pattern_ops DESC NULLS LAST) INCLUDE ("note");',
  ]);
});
it("blocks concurrent creation on a partitioned parent", () => {
  const { original, draft, index } = pg();
  original.partitionKey = "RANGE (id)";
  index.concurrently = true;
  expect(
    validateDraft(draft, original).some((p) => /partitioned/.test(p.message)),
  ).toBe(true);
});
it("recovers ClickHouse ADD success and retries MATERIALIZE alone", () => {
  const original = designerStructure("clickhouse-events.json");
  const draft = draftFromStructure(original);
  const index = addIndex(draft);
  index.name = "qa_payload";
  index.parts = [{ expression: "payload" }];
  index.materialize = true;
  const fresh = structuredClone(original);
  fresh.indexes.push({
    name: index.name,
    unique: false,
    method: "minmax",
    parts: [{ expression: "payload" }],
    predicate: null,
    granularity: 1,
    definition: "INDEX qa_payload payload TYPE minmax GRANULARITY 1",
    editable: true,
  });
  const result = recoverDraft(original, draft, fresh);
  expect(result.conflicts).toEqual([]);
  expect(designScript(fresh, result.draft).statements).toEqual([
    "ALTER TABLE `designer_fixture`.`events` MATERIALIZE INDEX `qa_payload` SETTINGS mutations_sync = 1;",
  ]);
});
it("warns that ClickHouse ADD alone does not build historical parts", () => {
  const original = designerStructure("clickhouse-events.json");
  const draft = draftFromStructure(original);
  const index = addIndex(draft);
  index.name = "qa_payload";
  index.parts = [{ expression: "payload" }];
  expect(
    designScript(original, draft).warnings.some((w) =>
      /historical/i.test(w.message),
    ),
  ).toBe(true);
});

it("rejects a concurrent index mixed with another SQL statement", () => {
  const { original, draft, index } = pg();
  index.concurrently = true;
  draft.comment = "Updated comment";
  expect(
    validateDraft(draft, original).some((p) => /only change/.test(p.message)),
  ).toBe(true);
});
it("recognizes a completed concurrent build after losing its response", () => {
  const { original, draft, index } = pg();
  index.concurrently = true;
  const fresh = structuredClone(original);
  fresh.indexes.push({
    name: index.name,
    unique: false,
    method: "btree",
    parts: [{ column: "id" }],
    predicate: null,
    granularity: null,
    definition: "CREATE INDEX qa_index ON orders(id)",
    editable: true,
  });
  const result = recoverDraft(original, draft, fresh);
  expect(result.conflicts).toEqual([]);
  expect(validateDraft(result.draft, fresh)).toEqual([]);
  expect(designScript(fresh, result.draft).statements).toEqual([]);
});

it("requires a name for a concurrent build so recovery can find a failed one", () => {
  const { original, draft, index } = pg();
  index.name = "";
  expect(validateDraft(draft, original)).toEqual([]);
  index.concurrently = true;
  expect(validateDraft(draft, original)).toEqual([
    {
      field: `indexes.${index.uid}.name`,
      message:
        "Name a concurrent index so an interrupted build can be found and cleaned up.",
    },
  ]);
});
it("blocks a retry while a failed concurrent build left its index invalid", () => {
  const { original, draft, index } = pg();
  index.concurrently = true;
  const fresh = structuredClone(original);
  fresh.indexes.push({
    name: index.name,
    unique: false,
    method: "btree",
    parts: [{ column: "id" }],
    valid: false,
    predicate: null,
    granularity: null,
    definition: "CREATE INDEX qa_index ON orders(id)",
    editable: true,
  });
  expect(recoverDraft(original, draft, fresh).conflicts).toEqual([
    'Index "qa_index" is invalid after an interrupted build. Drop the invalid index or rebuild it in Console, then refresh before retrying.',
  ]);
});

it("allows recovery and removal of an unrelated pre-existing invalid index", () => {
  const { original, draft } = pg();
  draft.indexes.pop();
  original.indexes[0]!.valid = false;
  draft.comment = "Pending comment";
  expect(recoverDraft(original, draft, original).conflicts).toEqual([]);
  draft.indexes[0]!.dropped = true;
  const result = recoverDraft(original, draft, original);
  expect(result.conflicts).toEqual([]);
  expect(designScript(original, result.draft).sql).toContain(
    'DROP INDEX "designer_fixture"."orders_created_idx"',
  );
});

it("keeps advanced catalog options unchanged and preserves them on rebuild", () => {
  const original = designerStructure("postgres-orders.json");
  original.indexes[0]!.options = [
    { order: "DESC", nulls: "LAST", operatorClass: "timestamptz_ops" },
  ];
  original.indexes[0]!.include = ["note"];
  const draft = draftFromStructure(original);
  expect(designScript(original, draft).statements).toEqual([]);
  draft.indexes[0]!.predicate = "id > 0";
  expect(designScript(original, draft).sql).toContain(
    '(\"created_at\" timestamptz_ops DESC NULLS LAST) INCLUDE (\"note\") WHERE id > 0',
  );
});
it("blocks unsafe operator class fragments and unsupported INCLUDE methods", () => {
  const { original, draft, index } = pg();
  index.parts[0]!.operatorClass = "int8_ops); DROP TABLE orders; --";
  expect(
    validateDraft(draft, original).some((p) =>
      /operator class/.test(p.message),
    ),
  ).toBe(true);
  index.parts[0]!.operatorClass = "";
  index.method = "gin";
  index.include = [draft.columns[1]!.uid];
  expect(
    validateDraft(draft, original).some((p) => /INCLUDE/.test(p.message)),
  ).toBe(true);
});

import { useTableDesigner } from "../src/designer/useTableDesigner";
import type { ConnectionProfile } from "../src/connections/types";
it("rechecks schema names at handoff without treating unrelated namespace changes as a stale table", async () => {
  let snapshot = designerStructure("postgres-orders.json");
  const profile = {
    id: "index-qa",
    engine: "postgresql",
    host: "localhost",
    port: 5432,
    database: snapshot.database,
    username: "qa",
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
      kind: "addIndex",
      database: snapshot.database,
      namespace: snapshot.namespace,
      name: snapshot.name,
      nodeId: "qa-table",
    },
    { profile: () => profile },
  );
  await designer.load();
  const index = designer.draft.value.indexes.find(
    (i) => i.uid === designer.indexTarget.value,
  )!;
  index.parts = [{ column: designer.draft.value.columns[0]!.uid }];
  snapshot = {
    ...snapshot,
    relationNames: [...snapshot.relationNames!, index.name],
  };
  expect(await designer.prepare(false)).toBeNull();
  expect(designer.applyError.value).toMatch(/already exists/);
  index.name = "available_idx";
  expect((await designer.prepare(false))?.sql).toContain(
    'CREATE INDEX "available_idx"',
  );
  expect(designer.stale.value).toBe(false);
});
it("keeps the compact ClickHouse target visible after partial execution recovery", async () => {
  let snapshot = designerStructure("clickhouse-events.json");
  const profile = {
    id: "index-qa",
    engine: "clickhouse",
    host: "localhost",
    port: 8123,
    database: snapshot.database,
    username: "qa",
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
      kind: "addIndex",
      database: snapshot.database,
      namespace: snapshot.namespace,
      name: snapshot.name,
      nodeId: "qa-table",
    },
    { profile: () => profile },
  );
  await designer.load();
  const index = designer.draft.value.indexes.find(
    (i) => i.uid === designer.indexTarget.value,
  )!;
  index.parts = [{ expression: "payload" }];
  index.materialize = true;
  snapshot.indexes.unshift({
    name: index.name,
    unique: false,
    method: "minmax",
    parts: [{ expression: "payload" }],
    granularity: 1,
    predicate: null,
    definition: "INDEX events_idx payload TYPE minmax GRANULARITY 1",
    editable: true,
  });
  await designer.recoverExecution("Materialize permission denied");
  expect(designer.recoveryConflicts.value).toEqual([]);
  expect(
    designer.draft.value.indexes.find(
      (i) => i.uid === designer.indexTarget.value,
    )?.name,
  ).toBe(index.name);
  expect(designer.script.value?.statements).toEqual([
    "ALTER TABLE `designer_fixture`.`events` MATERIALIZE INDEX `events_idx` SETTINGS mutations_sync = 1;",
  ]);
});
