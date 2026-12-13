import type {
  Binding,
  CompletionRequestContext,
  Token,
} from "./completionContext";

export type ProductivitySite =
  | { kind: "alias"; used: string[] }
  | {
      kind: "star";
      binding: Binding;
      from: number;
      to: number;
      qualified: boolean;
    }
  | { kind: "join"; left: Binding[]; right: Binding }
  | { kind: "value"; binding: Binding; column: string };

const identifier = (token?: Token) =>
  token?.kind === "word" || token?.kind === "quoted";
const unsafeJoin = new Set([
  "natural",
  "using",
  "array",
  "asof",
  "semi",
  "anti",
  "paste",
]);
const nextClause = new Set([
  "where",
  "join",
  "left",
  "right",
  "full",
  "inner",
  "cross",
  "on",
  "group",
  "order",
  "limit",
  "having",
  "offset",
  "fetch",
]);

/** Only the current segment contributes sources. Parent and sibling blocks cannot supply a missing binding. */
export function productivitySite(
  doc: string,
  pos: number,
  context: CompletionRequestContext,
  items: Token[],
  bindings: Binding[],
  ends: number[],
  ctes: string[],
  unsafe: boolean,
): ProductivitySite | undefined {
  if (context.partial || context.quote || items.some((t) => !t.closed)) return;
  const index = items.findIndex((t) => t.from >= context.replaceFrom);
  const end = index < 0 ? items.length : index;
  const before = items[end - 1];
  const after = items[end + (context.prefix ? 1 : 0)];
  if (context.mode === "relation") {
    const introducer = items[end - 1 - context.qualifier.length * 2];
    if (
      !["from", "join"].includes(introducer?.keyword) ||
      context.qualifier.length > 1 ||
      (after && !nextClause.has(after.keyword) && after.text !== ",")
    )
      return;
    if (!context.qualifier.length && ctes.includes(items[end]?.value)) return;
    return { kind: "alias", used: [...ctes, ...bindings.map((b) => b.name)] };
  }
  if (
    unsafe ||
    !bindings.length ||
    items.some((t) => unsafeJoin.has(t.keyword)) ||
    bindings.some(
      (b) => b.kind !== "relation" || b.columnList || b.parts.length > 2,
    ) ||
    new Set(bindings.map((b) => b.name)).size !== bindings.length
  )
    return;
  const resolve = (name?: string) =>
    name === undefined
      ? bindings.length === 1
        ? bindings[0]
        : undefined
      : bindings.find((b) => b.name === name);
  const star = items.findIndex(
    (t) => t.text === "*" && t.from <= pos && pos <= t.to,
  );
  if (star >= 0) {
    const from = items.findIndex((t) => t.keyword === "from");
    if (
      items[0]?.keyword !== "select" ||
      from <= star ||
      !(star + 1 === from || items[star + 1]?.text === ",")
    )
      return;
    // Each additional source must be a simple, complete JOIN.
    if (
      ends.some((end, i) => {
        if (items[end]?.text === ",") return true;
        if (i === 0) return false;
        const next = items[end + 1];
        return (
          items[end]?.keyword !== "on" || !next || nextClause.has(next.keyword)
        );
      })
    )
      return;
    const qualified = items[star - 1]?.text === ".";
    const start = qualified ? star - 2 : star;
    const first = items[start];
    if (
      qualified &&
      (!identifier(first) ||
        !/^\s*\.\s*$/.test(doc.slice(first.to, items[star].from)))
    )
      return;
    if (!(
      start === 1 ||
      items[start - 1]?.text === "," ||
      (start === 2 && ["all", "distinct"].includes(items[1].keyword))
    ))
      return;
    const binding = resolve(qualified ? first.value : undefined);
    if (binding)
      return {
        kind: "star",
        binding,
        from: first.from,
        to: items[star].to,
        qualified,
      };
    return;
  }
  if (
    context.mode !== "expression" ||
    context.qualifier.length ||
    !before ||
    doc.slice(before.to, context.replaceFrom).trim() ||
    (after && !nextClause.has(after.keyword))
  )
    return;
  if (before.keyword === "on") {
    const right = ends.indexOf(end - 1);
    if (
      right > 0 &&
      !ends.some((end) => items[end]?.text === ",") &&
      items.slice(0, end).some((t) => t.keyword === "join") &&
      !items.some((t) => t.keyword === "cross")
    )
      return {
        kind: "join",
        right: bindings[right],
        left: bindings.slice(0, right),
      };
    return;
  }
  let op = end - 1;
  if (
    (before.text === ">" && items[op - 1]?.text === "<") ||
    (before.text === "=" && items[op - 1]?.text === "!")
  )
    op--;
  else if (before.text !== "=") return;
  const column = items[op - 1];
  if (!identifier(column)) return;
  const qualified = items[op - 2]?.text === ".";
  const start = op - (qualified ? 3 : 1);
  if (
    !["where", "and", "or", "on", "having", "prewhere"].includes(
      items[start - 1]?.keyword,
    )
  )
    return;
  const binding = resolve(qualified ? items[start].value : undefined);
  if (binding) return { kind: "value", binding, column: column.value };
}
