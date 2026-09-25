import { quoteIdentifier } from "../metadata/tableData";
import type { RelationInfo } from "../metadata/types";
import { literal } from "./tableEdits";

export interface RowTarget {
  namespace: string;
  relation: string;
  filter: string;
  label: string;
}

function filter(
  columns: string[],
  valueColumns: string[],
  row: Record<string, string | null>,
): string | null {
  if (columns.length !== valueColumns.length || !columns.length) return null;
  const values = valueColumns.map((name) => row[name]);
  if (values.some((value) => value === null || value === undefined))
    return null;
  return columns
    .map(
      (name, index) =>
        `${quoteIdentifier("postgresql", name)} = ${literal({ text: values[index]! })}`,
    )
    .join(" AND ");
}

export function referencedRow(
  info: RelationInfo,
  column: string,
  row: Record<string, string | null>,
): RowTarget | null {
  const fk = info.foreignKeys.find((item) => item.columns.includes(column));
  if (!fk) return null;
  const where = filter(fk.targetColumns, fk.columns, row);
  return where
    ? {
        namespace: fk.targetNamespace,
        relation: fk.targetRelation,
        filter: where,
        label: `Go to ${fk.targetNamespace}.${fk.targetRelation}`,
      }
    : null;
}

export function referencingRows(
  info: RelationInfo,
  row: Record<string, string | null>,
): RowTarget[] {
  return info.referencedBy.flatMap((reference) => {
    const where = filter(reference.columns, reference.targetColumns, row);
    return where
      ? [
          {
            namespace: reference.sourceNamespace,
            relation: reference.sourceRelation,
            filter: where,
            label: `${reference.sourceNamespace}.${reference.sourceRelation} (${reference.columns.join(", ")})`,
          },
        ]
      : [];
  });
}
