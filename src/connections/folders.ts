import type { ConnectionProfile } from "./types";

/**
 * The sidebar's top level: folders and unfiled connections in one name order,
 * the way DataGrip's Database Explorer groups data sources.
 *
 * A folder is not stored anywhere of its own — it exists exactly as long as a
 * connection names it. That is why there is nothing to migrate, nothing to
 * delete and no orphan to clean up: renaming the last connection out of a
 * folder is what makes the folder go away. The one thing it costs is that an
 * empty folder cannot be made ahead of the connection that will live in it.
 */

/** The folder a profile is filed under, or `""` for the top level. */
export function folderOf(profile: ConnectionProfile): string {
  return (profile.folder ?? "").trim();
}

export type SidebarEntry =
  | { kind: "folder"; name: string; profiles: ConnectionProfile[] }
  | { kind: "connection"; profile: ConnectionProfile };

/** Folders and connections share one order, so `localhost` sorts among them. */
const byName = (a: string, b: string) => a.localeCompare(b, undefined, {});

/**
 * Group profiles into the rows the sidebar draws. Folders and unfiled
 * connections are interleaved by name at the top level, and a folder holds
 * its own connections in name order.
 */
export function groupProfiles(profiles: ConnectionProfile[]): SidebarEntry[] {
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
  const entries: SidebarEntry[] = [
    ...[...folders].map(([name, held]): SidebarEntry => {
      held.sort((a, b) => byName(a.name, b.name));
      return { kind: "folder", name, profiles: held };
    }),
    ...loose.map((profile): SidebarEntry => ({ kind: "connection", profile })),
  ];
  return entries.sort((a, b) =>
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
export function folderNames(profiles: ConnectionProfile[]): string[] {
  return [...new Set(profiles.map(folderOf).filter(Boolean))].sort(byName);
}
