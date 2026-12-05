import { describe, expect, it } from "vitest";
import {
  addColumn,
  addIndex,
  blankDraft,
  draftFromStructure,
  moveColumn,
  removeColumn,
  removeItem,
  type TableDraft,
} from "../src/designer/model";
import { designScript } from "../src/designer/generate";
import { clickhouseString } from "../src/designer/clickhouseSql";
import { designerStructure, expectGolden } from "./designerFixtures";

const events = () => designerStructure("clickhouse-events.json");
const named = (draft: TableDraft, name: string) =>
  draft.columns.find((item) => item.original === name)!;

export function sessionsDraft() {
  const draft = blankDraft(
    "clickhouse",
    "designer_fixture",
    "designer_fixture",
  );
  draft.name = "sessions";
  draft.comment = "Sessions";
  Object.assign(addColumn(draft), { name: "started", dataType: "DateTime" });
  Object.assign(addColumn(draft), {
    name: "login",
    dataType: "String",
    defaultExpression: "''",
    comment: "Login name",
  });
  Object.assign(addIndex(draft), {
    name: "login_bloom",
    parts: [{ expression: "login" }],
    method: "bloom_filter",
    granularity: 1,
  });
  Object.assign(draft.clickhouse, {
    engine: "ReplacingMergeTree",
    orderBy: "(id, started)",
    partitionBy: "toYYYYMM(started)",
    settings: "index_granularity = 8192",
  });
  return draft;
}

export function eventsAlterDraft() {
  const draft = draftFromStructure(events());
  removeItem(draft, "indexes", draft.indexes[0]!.uid);
  const kind = named(draft, "kind");
  kind.name = "event_kind";
  kind.defaultExpression = "'view'";
  const agent = addColumn(draft);
  Object.assign(agent, { name: "user_agent", dataType: "String" });
  while (
    draft.columns.indexOf(agent) >
    draft.columns.indexOf(named(draft, "payload")) + 1
  )
    moveColumn(draft, agent.uid, -1);
  Object.assign(addIndex(draft), {
    name: "kind_set",
    parts: [{ expression: "event_kind" }],
    method: "set(100)",
    granularity: 2,
  });
  draft.comment = "Click stream v2";
  return draft;
}

describe("ClickHouse scripts", () => {
  it.each(["DEFAULT", "MATERIALIZED", "ALIAS"])(
    "keeps the server's renamed references in an unchanged %s expression during a type change",
    (kind) => {
      const original = events();
      const day = original.columns.find((c) => c.name === "day")!;
      day.defaultKind = kind;
      day.defaultExpression = "length(kind)";
      const draft = draftFromStructure(original);
      named(draft, "kind").name = "event_kind";
      named(draft, "day").dataType = "UInt64";
      expect(designScript(original, draft).statements).toEqual([
        "ALTER TABLE `designer_fixture`.`events` RENAME COLUMN `kind` TO `event_kind`;",
        "ALTER TABLE `designer_fixture`.`events` MODIFY COLUMN `day` UInt64;",
      ]);
    },
  );

  it("frees a dropped ClickHouse column's name before reusing it", () => {
    const original = events();
    const draft = draftFromStructure(original);
    removeColumn(draft, named(draft, "payload").uid);
    named(draft, "kind").name = "payload";
    const script = designScript(original, draft);
    expect(script.statements).toEqual([
      "ALTER TABLE `designer_fixture`.`events` DROP INDEX `payload_tokens`;",
      "ALTER TABLE `designer_fixture`.`events` DROP COLUMN `payload`;",
      "ALTER TABLE `designer_fixture`.`events` RENAME COLUMN `kind` TO `payload`;",
    ]);
    expect(script.dropsColumnOrConstraint).toBe(true);
  });

  it("swaps ClickHouse column names without colliding", () => {
    const original = events();
    const draft = draftFromStructure(original);
    named(draft, "kind").name = "payload";
    named(draft, "payload").name = "kind";
    expect(designScript(original, draft).statements).toEqual([
      "ALTER TABLE `designer_fixture`.`events` RENAME COLUMN `kind` TO `__sonicdb_rename_1`;",
      "ALTER TABLE `designer_fixture`.`events` RENAME COLUMN `payload` TO `kind`;",
      "ALTER TABLE `designer_fixture`.`events` RENAME COLUMN `__sonicdb_rename_1` TO `payload`;",
    ]);
  });
  it("escapes string literals with backslashes", () => {
    expect(clickhouseString("it's a \\ path")).toBe("'it\\'s a \\\\ path'");
  });

  it("writes the golden CREATE script", () => {
    expectGolden(
      "clickhouse-create.sql",
      designScript(null, sessionsDraft()).sql,
    );
  });

  it("is empty when nothing changed", () => {
    for (const name of [
      "clickhouse-events.json",
      "clickhouse-sessions.json",
      "clickhouse-events-altered.json",
    ]) {
      const structure = designerStructure(name);
      expect(
        designScript(structure, draftFromStructure(structure)).statements,
      ).toEqual([]);
    }
  });

  it("keeps a renamed column's fill, codec and comment, and changes only what changed", () => {
    const draft = draftFromStructure(events());
    named(draft, "payload").name = "body";
    expect(designScript(events(), draft).statements).toEqual([
      "ALTER TABLE `designer_fixture`.`events` RENAME COLUMN `payload` TO `body`;",
    ]);
  });

  it("writes the golden ALTER script and says it is not atomic", () => {
    const script = designScript(events(), eventsAlterDraft());
    expect(script.warnings.map((warning) => warning.kind)).toContain(
      "nonAtomic",
    );
    expectGolden("clickhouse-events-alter.sql", script.sql);
  });
});

