import { designScript } from "./generate";
import { blockingDependencies } from "./dependencies";
import type { Engine } from "../connections/types";
import type { TableStructure } from "../ipc/generated/TableStructure";
import { isPrimaryColumn, type TableDraft } from "./model";

/** A reason the dialog shows no SQL, tied to the field that holds it. */
export interface DesignProblem {
  field: string;
  message: string;
}

const PG_NAME_BYTES = 63;
const INTEGER = /^(smallint|integer|bigint|int|int2|int4|int8)$/i;
const METHOD = /^[a-z_][a-z0-9_]*$/i;

/** Where a quote that opens at `start` closes, or -1. */
function closing(text: string, start: number, engine: Engine): number {
  const quote = text[start]!;
  const escapes =
    engine === "clickhouse" ||
    (quote === "'" && /(?:^|[^A-Za-z0-9_$])[eE]$/.test(text.slice(0, start)));
  for (let i = start + 1; i < text.length; i++) {
    if (escapes && text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] !== quote) continue;
    if (text[i + 1] === quote) {
      i++;
      continue;
    }
    return i;
  }
  return -1;
}

/**
 * Why a fragment cannot be inserted as one SQL expression, or null. It must
 * not end the statement, start a comment, or leave a quote or bracket open:
 * any of those would make the statement mean something other than the form.
 */
export function expressionProblem(text: string, engine: Engine): string | null {
  const open: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === "'" || c === '"' || (engine === "clickhouse" && c === "`")) {
      const end = closing(text, i, engine);
      if (end < 0) return "A quote is not closed.";
      i = end;
      continue;
    }
    if (engine === "postgresql" && c === "$") {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i))?.[0];
      if (tag) {
        const end = text.indexOf(tag, i + tag.length);
        if (end < 0) return "A dollar-quoted string is not closed.";
        i = end + tag.length - 1;
        continue;
      }
    }
    if (
      (c === "-" && next === "-") ||
      (c === "/" && next === "*") ||
      (engine === "clickhouse" && (c === "#" || (c === "/" && next === "/")))
    )
      return "Comments are not allowed here.";
    if (c === ";") return "A semicolon would end the statement here.";
    if (c === "(") open.push(")");
    else if (c === "[") open.push("]");
    else if ((c === ")" || c === "]") && open.pop() !== c)
      return "Brackets are not balanced.";
  }
  return open.length ? "Brackets are not balanced." : null;
}

