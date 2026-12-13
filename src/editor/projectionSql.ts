import type { Engine } from "../connections/types";
import type { ColumnHint } from "../metadata/completionCatalog";
import { identifierSql, needsQuoting } from "./completionApply";
import { dialectFor } from "./sqlDialects";

const reserved = new Set(
  (["postgresql", "clickhouse", "redshift"] as const).flatMap((engine) =>
    (dialectFor(engine).spec.keywords ?? "").toLowerCase().split(/\s+/),
  ),
);

export function aliasFor(name: string, used: readonly string[]): string {
  const base =
    name
      .toLowerCase()
      .split("_")
      .map((part) => part.match(/^[a-z]/)?.[0] ?? "")
      .join("")
      .slice(0, 50) || "t";
  const taken = new Set(used.map((id) => id.toLowerCase()));
  let alias = base;
  for (
    let n = 2;
    reserved.has(alias) ||
    needsQuoting("postgresql", alias) ||
    taken.has(alias);
    n++
  )
    alias = base + n;
  return alias;
}
export function projectionSql(
  engine: Engine,
  qualifier: string | null,
  columns: readonly ColumnHint[],
): string | null {
  if (
    qualifier === "" ||
    !columns.length ||
    new Set(columns.map((c) => c.name)).size !== columns.length ||
    columns.some((c) => !c.name)
  )
    return null;
  const prefix =
    qualifier === null ? "" : identifierSql(engine, qualifier) + ".";
  return columns.map((c) => prefix + identifierSql(engine, c.name)).join(", ");
}
