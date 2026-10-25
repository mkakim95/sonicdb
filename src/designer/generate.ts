import { indexDefinitionKey } from "./indexes";
import { createClickHouseTable, alterClickHouseTable } from "./clickhouseSql";
import type { TableStructure } from "../ipc/generated/TableStructure";
import type { TableDraft } from "./model";
import { createPostgresTable, alterPostgresTable } from "./postgresSql";
import type { DesignScript } from "./script";

/** CREATE when there is no table yet, ALTER against the structure read. */
export function designScript(
  original: TableStructure | null,
  draft: TableDraft,
): DesignScript {
  const result = generate(original, draft);
  const live = draft.indexes.filter((i) => !i.dropped);
  for (const index of live.filter((i) => i.original === null)) {
    const duplicate = live.find(
      (i) =>
        i.uid !== index.uid &&
        indexDefinitionKey(i) === indexDefinitionKey(index),
    );
    if (duplicate)
      result.warnings.push({
        kind: "duplicateIndex",
        message: `Index "${index.name}" has the same definition as "${duplicate.name}". It adds storage and write overhead; consider keeping only one.`,
      });
  }
  return result;
}

function generate(
  original: TableStructure | null,
  draft: TableDraft,
): DesignScript {
  if (draft.engine === "clickhouse")
    return original
      ? alterClickHouseTable(original, draft)
      : createClickHouseTable(draft);
  if (original) return alterPostgresTable(original, draft);
  return createPostgresTable(draft);
}
