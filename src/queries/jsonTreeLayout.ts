import type { JsonTreeNode } from "./jsonTreeSearch";
export interface JsonVisibleRow {
  kind: "node" | "close";
  node: JsonTreeNode;
  positionInSet: number;
  setSize: number;
}

/** Sparse counts visit expanded containers only; wide collapsed siblings cost no work. */
export function createJsonTreeLayout(
  nodes: readonly JsonTreeNode[],
  expanded: ReadonlySet<number>,
) {
  const sizes = new Map<number, number>();
  const extras = new Map<number, { id: number; extra: number }[]>();
  const open = [...expanded]
    .filter((id) => nodes[id]?.children.length)
    .sort((a, b) => nodes[b]!.depth - nodes[a]!.depth);
  for (const id of open) sizes.set(id, nodes[id]!.children.length + 2);
  for (const id of open) {
    const parent = nodes[id]!.parent;
    if (parent === null || !sizes.has(parent)) continue;
    const extra = sizes.get(id)! - 1;
    sizes.set(parent, sizes.get(parent)! + extra);
    const siblings = extras.get(parent) ?? [];
    siblings.push({ id, extra });
    extras.set(parent, siblings);
  }
  for (const siblings of extras.values()) siblings.sort((a, b) => a.id - b.id);
  const total = nodes.length ? (sizes.get(0) ?? 1) : 0;
  function before(parent: JsonTreeNode, ordinal: number): number {
    const childId = parent.children[ordinal]!;
    let count = ordinal;
    for (const sibling of extras.get(parent.id) ?? []) {
      if (sibling.id >= childId) break;
      count += sibling.extra;
    }
    return count;
  }
  function childOrdinal(parent: JsonTreeNode, id: number): number {
    // Sibling ids retain source order even though descendants are indexed later.
    let low = 0,
      high = parent.children.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (parent.children[mid]! < id) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  function position(id: number): number {
    let offset = 0;
    let node = nodes[id];
    if (!node) return -1;
    while (node.parent !== null) {
      const parent = nodes[node.parent]!;
      if (!sizes.has(parent.id)) return -1;
      offset += 1 + before(parent, childOrdinal(parent, node.id));
      node = parent;
    }
    return offset;
  }
  function rows(start: number, limit: number): JsonVisibleRow[] {
    const first = Math.max(0, start);
    const end = Math.min(total, start + limit);
    const rows: JsonVisibleRow[] = [];
    if (first >= end) return rows;
    const ancestors: { node: JsonTreeNode; childIndex: number }[] = [];
    let node = nodes[0]!;
    let offset = first;
    let kind: JsonVisibleRow["kind"] = "node";
    // Locate the first row once, retaining its path for the page's successors.
    while (offset > 0) {
      if (offset === sizes.get(node.id)! - 1) {
        kind = "close";
        break;
      }
      offset--;
      let low = 0,
        high = node.children.length;
      while (low + 1 < high) {
        const mid = Math.floor((low + high) / 2);
        if (before(node, mid) <= offset) low = mid;
        else high = mid;
      }
      offset -= before(node, low);
      ancestors.push({ node, childIndex: low });
      node = nodes[node.children[low]!]!;
    }
    for (let index = first; index < end; index++) {
      const parent = ancestors[ancestors.length - 1];
      rows.push({
        kind,
        node,
        positionInSet: (parent?.childIndex ?? 0) + 1,
        setSize: parent?.node.children.length ?? 1,
      });
      if (index + 1 >= end) break;
      if (kind === "node" && sizes.has(node.id)) {
        ancestors.push({ node, childIndex: 0 });
        node = nodes[node.children[0]!]!;
        continue;
      }
      if (!parent) break;
      parent.childIndex++;
      if (parent.childIndex < parent.node.children.length) {
        kind = "node";
        node = nodes[parent.node.children[parent.childIndex]!]!;
      } else {
        ancestors.pop();
        kind = "close";
        node = parent.node;
      }
    }
    return rows;
  }
  function nodeNearLine(line: number, direction: -1 | 1): number | undefined {
    if (line < 0 || line >= total) return;
    const row = rows(line, 1)[0]!;
    let node = row.node;
    if (row.kind === "node") return node.id;
    // Use the closing line's container to skip even a full page of brackets.
    if (direction < 0) {
      while (sizes.has(node.id)) {
        node = nodes[node.children[node.children.length - 1]!]!;
      }
      return node.id;
    }
    while (node.parent !== null) {
      const parent = nodes[node.parent]!;
      const next = parent.children[childOrdinal(parent, node.id) + 1];
      if (next !== undefined) return next;
      node = parent;
    }
  }
  return { total, rows, position, nodeNearLine };
}
