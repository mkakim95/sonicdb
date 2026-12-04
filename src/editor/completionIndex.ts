interface Entry<T> {
  readonly at: number;
  readonly value: T;
}

interface Node<T> {
  readonly entry: Entry<T>;
  readonly left: Index<T>;
  readonly right: Index<T>;
  readonly height: number;
  readonly offset: number;
}

/** An immutable AVL tree. Subtrees can be shared and shifted as a unit. */
export type Index<T> = Node<T> | null;

const height = <T>(tree: Index<T>) => tree?.height ?? 0;

export function shiftIndex<T>(tree: Index<T>, offset: number): Index<T> {
  return tree && offset ? { ...tree, offset: tree.offset + offset } : tree;
}

function parts<T>({ entry, left, right, offset }: Node<T>) {
  return {
    entry: offset ? { at: entry.at + offset, value: entry.value } : entry,
    left: shiftIndex(left, offset),
    right: shiftIndex(right, offset),
  };
}

function node<T>(left: Index<T>, entry: Entry<T>, right: Index<T>): Node<T> {
  return {
    left,
    entry,
    right,
    height: Math.max(height(left), height(right)) + 1,
    offset: 0,
  };
}

function balance<T>(left: Index<T>, entry: Entry<T>, right: Index<T>): Node<T> {
  if (left && height(left) > height(right) + 1) {
    const heavy = parts(left);
    if (!heavy.right || height(heavy.left) >= height(heavy.right))
      return node(heavy.left, heavy.entry, node(heavy.right, entry, right));
    const middle = parts(heavy.right);
    return node(
      node(heavy.left, heavy.entry, middle.left),
      middle.entry,
      node(middle.right, entry, right),
    );
  }
  if (right && height(right) > height(left) + 1) {
    const heavy = parts(right);
    if (!heavy.left || height(heavy.right) >= height(heavy.left))
      return node(node(left, entry, heavy.left), heavy.entry, heavy.right);
    const middle = parts(heavy.left);
    return node(
      node(left, entry, middle.left),
      middle.entry,
      node(middle.right, heavy.entry, heavy.right),
    );
  }
  return node(left, entry, right);
}

function join<T>(left: Index<T>, entry: Entry<T>, right: Index<T>): Node<T> {
  if (left && height(left) > height(right) + 1) {
    const prefix = parts(left);
    return balance(prefix.left, prefix.entry, join(prefix.right, entry, right));
  }
  if (right && height(right) > height(left) + 1) {
    const suffix = parts(right);
    return balance(join(left, entry, suffix.left), suffix.entry, suffix.right);
  }
  return node(left, entry, right);
}

export function indexFrom<T>(entries: readonly Entry<T>[]): Index<T> {
  function build(from: number, to: number): Index<T> {
    if (from === to) return null;
    const mid = (from + to) >>> 1;
    return node(build(from, mid), entries[mid], build(mid + 1, to));
  }
  return build(0, entries.length);
}

export function indexBefore<T>(tree: Index<T>, pos: number): Index<T> {
  if (!tree) return null;
  const { entry, left, right } = parts(tree);
  return entry.at < pos
    ? join(left, entry, indexBefore(right, pos))
    : indexBefore(left, pos);
}

export function indexFromPosition<T>(tree: Index<T>, pos: number): Index<T> {
  if (!tree) return null;
  const { entry, left, right } = parts(tree);
  return entry.at >= pos
    ? join(indexFromPosition(left, pos), entry, right)
    : indexFromPosition(right, pos);
}

export function indexEntry<T>(
  tree: Index<T>,
  pos: number,
  direction: "before" | "atOrAfter" = "atOrAfter",
): Entry<T> | undefined {
  let candidate: Entry<T> | undefined;
  let offset = 0;
  while (tree) {
    offset += tree.offset;
    const at = tree.entry.at + offset;
    if (at < pos === (direction === "before"))
      candidate = { at, value: tree.entry.value };
    tree = at < pos ? tree.right : tree.left;
  }
  return candidate;
}

export function appendIndex<T>(left: Index<T>, right: Index<T>): Index<T> {
  if (!left || !right) return left ?? right;
  const first = indexEntry(right, -Infinity)!;
  return join(left, first, indexFromPosition(right, first.at + 1));
}
