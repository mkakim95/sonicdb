import type { ColumnDraft, TableDraft } from "./model";

/** A catalog dependency or a conservative expression reference. */
export interface ColumnDependency {
  column: string;
  kind: string;
  name: string;
  automatic: boolean;
  description: string;
}

/** Read identifiers, excluding literals, comments and function names. */
export function referencesColumn(expression: string, name: string): boolean {
  const tokens =
    expression.match(
      /'(?:''|\\.|[^'\\])*'|\$([A-Za-z_][A-Za-z_0-9]*)?\$[\s\S]*?\$\1\$|--[^\n]*|\/\*[\s\S]*?\*\/|"(?:""|\\.|[^"\\])*"|`(?:``|\\.|[^`])*`|[\p{L}_][\p{L}\p{N}_$]*|\S/gu,
    ) ?? [];
  return tokens.some((token, i) => {
    if (
      token.startsWith("'") ||
      token.startsWith("$") ||
      token.startsWith("--") ||
      token.startsWith("/*")
    )
      return false;
    if (tokens[i + 1] === "(" || tokens[i - 1] === ".") return false;
    if (name.includes(".")) {
      let path = token.replace(/^["`]|["`]$/g, "");
      let at = i;
      while (tokens[at + 1] === "." && tokens[at + 2]) {
        path += "." + tokens[at + 2]!.replace(/^["`]|["`]$/g, "");
        if (path === name) return true;
        at += 2;
      }
    }
    const quoted = token[0] === '"' || token[0] === "`";
    const value = quoted
      ? token
          .slice(1, -1)
          .replace(/""/g, '"')
          .replace(/``/g, "`")
          .replace(/\\([`"\\])/g, "$1")
      : token;
    return value === name;
  });
}

export function columnDependencies(
  draft: TableDraft,
  column: ColumnDraft,
): ColumnDependency[] {
  const name = column.original ?? column.name;
  const result = [...draft.columnDependencies.filter((d) => d.column === name)];
  const ambiguous = (text: string) =>
    /->/.test(text) ||
    (/\.\s*(?:[\p{L}_]|["`])/u.test(text) && !referencesColumn(text, name));
  const mention = (text: string) =>
    referencesColumn(text, name) ||
    (ambiguous(text) && referencesColumn(text.replace(/\./g, " "), name));
  const add = (
    kind: string,
    item: { name: string; original: string | null },
    automatic: boolean,
  ) => {
    const itemName = item.original ?? item.name;
    if (!result.some((d) => d.kind === kind && d.name === itemName))
      result.push({
        column: name,
        kind,
        name: itemName,
        automatic,
        description: `${({ keys: "key", foreignKeys: "foreign key", indexes: "index", checks: "check", constraints: "constraint", columns: "column" } as Record<string, string>)[kind] ?? kind} "${itemName}"`,
      });
  };
  for (const key of draft.keys)
    if (key.columns.includes(column.uid)) add("keys", key, true);
  for (const fk of draft.foreignKeys)
    if (fk.columns.includes(column.uid)) add("foreignKeys", fk, true);
  for (const index of draft.indexes)
    if (
      index.parts.some((p) =>
        "column" in p ? p.column === column.uid : mention(p.expression),
      ) ||
      mention(index.predicate) ||
      index.include.includes(column.uid)
    )
      add(
        "indexes",
        index,
        !index.parts.some(
          (p) => "expression" in p && ambiguous(p.expression),
        ) && !ambiguous(index.predicate),
      );
  for (const check of draft.checks)
    if (referencesColumn(check.expression, name)) add("checks", check, true);
  for (const other of draft.columns)
    if (
      other.uid !== column.uid &&
      referencesColumn(other.generated || other.defaultExpression, name)
    )
      add("columns", other, false);
  return result;
}

export function dependencyItem(draft: TableDraft, dep: ColumnDependency) {
  const list = dep.kind as
    "columns" | "keys" | "foreignKeys" | "indexes" | "checks" | "constraints";
  if (
    ![
      "columns",
      "keys",
      "foreignKeys",
      "indexes",
      "checks",
      "constraints",
    ].includes(list)
  )
    return undefined;
  return draft[list].find((item) => (item.original ?? item.name) === dep.name);
}

export function blockingDependencies(draft: TableDraft, column: ColumnDraft) {
  return columnDependencies(draft, column).filter(
    (dep) => !dep.automatic && !dependencyItem(draft, dep)?.dropped,
  );
}

/** Drop dependent columns first; cycles are reported by validation. */
export function orderedColumnDrops(draft: TableDraft): ColumnDraft[] {
  const result: ColumnDraft[] = [];
  const seen = new Set<number>();
  const visit = (column: ColumnDraft) => {
    if (seen.has(column.uid)) return;
    seen.add(column.uid);
    for (const dep of columnDependencies(draft, column)) {
      if (dep.kind !== "columns") continue;
      const other = draft.columns.find(
        (c) => (c.original ?? c.name) === dep.name,
      );
      if (other?.dropped) visit(other);
    }
    result.push(column);
  };
  draft.columns.filter((c) => c.dropped && c.original !== null).forEach(visit);
  return result;
}

/**
 * Every affected object once, including catalog-only implicit removals. An
 * object a dependency describes is not listed again under its bare name.
 */
export function removalObjects(draft: TableDraft): string[] {
  const dropped = draft.columns.filter((c) => c.dropped);
  const described = new Set<object>();
  const dependencies = dropped.flatMap((c) =>
    columnDependencies(draft, c).filter((d) => {
      if (!d.automatic) return false;
      const item = dependencyItem(draft, d);
      if (!item) return true;
      if (described.has(item)) return false;
      described.add(item);
      return true;
    }),
  );
  return [
    ...new Set([
      ...dropped.map((c) => `Column ${c.original}`),
      ...dependencies.map((d) => d.description),
      ...[
        ...draft.keys,
        ...draft.foreignKeys,
        ...draft.indexes,
        ...draft.checks,
        ...draft.constraints,
      ]
        .filter((i) => i.dropped && !described.has(i))
        .map((i) => i.original ?? i.name),
    ]),
  ];
}
