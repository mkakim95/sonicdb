import { orderedColumnDrops } from "./dependencies";
import { quoteIdentifier } from "../metadata/tableData";
import type {
  ColumnDraft,
  IndexDraft,
  TableDraft,
  TableStructure,
} from "./model";
import { script, type DesignScript, type DesignWarning } from "./script";
import { columnRenames } from "./columnRenames";

const q = (name: string) => quoteIdentifier("clickhouse", name);

/** A ClickHouse string literal: backslash and quote are escaped. */
export const clickhouseString = (value: string) =>
  `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

function fill(column: ColumnDraft): string {
  const expression = column.defaultExpression.trim();
  if (column.defaultKind === "EPHEMERAL")
    return expression ? ` EPHEMERAL ${expression}` : " EPHEMERAL";
  return expression ? ` ${column.defaultKind} ${expression}` : "";
}

function columnDefinition(column: ColumnDraft): string {
  let text = `${q(column.name)} ${column.dataType.trim()}${fill(column)}`;
  if (column.comment) text += ` COMMENT ${clickhouseString(column.comment)}`;
  if (column.codec.trim()) text += ` CODEC(${column.codec.trim()})`;
  return text;
}

const indexExpression = (index: IndexDraft) =>
  index.parts
    .map((part) => ("expression" in part ? part.expression.trim() : ""))
    .join(", ");
const indexDefinition = (index: IndexDraft) =>
  `INDEX ${q(index.name)} ${indexExpression(index)} TYPE ${index.method.trim()} GRANULARITY ${index.granularity}`;

export function createClickHouseTable(draft: TableDraft): DesignScript {
  const table = `${q(draft.namespace)}.${q(draft.name)}`;
  const options = draft.clickhouse;
  const lines = [
    ...draft.columns.map(columnDefinition),
    ...draft.indexes.map(indexDefinition),
  ];
  const clauses = [
    `ENGINE = ${options.engine.trim()}`,
    options.partitionBy.trim() && `PARTITION BY ${options.partitionBy.trim()}`,
    options.primaryKey.trim() && `PRIMARY KEY ${options.primaryKey.trim()}`,
    options.orderBy.trim() && `ORDER BY ${options.orderBy.trim()}`,
    options.sampleBy.trim() && `SAMPLE BY ${options.sampleBy.trim()}`,
    options.ttl.trim() && `TTL ${options.ttl.trim()}`,
    options.settings.trim() && `SETTINGS ${options.settings.trim()}`,
    draft.comment && `COMMENT ${clickhouseString(draft.comment)}`,
  ].filter(Boolean);
  return script(
    [
      `CREATE TABLE ${table}\n(\n${lines.map((line) => `    ${line}`).join(",\n")}\n)\n${clauses.join("\n")};`,
    ],
    [],
  );
}

/**
 * ClickHouse runs these one at a time and keeps what succeeded, so the
 * statements most likely to be refused — index and column removals — come
 * first. A MODIFY COLUMN preserves an unchanged fill expression on the
 * server, including references updated by RENAME COLUMN. Only an edited
 * expression is restated; codecs and comments retain their draft values.
 */
export function alterClickHouseTable(
  original: TableStructure,
  draft: TableDraft,
): DesignScript {
  if (
    draft.indexes.some(
      (index) =>
        index.original !== null &&
        !index.dropped &&
        index.name !== index.original,
    )
  )
    throw new Error(
      "ClickHouse cannot rename an existing skipping index. Drop it and add a new index explicitly.",
    );
  const table = `${q(original.namespace)}.${q(original.name)}`;
  const alter = (action: string) => `ALTER TABLE ${table} ${action};`;
  const statements: string[] = [];
  const warnings: DesignWarning[] = [];
  let dropsColumn = false;
  const indexBefore = (index: IndexDraft) =>
    original.indexes.find((item) => item.name === index.original)!;
  const indexChanged = (index: IndexDraft) => {
    const before = indexBefore(index);
    const expression =
      "expression" in before.parts[0]! ? before.parts[0].expression : "";
    return (
      index.name !== index.original ||
      indexExpression(index) !== expression ||
      index.method.trim() !== before.method ||
      index.granularity !== (before.granularity ?? 1)
    );
  };

  for (const index of draft.indexes)
    if (index.original !== null && (index.dropped || indexChanged(index)))
      statements.push(alter(`DROP INDEX ${q(index.original)}`));
  for (const column of orderedColumnDrops(draft))
    if (column.original !== null && column.dropped) {
      statements.push(alter(`DROP COLUMN ${q(column.original)}`));
      dropsColumn = true;
      warnings.push({
        kind: "dropColumn",
        message: `Dropping column "${column.original}" deletes its data.`,
      });
    }
  for (const { from, to } of columnRenames(draft))
    statements.push(alter(`RENAME COLUMN ${q(from)} TO ${q(to)}`));
  const live = draft.columns.filter((column) => !column.dropped);
  live.forEach((column, at) => {
    if (column.original !== null) return;
    const after = at === 0 ? "FIRST" : `AFTER ${q(live[at - 1]!.name)}`;
    statements.push(alter(`ADD COLUMN ${columnDefinition(column)} ${after}`));
  });
  for (const column of live) {
    if (column.original === null) continue;
    const before = original.columns.find(
      (item) => item.name === column.original,
    )!;
    const typeChanged = column.dataType.trim() !== before.dataType;
    const fillBefore =
      before.defaultKind === "EPHEMERAL" || !!before.defaultExpression;
    const fillAfter =
      column.defaultKind === "EPHEMERAL" || !!column.defaultExpression.trim();
    const fillChanged =
      fillBefore !== fillAfter ||
      (fillAfter &&
        (column.defaultKind !== (before.defaultKind ?? "DEFAULT") ||
          column.defaultExpression.trim() !==
            (before.defaultExpression ?? "")));
    const codecChanged = column.codec.trim() !== (before.codec ?? "");
    const name = q(column.name);
    if (fillChanged && !fillAfter)
      statements.push(
        alter(
          `MODIFY COLUMN ${name} REMOVE ${before.defaultKind ?? "DEFAULT"}`,
        ),
      );
    const addingOrChangingCodec = codecChanged && !!column.codec.trim();
    if (typeChanged || addingOrChangingCodec || (fillChanged && fillAfter)) {
      const codec = column.codec.trim() ? ` CODEC(${column.codec.trim()})` : "";
      statements.push(
        alter(
          `MODIFY COLUMN ${name} ${column.dataType.trim()}${fillChanged && fillAfter ? fill(column) : ""}${codec}`,
        ),
      );
      if (column.comment && column.comment === (before.comment ?? ""))
        statements.push(
          alter(`COMMENT COLUMN ${name} ${clickhouseString(column.comment)}`),
        );
      if (typeChanged)
        warnings.push({
          kind: "mutation",
          message: `ClickHouse may rewrite data parts in the background to change "${column.name}".`,
        });
    }
    if (codecChanged)
      warnings.push({
        kind: "codec",
        message: `The new codec for "${column.name}" applies to newly written parts. Changing the codec alone does not immediately rewrite existing parts.`,
      });
    if (codecChanged && !column.codec.trim())
      statements.push(alter(`MODIFY COLUMN ${name} REMOVE CODEC`));
    if (column.comment !== (before.comment ?? ""))
      statements.push(
        alter(`COMMENT COLUMN ${name} ${clickhouseString(column.comment)}`),
      );
  }
  for (const column of live) {
    if (!column.materialize || column.original === null) continue;
    statements.push(alter(`MATERIALIZE COLUMN ${q(column.name)}`));
    warnings.push({
      kind: "mutation",
      message: `Materializing "${column.name}" runs a background mutation over stored rows and can be expensive. MATERIALIZED expressions are recomputed; DEFAULT behavior for explicitly supplied values depends on the server version.`,
    });
  }
  for (const index of draft.indexes) {
    if (index.dropped) continue;
    const adding = index.original === null || indexChanged(index);
    if (adding) statements.push(alter(`ADD ${indexDefinition(index)}`));
    if (adding && !index.materialize)
      warnings.push({
        kind: "indexBuild",
        message: `Index "${index.name}" is added as metadata. Historical parts are not built immediately; select Build for existing data to materialize them.`,
      });
    if (index.materialize) {
      statements.push(
        alter(`MATERIALIZE INDEX ${q(index.name)} SETTINGS mutations_sync = 1`),
      );
      warnings.push({
        kind: "mutation",
        message: `ClickHouse builds index "${index.name}" for stored rows. Execution waits for the local mutation to finish; cancellation or a timeout can leave it running. Check mutation progress in Server diagnostics before retrying.`,
      });
    }
  }
  if (draft.comment !== (original.comment ?? ""))
    statements.push(alter(`MODIFY COMMENT ${clickhouseString(draft.comment)}`));
  if (draft.name !== original.name)
    statements.push(
      `RENAME TABLE ${table} TO ${q(original.namespace)}.${q(draft.name)};`,
    );
  if (statements.length > 1)
    warnings.push({
      kind: "nonAtomic",
      message:
        "ClickHouse applies each statement on its own. If one fails, the statements before it stay applied.",
    });
  return script(statements, warnings, dropsColumn);
}
