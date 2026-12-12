import type { Engine } from "../connections/types";
import { quoteIdentifier } from "../metadata/tableData";
import { clauseText } from "./paging";
import { sqlValue, type DisplayCopyCell } from "./gridCopy";
export type FilterMode = "equal" | "exclude" | "null" | "notNull" | "in";
export function combine(base: string, term: string, op: "AND" | "OR") {
  const left = clauseText("where", base);
  const end = left.includes("--") || left.includes("#") ? "\n)" : ")";
  return left ? "(" + left + end + " " + op + " (" + term + ")" : term;
}
export function predicate(
  engine: Engine,
  name: string,
  type: string,
  cells: DisplayCopyCell[],
  mode: FilterMode,
) {
  const col = quoteIdentifier(engine, name);
  const nil = col + " IS NULL";
  const present = col + " IS NOT NULL";
  if (mode === "null") return nil;
  if (mode === "notNull") return present;
  if (!cells.length || cells.some((c) => c.isDefault))
    throw new Error("Select cells with available values.");
  if (mode !== "in") {
    const c = cells[0]!;
    if (c.isNull) return mode === "exclude" ? present : nil;
    return (
      col + (mode === "exclude" ? " <> " : " = ") + sqlValue(c, engine, type)
    );
  }
  const values = [
    ...new Set(
      cells.filter((c) => !c.isNull).map((c) => sqlValue(c, engine, type)),
    ),
  ];
  if (!values.length) return nil;
  const list = col + " IN (" + values.join(", ") + ")";
  return cells.some((c) => c.isNull) ? "(" + list + " OR " + nil + ")" : list;
}
