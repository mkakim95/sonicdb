import { indexParts } from "./indexes";
import { orderedColumnDrops } from "./dependencies";
import { quoteIdentifier } from "../metadata/tableData";
import { literal } from "../queries/tableEdits";
import {
  columnName,
  type CheckDraft,
  type ColumnDraft,
  type ForeignKeyAction,
  type ForeignKeyDraft,
  type IndexDraft,
  type IndexPartDraft,
  type TableStructure,
  type KeyDraft,
  type TableDraft,
} from "./model";
import { script, type DesignScript, type DesignWarning } from "./script";
import { columnRenames } from "./columnRenames";
import { orderRenames, type Rename } from "./renames";

export const q = (name: string) => quoteIdentifier("postgresql", name);
export const commentLiteral = (text: string) =>
  text ? literal({ text }) : "NULL";

const ACTIONS: Record<ForeignKeyAction, string> = {
  noAction: "NO ACTION",
  restrict: "RESTRICT",
  cascade: "CASCADE",
  setNull: "SET NULL",
  setDefault: "SET DEFAULT",
};

export const identityClause = (column: ColumnDraft) =>
  `GENERATED ${column.identity === "always" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`;

/** A column as CREATE TABLE and ADD COLUMN spell it. */
export function columnDefinition(column: ColumnDraft): string {
  const parts = [q(column.name), column.dataType.trim()];
  if (column.collation.trim()) parts.push(`COLLATE ${column.collation.trim()}`);
  if (column.identity) parts.push(identityClause(column));
  else if (column.generated.trim())
    parts.push(`GENERATED ALWAYS AS (${column.generated.trim()}) STORED`);
  else if (column.defaultExpression.trim())
    parts.push(`DEFAULT ${column.defaultExpression.trim()}`);
  // An identity column is NOT NULL already; saying so again is noise.
  if (column.notNull && !column.identity) parts.push("NOT NULL");
  return parts.join(" ");
}

const named = (name: string) => (name ? `CONSTRAINT ${q(name)} ` : "");
const columnList = (draft: TableDraft, uids: number[]) =>
  uids.map((uid) => q(columnName(draft, uid))).join(", ");

export const keyClause = (draft: TableDraft, key: KeyDraft) =>
  `${named(key.name)}${key.primary ? "PRIMARY KEY" : "UNIQUE"} (${columnList(draft, key.columns)})`;

export function foreignKeyClause(
  draft: TableDraft,
  fk: ForeignKeyDraft,
): string {
  let clause = `${named(fk.name)}FOREIGN KEY (${columnList(draft, fk.columns)}) REFERENCES ${q(fk.targetNamespace)}.${q(fk.targetTable)} (${fk.targetColumns.map(q).join(", ")})`;
  if (fk.onUpdate !== "noAction")
    clause += ` ON UPDATE ${ACTIONS[fk.onUpdate]}`;
  if (fk.onDelete !== "noAction")
    clause += ` ON DELETE ${ACTIONS[fk.onDelete]}`;
  if (fk.deferrable)
    clause += fk.initiallyDeferred
      ? " DEFERRABLE INITIALLY DEFERRED"
      : " DEFERRABLE";
  return clause;
}

export const checkClause = (check: CheckDraft) =>
  `${named(check.name)}CHECK (${check.expression.trim()})`;

/** An expression part is always parenthesized, which PostgreSQL accepts for any expression. */
export function createIndex(
  draft: TableDraft,
  table: string,
  index: IndexDraft,
): string {
  const parts = index.parts
    .map((part) =>
      [
        "column" in part
          ? q(columnName(draft, part.column))
          : `(${part.expression.trim()})`,
        part.operatorClass?.trim(),
        part.order,
        part.nulls ? `NULLS ${part.nulls}` : "",
      ]
        .filter(Boolean)
        .join(" "),
    )
    .join(", ");
  const name = index.name ? `${q(index.name)} ` : "";
  const where = index.predicate.trim()
    ? ` WHERE ${index.predicate.trim()}`
    : "";
  const include = index.include.length
    ? ` INCLUDE (${columnList(draft, index.include)})`
    : "";
  return `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${index.concurrently ? "CONCURRENTLY " : ""}${name}ON ${table} USING ${index.method} (${parts})${include}${where};`;
}

const live = <T extends { dropped: boolean }>(items: T[]) =>
  items.filter((item) => !item.dropped);