export function validateDraft(
  draft: TableDraft,
  original: TableStructure | null,
): DesignProblem[] {
  const problems: DesignProblem[] = [];
  const add = (field: string, message: string) =>
    problems.push({ field, message });
  const pg = draft.engine === "postgresql";
  const named = (field: string, name: string, what: string) => {
    if (!name.trim()) return add(field, `Name the ${what}.`);
    if (name !== name.trim())
      return add(field, "Remove the spaces around the name.");
    const bytes = new TextEncoder().encode(name).length;
    if (pg && bytes > PG_NAME_BYTES)
      add(
        field,
        `PostgreSQL limits names to ${PG_NAME_BYTES} bytes; this one is ${bytes} and would be cut short.`,
      );
  };
  const expression = (field: string, text: string, required = false) => {
    if (!text.trim()) {
      if (required) add(field, "This cannot be empty.");
      return;
    }
    const problem = expressionProblem(text, draft.engine);
    if (problem) add(field, problem);
  };

  named("name", draft.name, "table");
  const columns = draft.columns.filter((item) => !item.dropped);
  if (!columns.length) add("columns", "A table needs at least one column.");
  const seen = new Set<string>();
  for (const column of draft.columns) {
    const field = `columns.${column.uid}`;
    const before = original?.columns.find(
      (item) => item.name === column.original,
    );
    if (
      column.locked &&
      before &&
      (column.dropped ||
        column.name !== before.name ||
        column.dataType.trim() !== before.dataType ||
        column.collation.trim() !== (before.collation ?? ""))
    )
      add(field, column.locked);
    if (column.dropped) {
      for (const dep of blockingDependencies(draft, column))
        add(
          field,
          `Cannot drop "${column.original}": ${dep.description} depends on it.`,
        );
      continue;
    }
    named(`${field}.name`, column.name, "column");
    if (seen.has(column.name))
      add(`${field}.name`, `Another column is named "${column.name}".`);
    seen.add(column.name);
    expression(`${field}.dataType`, column.dataType, true);
    expression(`${field}.defaultExpression`, column.defaultExpression);
    if (
      !pg &&
      (column.defaultKind === "MATERIALIZED" ||
        column.defaultKind === "ALIAS") &&
      !column.defaultExpression.trim()
    )
      add(
        `${field}.defaultExpression`,
        `${column.defaultKind} needs an expression.`,
      );
    expression(`${field}.generated`, column.generated);
    expression(`${field}.collation`, column.collation);
    expression(`${field}.using`, column.using);
    expression(`${field}.codec`, column.codec);
    if (
      pg &&
      !column.notNull &&
      (column.identity || (before?.notNull && isPrimaryColumn(draft, column)))
    )
      add(
        `${field}.notNull`,
        `Column "${column.name}" must stay NOT NULL while it is an identity or part of a primary key.`,
      );
    if (pg && before && column.identity && !before.identity) {
      const start = column.identityStart.trim();
      const max = /^(smallint|int2)$/i.test(column.dataType.trim())
        ? 32767n
        : /^(integer|int|int4)$/i.test(column.dataType.trim())
          ? 2147483647n
          : 9223372036854775807n;
      if (
        !/^[1-9][0-9]*$/.test(start) ||
        start.length > 19 ||
        BigInt(start) > max
      )
        add(
          `${field}.identityStart`,
          `Choose a positive identity start within the column's range, above all existing values.`,
        );
    }
    if (
      column.materialize &&
      (pg ||
        !before ||
        column.locked ||
        !["DEFAULT", "MATERIALIZED"].includes(column.defaultKind) ||
        !column.defaultExpression.trim())
    )
      add(
        `${field}.materialize`,
        "Materialization requires an existing non-key column with a DEFAULT or MATERIALIZED expression.",
      );
    if (column.identity && !INTEGER.test(column.dataType.trim()))
      add(
        `${field}.identity`,
        "An identity column needs smallint, integer or bigint.",
      );
    if (
      column.identity &&
      (column.defaultExpression.trim() || column.generated.trim())
    )
      add(
        `${field}.identity`,
        "An identity column cannot also have a default or a generated expression.",
      );
    if (column.generated.trim() && column.defaultExpression.trim())
      add(
        `${field}.generated`,
        "A generated column cannot also have a default.",
      );
    if (pg && before && column.generated.trim() !== (before.generated ?? ""))
      add(
        `${field}.generated`,
        "PostgreSQL cannot change a generated column's expression here. Drop the column and add it again.",
      );
  }

  const live = (uid: number) =>
    draft.columns.some((item) => item.uid === uid && !item.dropped);
  const names = new Set<string>();
  const indexNames = new Set<string>();
  const constraintName = (field: string, name: string, required = false) => {
    if (!name && !required) return;
    named(field, name, "constraint");
    if (names.has(name)) add(field, `Another constraint is named "${name}".`);
    names.add(name);
  };
  // CHECK and FOREIGN KEY names live only in the constraint namespace.
  // PRIMARY KEY, UNIQUE and EXCLUDE also own an index in the relation namespace.
  const indexName = (field: string, name: string) => {
    if (!name) return;
    if (indexNames.has(name))
      add(field, `Another key or index is named "${name}".`);
    indexNames.add(name);
  };
  const keys = draft.keys.filter((item) => !item.dropped);
  if (keys.filter((item) => item.primary).length > 1)
    add("keys", "A table can have only one primary key.");
  for (const key of keys) {
    constraintName(`keys.${key.uid}.name`, key.name, key.original !== null);
    indexName(`keys.${key.uid}.name`, key.name);
    if (!key.editable) continue;
    if (!key.columns.length)
      add(`keys.${key.uid}.columns`, "Choose at least one column.");
    if (key.columns.some((uid) => !live(uid)))
      add(
        `keys.${key.uid}.columns`,
        "The key uses a column that is being dropped.",
      );
  }
  for (const fk of draft.foreignKeys.filter((item) => !item.dropped)) {
    const field = `foreignKeys.${fk.uid}`;
    constraintName(`${field}.name`, fk.name, fk.original !== null);
    if (!fk.editable) continue;
    if (!fk.columns.length)
      add(`${field}.columns`, "Choose at least one column.");
    if (fk.columns.some((uid) => !live(uid)))
      add(
        `${field}.columns`,
        "The foreign key uses a column that is being dropped.",
      );
    named(`${field}.targetNamespace`, fk.targetNamespace, "referenced schema");
    named(`${field}.targetTable`, fk.targetTable, "referenced table");
    fk.targetColumns.forEach((name, index) =>
      named(`${field}.targetColumns.${index}`, name, "referenced column"),
    );
    if (fk.columns.length !== fk.targetColumns.length)
      add(
        `${field}.targetColumns`,
        `The foreign key has ${fk.columns.length} column${fk.columns.length === 1 ? "" : "s"} but references ${fk.targetColumns.length}.`,
      );
  }
  for (const check of draft.checks.filter((item) => !item.dropped)) {
    constraintName(
      `checks.${check.uid}.name`,
      check.name,
      check.original !== null,
    );
    if (check.editable)
      expression(`checks.${check.uid}.expression`, check.expression, true);
  }
  for (const constraint of draft.constraints.filter((item) => !item.dropped)) {
    constraintName(`constraints.${constraint.uid}.name`, constraint.name, true);
    if (/^EXCLUDE\b/i.test(constraint.definition))
      indexName(`constraints.${constraint.uid}.name`, constraint.name);
  }
  for (const index of draft.indexes.filter((item) => !item.dropped)) {
    const field = `indexes.${index.uid}`;
    if (index.name || index.original !== null || !pg)
      named(`${field}.name`, index.name, "index");
    indexName(`${field}.name`, index.name);
    if (!pg && index.original !== null && index.name !== index.original)
      add(
        `${field}.name`,
        "ClickHouse cannot rename an existing skipping index. Drop it and add a new index explicitly.",
      );
    if (!pg && !index.name) add(`${field}.name`, "Name the index.");
    if (
      pg &&
      index.name !== index.original &&
      [draft.name, ...(original?.relationNames ?? [])].includes(index.name) &&
      ![...draft.indexes, ...draft.keys].some(
        (i) =>
          i.original === index.name && (i.dropped || i.name !== i.original),
      )
    )
      add(
        `${field}.name`,
        `Relation "${index.name}" already exists in this schema. Choose another index name.`,
      );
    if (!index.editable) continue;
    if (pg) {
      const method = index.method.toLowerCase();
      if (index.unique && method !== "btree")
        add(`${field}.method`, "Unique indexes require the btree method.");
      if (["hash", "spgist"].includes(method) && index.parts.length > 1)
        add(
          `${field}.method`,
          `${method} supports only one key column or expression.`,
        );
      if (index.concurrently && (!original || original.partitionKey))
        add(
          `${field}.concurrently`,
          "Concurrent builds require an existing non-partitioned table; partitioned parents are not supported.",
        );
      if (index.concurrently && index.original !== null)
        add(
          `${field}.concurrently`,
          "Concurrent builds are supported for new indexes only; rebuild an existing index explicitly in Console.",
        );
      // A failed concurrent build leaves an invalid index behind. Only its
      // name lets recovery find it instead of building a second one.
      if (index.concurrently && !index.name)
        add(
          `${field}.name`,
          "Name a concurrent index so an interrupted build can be found and cleaned up.",
        );
      if (index.include.length && !["btree", "gist", "spgist"].includes(method))
        add(`${field}.method`, `${method} does not support INCLUDE columns.`);
      const included = new Set<number>();
      for (const [position, id] of index.include.entries()) {
        if (
          !live(id) ||
          included.has(id) ||
          index.parts.some((p) => "column" in p && p.column === id)
        )
          add(
            `${field}.include.${position}`,
            "INCLUDE must contain distinct live columns that are not index keys.",
          );
        included.add(id);
      }
      for (const [pos, part] of index.parts.entries()) {
        if ((part.order || part.nulls) && method !== "btree")
          add(
            `${field}.method`,
            "Ordering and NULLS options require the btree method.",
          );
        if (part.order && !["ASC", "DESC"].includes(part.order))
          add(`${field}.parts.${pos}.order`, "Choose ASC or DESC.");
        if (part.nulls && !["FIRST", "LAST"].includes(part.nulls))
          add(`${field}.parts.${pos}.nulls`, "Choose FIRST or LAST for NULLS.");
        if (
          part.operatorClass &&
          !/^(?:[a-zA-Z_][a-zA-Z_0-9$]*|"(?:[^"\0]|"")+")(?:\.(?:[a-zA-Z_][a-zA-Z_0-9$]*|"(?:[^"\0]|"")+"))?$/.test(
            part.operatorClass.trim(),
          )
        )
          add(
            `${field}.parts.${pos}.operatorClass`,
            "Use an operator class name, optionally schema-qualified.",
          );
      }
    }
    if (!index.parts.length)
      add(`${field}.parts`, "Choose at least one column or expression.");
    for (const [pos, part] of index.parts.entries())
      if ("column" in part) {
        if (!live(part.column))
          add(
            `${field}.parts.${pos}.column`,
            "The index uses a column that is being dropped.",
          );
      } else
        expression(`${field}.parts.${pos}.expression`, part.expression, true);
    expression(`${field}.predicate`, index.predicate);
    if (pg ? !METHOD.test(index.method) : !index.method.trim())
      add(`${field}.method`, "Choose the index method.");
    if (!pg) expression(`${field}.method`, index.method);
    if (!pg && (!Number.isInteger(index.granularity) || index.granularity < 1))
      add(`${field}.granularity`, "Granularity is a whole number from 1.");
  }

  if (!pg && original === null) {
    const options = draft.clickhouse;
    expression("clickhouse.engine", options.engine, true);
    if (/MergeTree/.test(options.engine) && !options.orderBy.trim())
      add(
        "clickhouse.orderBy",
        "A MergeTree table needs ORDER BY; use tuple() for no order.",
      );
    for (const key of [
      "orderBy",
      "partitionBy",
      "primaryKey",
      "sampleBy",
      "ttl",
      "settings",
    ] as const)
      expression(`clickhouse.${key}`, options[key]);
  }
  if (
    !problems.length &&
    draft.engine === "postgresql" &&
    draft.indexes.some((i) => !i.dropped && i.concurrently) &&
    designScript(original, draft).statements.length > 1
  )
    add(
      "indexes",
      "A concurrent index build must be the only change in this script. Apply other changes separately.",
    );
  return problems;
}
