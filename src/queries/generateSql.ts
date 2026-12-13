import type { Engine } from "../connections/types";
import type { RelationColumn } from "../metadata/types";
import { quoteIdentifier } from "../metadata/tableData";
export type SqlAction =
  "columns" | "count" | "byKey" | "insert" | "update" | "delete";
export type GenerationInput = {
  engine: Engine;
  namespace: string;
  name: string;
  readOnly: boolean;
  ordinary: boolean;
  primary: string[] | null;
  columns: Pick<
    RelationColumn,
    "name" | "generated" | "identityAlways" | "hasDefault"
  >[];
};
function parameter(
  role: "key" | "set" | "value",
  name: string,
  used: Set<string>,
) {
  const base =
    ":" +
    role +
    "_" +
    (name.toLowerCase().replace(/[^a-z0-9_]+/g, "_") || "column");
  let next = base;
  for (let n = 2; used.has(next); n++) next = base + "_" + n;
  used.add(next);
  return next;
}
export function generateSql(
  input: GenerationInput,
  action: SqlAction,
): string | null {
  const { engine, namespace, name, columns, primary, ordinary, readOnly } =
    input;
  const quote = (id: string) => quoteIdentifier(engine, id);
  const table = quote(namespace) + "." + quote(name);
  const finish = (sql: string) =>
    new TextEncoder().encode(sql + ";\n").length <= 1048576 ? sql + ";" : null;
  if (!namespace || !name) return null;
  if (action === "count") return finish("SELECT COUNT(*) FROM " + table);
  const names = new Set(columns.map((c) => c.name));
  if (!columns.length || names.has("") || names.size !== columns.length)
    return null;
  const select =
    "SELECT " + [...names].map(quote).join(", ") + " FROM " + table;
  if (action === "columns") return finish(select);
  if (!ordinary) return null;
  if (
    action !== "byKey" &&
    (readOnly ||
      columns.some((c) =>
        [c.generated, c.identityAlways, c.hasDefault].some(
          (flag) => typeof flag !== "boolean",
        ),
      ))
  )
    return null;
  const used = new Set<string>();
  const writable = columns.filter((c) => !c.identityAlways && !c.generated);
  if (action === "insert") {
    const fields = writable.filter((c) => !c.hasDefault).map((c) => c.name);
    if (!fields.length) return null;
    return finish(
      `INSERT INTO ${table} (${fields.map(quote).join(", ")}) VALUES (${fields.map((field) => parameter("value", field, used)).join(", ")})`,
    );
  }
  if (
    engine !== "postgresql" ||
    !primary?.length ||
    new Set(primary).size !== primary.length ||
    !primary.every((key) => names.has(key))
  )
    return null;
  const assign = (role: "set" | "key", field: string) =>
    quote(field) + " = " + parameter(role, field, used);
  const where =
    " WHERE " + primary.map((key) => assign("key", key)).join(" AND ");
  if (action === "byKey") return finish(select + where);
  if (action === "delete") return finish("DELETE FROM " + table + where);
  const changes = writable
    .filter((c) => !primary.includes(c.name))
    .map((c) => assign("set", c.name));
  return action === "update" && changes.length
    ? finish("UPDATE " + table + " SET " + changes.join(", ") + where)
    : null;
}