export function createPostgresTable(draft: TableDraft): DesignScript {
  const table = `${q(draft.namespace)}.${q(draft.name)}`;
  const lines = [
    ...live(draft.columns).map(columnDefinition),
    ...live(draft.keys).map((key) => keyClause(draft, key)),
    ...live(draft.foreignKeys).map((fk) => foreignKeyClause(draft, fk)),
    ...live(draft.checks).map(checkClause),
  ];
  const statements = [
    `CREATE TABLE ${table} (\n${lines.map((line) => `    ${line}`).join(",\n")}\n);`,
  ];
  for (const index of live(draft.indexes))
    statements.push(createIndex(draft, table, index));
  if (draft.comment)
    statements.push(
      `COMMENT ON TABLE ${table} IS ${commentLiteral(draft.comment)};`,
    );
  for (const column of live(draft.columns))
    if (column.comment)
      statements.push(
        `COMMENT ON COLUMN ${table}.${q(column.name)} IS ${commentLiteral(column.comment)};`,
      );
  return script(statements, []);
}

const sameList = <T>(a: T[], b: T[]) =>
  a.length === b.length && a.every((value, index) => value === b[index]);
const existing = <T extends { original: string | null }>(items: T[]) =>
  items.filter(
    (item): item is T & { original: string } => item.original !== null,
  );

/**
 * The statements that turn `original` into `draft`, in an order PostgreSQL
 * accepts: what goes away first, then renames, columns, additions, comments,
 * and the table's own name last so every statement before names it the same
 * way. Items are matched by their server name, columns by uid, so a rename is
 * a rename. The console sends the script as one simple query, which
 * PostgreSQL runs in one implicit transaction.
 */
