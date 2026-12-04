import type { ConnectionProfile } from "./types";

/**
 * The sidebar's top level: folders and unfiled connections in separate alphabetical groups,
 * the way DataGrip's Database Explorer groups data sources.
 *
 * A folder is still only a field on a profile as far as the store is
 * concerned — nothing in Rust keeps one. A folder made by hand from the New
 * menu, before there is any connection to file into it, is the exception, and
 * it is exactly as much as that costs: a list of names in this window's own
 * storage, held beside the profiles and merged with them here. That is why an
 * empty folder can be deleted and a folder holding connections cannot — the
 * second is its connections, and emptying it is what takes it away.
 */

/** The folder a profile is filed under, or `""` for the top level. */
export function folderOf(profile: ConnectionProfile): string {
  return (profile.folder ?? "").trim();
}

export type SidebarEntry =
  | { kind: "folder"; name: string; profiles: ConnectionProfile[] }
  | { kind: "connection"; profile: ConnectionProfile };

const byName = (a: string, b: string) => a.localeCompare(b, undefined, {});

/**
 * Group profiles into the rows the sidebar draws. Folders and unfiled
 * connections are sorted in separate groups at the top level, and a folder holds
 * its own connections in name order.
 *
 * `made` are the folders created from the New menu. One that no connection
 * names is drawn empty rather than not at all, which is the whole point of
 * making it: a folder has to exist before a data source can be filed into it.
 */
export function groupProfiles(
  profiles: ConnectionProfile[],
  made: readonly string[] = [],
): SidebarEntry[] {
  const folders = new Map<string, ConnectionProfile[]>();
  const loose: ConnectionProfile[] = [];
  for (const profile of profiles) {
    const folder = folderOf(profile);
    if (!folder) {
      loose.push(profile);
      continue;
    }
    const held = folders.get(folder);
    if (held) held.push(profile);
    else folders.set(folder, [profile]);
  }
  // A made folder that a connection already names is that folder, not a
  // second one beside it.
  for (const name of folderList(made))
    if (!folders.has(name)) folders.set(name, []);
  const entries: SidebarEntry[] = [
    ...[...folders].map(([name, held]): SidebarEntry => {
      held.sort((a, b) => byName(a.name, b.name));
      return { kind: "folder", name, profiles: held };
    }),
    ...loose.map((profile): SidebarEntry => ({ kind: "connection", profile })),
  ];
  return entries.sort(
    (a, b) =>
      Number(a.kind === "connection") - Number(b.kind === "connection") ||
      byName(
        a.kind === "folder" ? a.name : a.profile.name,
        b.kind === "folder" ? b.name : b.profile.name,
      ),
  );
}

/**
 * The profiles in the order the sidebar draws them, skipping the ones a
 * collapsed folder hides. The tree builds its object rows against this, so a
 * connection's objects always follow the connection they belong to.
 */
export function visibleProfiles(
  entries: SidebarEntry[],
  collapsed: ReadonlySet<string>,
): ConnectionProfile[] {
  const out: ConnectionProfile[] = [];
  for (const entry of entries) {
    if (entry.kind === "connection") out.push(entry.profile);
    else if (!collapsed.has(entry.name)) out.push(...entry.profiles);
  }
  return out;
}

/** The folders that exist, for the form to offer beside the one being typed. */
export function folderNames(
  profiles: ConnectionProfile[],
  made: readonly string[] = [],
): string[] {
  return folderList([...profiles.map(folderOf), ...made]);
}

/** Trimmed, deduplicated and in the sidebar's own order. */
function folderList(names: readonly string[]): string[] {
  return [...new Set(names.map((name) => name.trim()).filter(Boolean))].sort(
    byName,
  );
}

/**
 * Where the folders made by hand are kept. They are the sidebar's own state,
 * like which nodes are open, rather than anything the store knows about, so
 * they live where this app already keeps that kind of thing.
 */
export const MADE_FOLDERS_KEY = "sidebar-folders";

type Store = Pick<Storage, "getItem" | "setItem">;

/** Anything but a list of names reads as no folders rather than throwing. */
export function readMadeFolders(store: Store): string[] {
  let stored: unknown;
  try {
    stored = JSON.parse(store.getItem(MADE_FOLDERS_KEY) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(stored)) return [];
  return folderList(stored.filter((name) => typeof name === "string"));
}

export function writeMadeFolders(store: Store, names: readonly string[]): void {
  store.setItem(MADE_FOLDERS_KEY, JSON.stringify(folderList(names)));
}

/** The list with one more folder in it, or unchanged when it is already there. */
export function withFolder(names: readonly string[], name: string): string[] {
  return folderList([...names, name]);
}

export function withoutFolder(
  names: readonly string[],
  name: string,
): string[] {
  return folderList(names).filter((held) => held !== name.trim());
}
