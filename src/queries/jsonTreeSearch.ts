import { parseJsonDocument, type JsonDocumentNode } from "./jsonDocument";

export interface JsonTreeNode {
  id: number;
  parent: number | null;
  depth: number;
  key: string | null;
  keyText: string;
  searchKey: string;
  path: string;
  kind: JsonDocumentNode["kind"];
  literal: string;
  searchLiteral: string;
  last: boolean;
  children: number[];
}

/** One immutable index per document; never cache results for past queries. */
export function buildJsonTree(document: JsonDocumentNode): JsonTreeNode[] {
  const nodes: JsonTreeNode[] = [];
  function add(item: JsonDocumentNode, parent: number | null, last: boolean) {
    const id = nodes.length;
    const parentNode = parent === null ? null : nodes[parent]!;
    const keyText =
      item.key === null
        ? ""
        : parentNode?.kind === "array"
          ? `[${item.key}]`
          : (item.keyToken ?? JSON.stringify(item.key));
    nodes.push({
      id,
      parent,
      depth: parentNode ? parentNode.depth + 1 : 0,
      key: item.key,
      keyText,
      searchKey: keyText.toLocaleLowerCase(),
      path: item.key ?? "root",
      kind: item.kind,
      literal: item.literal,
      searchLiteral: item.literal.toLocaleLowerCase(),
      last,
      children: [],
    });
    if (parentNode) parentNode.children.push(id);
    return id;
  }
  const root = add(document, null, true);
  const pending = [{ id: root, value: document }];
  while (pending.length) {
    const current = pending.pop()!;
    const entries = current.value.children;
    const children = entries.map((item, index) => ({
      id: add(item, current.id, index === entries.length - 1),
      value: item,
    }));
    for (let index = children.length - 1; index >= 0; index--)
      pending.push(children[index]!);
  }
  return nodes;
}

/** Return only the flat index; the nested lexical document stays in the worker. */
export function prepareJsonTree(text: string): {
  nodes: JsonTreeNode[] | null;
} {
  const document = parseJsonDocument(text);
  return { nodes: document ? buildJsonTree(document) : null };
}

export function expandJsonAncestors(
  nodes: readonly JsonTreeNode[],
  id: number,
  expanded: ReadonlySet<number>,
): ReadonlySet<number> {
  let next: Set<number> | undefined;
  let parent = nodes[id]!.parent;
  while (parent !== null) {
    if (!expanded.has(parent)) {
      next ??= new Set(expanded);
      next.add(parent);
    }
    parent = nodes[parent]!.parent;
  }
  return next ?? expanded;
}

function yieldSearch(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const resume = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", resume);
      resolve();
    };
    const timer = setTimeout(resume, 0);
    signal.addEventListener("abort", resume, { once: true });
  });
}

/** Bound each turn by both node count and elapsed time, including on fast hosts. */
export async function findJsonMatches(
  nodes: readonly JsonTreeNode[],
  query: string,
  signal: AbortSignal,
): Promise<number[] | null> {
  if (signal.aborted) return null;
  const term = query.trim().toLocaleLowerCase();
  const matches: number[] = [];
  if (!term) return matches;
  let index = 0;
  while (index < nodes.length) {
    const stop = Math.min(index + 32_768, nodes.length);
    const deadline = performance.now() + 6;
    while (index < stop) {
      const node = nodes[index++]!;
      if (node.searchKey.includes(term) || node.searchLiteral.includes(term))
        matches.push(node.id);
      if (index % 256 === 0 && performance.now() >= deadline) break;
    }
    if (index < nodes.length) {
      await yieldSearch(signal);
      if (signal.aborted) return null;
    }
  }
  return matches;
}
