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
  if (draft.engine === "clickhouse")
    return original
      ? alterClickHouseTable(original, draft)
      : createClickHouseTable(draft);
  if (original) return alterPostgresTable(original, draft);
  return createPostgresTable(draft);
}