it("applies an EPHEMERAL default kind without an expression", () => {
  const original = events();
  const draft = draftFromStructure(original);
  named(draft, "payload").defaultKind = "EPHEMERAL";
  expect(designScript(original, draft).statements).toEqual([
    "ALTER TABLE `designer_fixture`.`events` MODIFY COLUMN `payload` String EPHEMERAL CODEC(ZSTD(3));",
  ]);
});

it("removes an expressionless EPHEMERAL default kind", () => {
  const original = events();
  original.columns.find((c) => c.name === "payload")!.defaultKind = "EPHEMERAL";
  const draft = draftFromStructure(original);
  named(draft, "payload").defaultKind = "DEFAULT";
  expect(designScript(original, draft).statements).toEqual([
    "ALTER TABLE `designer_fixture`.`events` MODIFY COLUMN `payload` REMOVE EPHEMERAL;",
  ]);
});

it("does not silently rebuild a ClickHouse index when only its name changes", () => {
  const original = events();
  const draft = draftFromStructure(original);
  draft.indexes[0]!.name = "renamed";
  expect(() => designScript(original, draft)).toThrow(/cannot rename/);
});

it("removes an old default before modifying column type", () => {
  const original = events();
  original.columns.find((c) => c.name === "payload")!.defaultKind = "DEFAULT";
  original.columns.find((c) => c.name === "payload")!.defaultExpression =
    "'{}'";
  const draft = draftFromStructure(original);
  const payload = named(draft, "payload");
  payload.dataType = "Int64";
  payload.defaultExpression = "";
  expect(designScript(original, draft).statements).toEqual([
    "ALTER TABLE `designer_fixture`.`events` MODIFY COLUMN `payload` REMOVE DEFAULT;",
    "ALTER TABLE `designer_fixture`.`events` MODIFY COLUMN `payload` Int64 CODEC(ZSTD(3));",
  ]);
});

it("removes a codec without emitting a redundant MODIFY COLUMN that could strip TTL", () => {
  const original = events();
  const draft = draftFromStructure(original);
  named(draft, "payload").codec = "";
  expect(designScript(original, draft).statements).toEqual([
    "ALTER TABLE `designer_fixture`.`events` MODIFY COLUMN `payload` REMOVE CODEC;",
  ]);
});
