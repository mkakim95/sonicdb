import { invokeCommand as invoke } from "../ipc/commands";

export const warningText = {
  deleteWithoutWhere: "DELETE without WHERE can delete every row in the table.",
  updateWithoutWhere: "UPDATE without WHERE can change every row in the table.",
  drop: "DROP removes database objects and may delete their data.",
  alterDrop:
    "ALTER TABLE … DROP deletes a column or partition together with its data.",
  truncate: "TRUNCATE removes all rows from the affected tables.",
} as const;

export type QueryWarning = keyof typeof warningText;
export interface ColumnDropContext {
  column: string;
  columnCount?: number;
  table: string;
  objects: string[];
}
export interface QuerySafetyRequest {
  dropContext?: ColumnDropContext;
  sql: string;
  warnings: QueryWarning[];
  target: string;
}

export async function checkQuerySafety(
  profileId: string,
  sql: string,
): Promise<QueryWarning[]> {
  const warnings = await invoke("query_safety", { profileId, sql });
  if (
    !Array.isArray(warnings) ||
    !warnings.every(
      (warning) =>
        typeof warning === "string" &&
        Object.prototype.hasOwnProperty.call(warningText, warning),
    )
  )
    throw new Error("Query safety check returned an invalid response.");
  return warnings as QueryWarning[];
}
