/** A rename and the namespaces in which its name must be unique. */
export interface Rename {
  from: string;
  to: string;
  spaces: readonly string[];
}

/**
 * Order renames so none takes a name another one still holds. `held` lists
 * names that stay put in each namespace; a destination held there is a
 * conflict. A cycle (including a swap) goes through one temporary name that
 * avoids every `reserved` name, so it cannot collide with a later ADD.
 */
export function orderRenames<T extends Rename>(
  renames: T[],
  held: Record<string, Iterable<string>>,
  reserved: Iterable<string>,
  conflict: string,
): T[] {
  const occupied = new Map<string, Set<string>>();
  const space = (name: string) => {
    let names = occupied.get(name);
    if (!names) occupied.set(name, (names = new Set(held[name] ?? [])));
    return names;
  };
  const pending = renames.map((item) => ({ ...item }));
  for (const item of pending)
    for (const name of item.spaces) space(name).add(item.from);
  const taken = new Set(reserved);
  const blocked = (item: T) =>
    item.spaces.some((name) => space(name).has(item.to));
  const blocks = (holder: T, item: T) =>
    holder !== item &&
    holder.from === item.to &&
    holder.spaces.some((name) => item.spaces.includes(name));
  const result: T[] = [];
  let serial = 0;
  const rename = (item: T, to: string) => {
    result.push({ ...item, to });
    for (const name of item.spaces) {
      space(name).delete(item.from);
      space(name).add(to);
    }
  };
  while (pending.length) {
    const ready = pending.findIndex((item) => !blocked(item));
    if (ready >= 0) {
      const [item] = pending.splice(ready, 1);
      rename(item!, item!.to);
      continue;
    }
    if (pending.some((item) => !pending.some((holder) => blocks(holder, item))))
      throw new Error(conflict);
    let temporary: string;
    do {
      temporary = `__sonicdb_rename_${++serial}`;
    } while (taken.has(temporary));
    taken.add(temporary);
    // Move a name another rename is waiting for, so the next step is real.
    const item =
      pending.find((candidate) =>
        pending.some((other) => blocks(candidate, other)),
      ) ?? pending[0]!;
    rename(item, temporary);
    item.from = temporary;
  }
  return result;
}