export function alterPostgresTable(
  original: TableStructure,
  draft: TableDraft,
): DesignScript {
  const table = `${q(original.namespace)}.${q(original.name)}`;
  const alter = (action: string) => `ALTER TABLE ${table} ${action};`;
  const statements: string[] = [];
  const warnings: DesignWarning[] = [];
  let dropsColumnOrConstraint = false;
  const drop = (kind: "COLUMN" | "CONSTRAINT", name: string) => {
    statements.push(alter(`DROP ${kind} ${q(name)}`));
    dropsColumnOrConstraint = true;
  };
  const warn = (kind: DesignWarning["kind"], message: string) =>
    warnings.push({ kind, message });
  const uidOf = (name: string) =>
    draft.columns.find((item) => item.original === name)?.uid ?? -1;
  const uids = (names: string[]) => names.map(uidOf);

  const keyBefore = (key: KeyDraft) =>
    original.keys.find((item) => item.name === key.original)!;
  const fkBefore = (fk: ForeignKeyDraft) =>
    original.foreignKeys.find((item) => item.name === fk.original)!;
  const checkBefore = (check: CheckDraft) =>
    original.checks.find((item) => item.name === check.original)!;
  const indexBefore = (index: IndexDraft) =>
    original.indexes.find((item) => item.name === index.original)!;

  const keyChanged = (key: KeyDraft) =>
    key.primary !== keyBefore(key).primary ||
    !sameList(key.columns, uids(keyBefore(key).columns));
  const fkChanged = (fk: ForeignKeyDraft) => {
    const before = fkBefore(fk);
    return (
      !sameList(fk.columns, uids(before.columns)) ||
      fk.targetNamespace !== before.targetNamespace ||
      fk.targetTable !== before.targetTable ||
      !sameList(fk.targetColumns, before.targetColumns) ||
      fk.onUpdate !== before.onUpdate ||
      fk.onDelete !== before.onDelete ||
      fk.deferrable !== before.deferrable ||
      fk.initiallyDeferred !== before.initiallyDeferred
    );
  };
  const checkChanged = (check: CheckDraft) =>
    check.expression.trim() !== checkBefore(check).expression;
  const samePart = (
    part: IndexPartDraft,
    before: TableStructure["indexes"][number]["parts"][number],
  ) =>
    "column" in part
      ? "column" in before && uidOf(before.column) === part.column
      : "expression" in before && part.expression.trim() === before.expression;
  const indexChanged = (index: IndexDraft) => {
    const before = indexBefore(index);
    return (
      index.unique !== before.unique ||
      index.method !== before.method ||
      index.predicate.trim() !== (before.predicate ?? "") ||
      index.parts.length !== before.parts.length ||
      index.parts.some(
        (part, at) =>
          !samePart(part, before.parts[at]!) ||
          JSON.stringify(indexParts([part])[0]) !==
            JSON.stringify(
              indexParts([
                {
                  ...part,
                  order: undefined,
                  nulls: undefined,
                  operatorClass: undefined,
                  ...(before.options?.[at] ?? {}),
                } as IndexPartDraft,
              ])[0],
            ),
      ) ||
      !sameList(index.include, uids(before.include ?? []))
    );
  };
  /** Dropped, or edited beyond its name: either way the old one goes. */
  const replaced = <T extends { dropped: boolean; editable: boolean }>(
    item: T,
    changed: (item: T) => boolean,
  ) => item.dropped || (item.editable && changed(item));

  // 1. What goes away or changes. Foreign keys first: one may use a key.
  for (const fk of existing(draft.foreignKeys))
    if (replaced(fk, fkChanged)) drop("CONSTRAINT", fk.original);
  for (const key of existing(draft.keys))
    if (replaced(key, keyChanged)) {
      drop("CONSTRAINT", key.original);
      if (key.referenced)
        warn(
          "dropReferencedKey",
          `Foreign keys in other tables use key "${key.original}". PostgreSQL refuses to drop it while they exist, and SonicDB never adds CASCADE.`,
        );
    }
  for (const check of existing(draft.checks))
    if (replaced(check, checkChanged)) drop("CONSTRAINT", check.original);
  for (const constraint of existing(draft.constraints))
    if (constraint.dropped) drop("CONSTRAINT", constraint.original);
  for (const index of existing(draft.indexes))
    if (replaced(index, indexChanged)) {
      statements.push(
        `DROP INDEX ${q(original.namespace)}.${q(index.original)};`,
      );
      if (!index.dropped)
        warn(
          "rebuildIndex",
          `Index "${index.name || index.original}" is dropped and created again.`,
        );
    }

  // 2. Renames of what stays, before anything new can take an old name.
  const renamed = <
    T extends {
      dropped: boolean;
      editable: boolean;
      name: string;
      original: string;
    },
  >(
    item: T,
    changed: (item: T) => boolean,
  ) =>
    !item.dropped &&
    item.name !== item.original &&
    !(item.editable && changed(item));
  // Constraint names are unique in the table; keys, exclusion constraints and
  // indexes also name a relation in the schema. A chain or swap of names is
  // ordered so each destination is free, through a temporary name if needed.
  const renames: (Rename & { index: boolean })[] = [];
  const rename = (
    item: { original: string; name: string },
    spaces: string[],
    index = false,
  ) => renames.push({ from: item.original, to: item.name, spaces, index });
  for (const fk of existing(draft.foreignKeys))
    if (renamed(fk, fkChanged)) rename(fk, ["constraints"]);
  for (const key of existing(draft.keys))
    if (renamed(key, keyChanged)) rename(key, ["constraints", "relations"]);
  for (const check of existing(draft.checks))
    if (renamed(check, checkChanged)) rename(check, ["constraints"]);
  for (const constraint of existing(draft.constraints))
    if (!constraint.dropped && constraint.name !== constraint.original)
      rename(
        constraint,
        /^EXCLUDE\b/i.test(constraint.definition)
          ? ["constraints", "relations"]
          : ["constraints"],
      );
  for (const index of existing(draft.indexes))
    if (renamed(index, indexChanged)) rename(index, ["relations"], true);
  const reserved = [
    draft.name,
    original.name,
    ...(original.relationNames ?? []),
    ...[
      ...draft.keys,
      ...draft.foreignKeys,
      ...draft.checks,
      ...draft.constraints,
      ...draft.indexes,
    ].flatMap((item) => [item.name, item.original ?? item.name]),
  ];
  // Validation reports names that stay; the server is the last word on them.
  for (const { from, to, index } of orderRenames(
    renames,
    {},
    reserved,
    "A rename conflicts with a name that stays.",
  ))
    statements.push(
      index
        ? `ALTER INDEX ${q(original.namespace)}.${q(from)} RENAME TO ${q(to)};`
        : alter(`RENAME CONSTRAINT ${q(from)} TO ${q(to)}`),
    );

  // 3. Columns: free removed names, rename, add, then change in place.
  for (const column of orderedColumnDrops(draft))
    if (column.dropped) {
      drop("COLUMN", column.original!);
      warn(
        "dropColumn",
        `Dropping column "${column.original}" deletes its data.`,
      );
    }
  for (const { from, to } of columnRenames(draft))
    statements.push(alter(`RENAME COLUMN ${q(from)} TO ${q(to)}`));
  for (const column of draft.columns)
    if (column.original === null && !column.dropped) {
      statements.push(alter(`ADD COLUMN ${columnDefinition(column)}`));
      if (
        column.notNull &&
        !column.identity &&
        (!column.defaultExpression.trim() ||
          /^null$/i.test(column.defaultExpression.trim())) &&
        !column.generated.trim()
      )
        warn(
          "addNotNull",
          `Adding NOT NULL column "${column.name}" without a non-NULL default fails if the table has rows.`,
        );
    }
  for (const column of existing(draft.columns)) {
    if (column.dropped) continue;
    const before = original.columns.find(
      (item) => item.name === column.original,
    )!;
    const name = q(column.name);
    const type = column.dataType.trim();
    const collation = column.collation.trim();
    const typeChanged =
      type !== before.dataType || collation !== (before.collation ?? "");
    const defaultBefore = before.defaultExpression ?? "";
    const defaultAfter = column.defaultExpression.trim();
    // USING converts stored values, not the old default. Remove that default
    // before TYPE and restore the desired one against the resulting type.
    const defaultDropped = !!defaultBefore && (!defaultAfter || typeChanged);
    if (defaultDropped)
      statements.push(alter(`ALTER COLUMN ${name} DROP DEFAULT`));
    if (before.identity && !column.identity)
      statements.push(alter(`ALTER COLUMN ${name} DROP IDENTITY`));
    if (typeChanged) {
      const using = column.using.trim() ? ` USING ${column.using.trim()}` : "";
      statements.push(
        alter(
          `ALTER COLUMN ${name} TYPE ${type}${collation ? ` COLLATE ${collation}` : ""}${using}`,
        ),
      );
      warn(
        "typeChange",
        `Changing the type of "${column.name}" may rewrite the table and fails if a value cannot be converted.`,
      );
    }
    // A default goes before an identity arrives; NOT NULL arrives before an
    // identity and leaves after one is gone, as PostgreSQL requires.
    if (column.notNull && !before.notNull) {
      statements.push(alter(`ALTER COLUMN ${name} SET NOT NULL`));
      warn(
        "setNotNull",
        `Making "${column.name}" NOT NULL fails if it holds NULL values.`,
      );
    }
    if (column.identity && column.identity !== before.identity) {
      if (!before.identity) {
        statements.push(
          alter(
            `ALTER COLUMN ${name} ADD ${identityClause(column)} (START WITH ${column.identityStart.trim()})`,
          ),
        );
        warn(
          "identityStart",
          `The new identity for "${column.name}" does not inspect existing values. Start above every existing ID and coordinate concurrent writers to avoid duplicates.`,
        );
      } else
        statements.push(
          alter(
            `ALTER COLUMN ${name} SET GENERATED ${column.identity === "always" ? "ALWAYS" : "BY DEFAULT"}`,
          ),
        );
    }
    if (defaultAfter && (defaultAfter !== defaultBefore || defaultDropped))
      statements.push(
        alter(`ALTER COLUMN ${name} SET DEFAULT ${defaultAfter}`),
      );
    if (!column.notNull && before.notNull)
      statements.push(alter(`ALTER COLUMN ${name} DROP NOT NULL`));
  }

  // 4. What is new or replaced.
  const added = <
    T extends { dropped: boolean; editable: boolean; original: string | null },
  >(
    item: T,
    changed: (item: T & { original: string }) => boolean,
  ) =>
    !item.dropped &&
    (item.original === null ||
      (item.editable && changed(item as T & { original: string })));
  for (const key of draft.keys)
    if (added(key, keyChanged))
      statements.push(alter(`ADD ${keyClause(draft, key)}`));
  for (const check of draft.checks)
    if (added(check, checkChanged))
      statements.push(alter(`ADD ${checkClause(check)}`));
  for (const fk of draft.foreignKeys)
    if (added(fk, fkChanged))
      statements.push(alter(`ADD ${foreignKeyClause(draft, fk)}`));
  for (const index of draft.indexes)
    if (added(index, indexChanged)) {
      statements.push(createIndex(draft, table, index));
      warn(
        "indexBuild",
        index.concurrently
          ? `Index "${index.name}" is built concurrently without blocking writes. Run outside a transaction; failure can leave an invalid index requiring cleanup.`
          : `Building index "${index.name}" blocks writes until it finishes. Choose Concurrently for a busy table.`,
      );
    }

  // 5. Comments, then the table's own name.
  if (draft.comment !== (original.comment ?? ""))
    statements.push(
      `COMMENT ON TABLE ${table} IS ${commentLiteral(draft.comment)};`,
    );
  for (const column of draft.columns) {
    if (column.dropped) continue;
    const before = original.columns.find(
      (item) => item.name === column.original,
    );
    if (column.comment !== (before?.comment ?? ""))
      statements.push(
        `COMMENT ON COLUMN ${table}.${q(column.name)} IS ${commentLiteral(column.comment)};`,
      );
  }
  if (draft.name !== original.name)
    statements.push(alter(`RENAME TO ${q(draft.name)}`));
  if (!original.owned && statements.length)
    warn(
      "notOwner",
      "This role does not own the table, so PostgreSQL will refuse these changes.",
    );
  return script(statements, warnings, dropsColumnOrConstraint);
}
