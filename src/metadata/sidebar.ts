import { visibleProfiles, type SidebarEntry } from "../connections/folders";
import type { ConnectionProfile } from "../connections/types";
import { SEPARATOR, type TreeRow } from "./tree";

/** A folder row, a connection row, or one row of the tree under a connection. */
export type SidebarRow =
  | { kind: "folder"; key: string; name: string; held: number }
  | {
      kind: "connection";
      key: string;
      profileId: string;
      profile: ConnectionProfile;
      depth: number;
    }
  | { kind: "object"; key: string; profileId: string; row: TreeRow };
/** Everything under a connection. */
export type ObjectRow = Extract<SidebarRow, { kind: "object" }>;

export interface SidebarRowsInput {
  /** The sidebar's top level: folders and unfiled connections, in name order. */
  entries: SidebarEntry[];
  /** Folders the user has closed. Every other folder is drawn open. */
  closedFolders: ReadonlySet<string>;
  /** Whether a connection's objects are open. */
  opened: (profileId: string) => boolean;
  /** One connection's open rows, drawn `depth` levels in. */
  openRows: (profileId: string, depth: number) => TreeRow[];
}

/**
 * A connection filed in a folder is drawn one level in, and so are its
 * objects. A loose connection sits at the top level, with the folders.
 */
export function rowDepths(entries: SidebarEntry[]): Record<string, number> {
  const depths: Record<string, number> = {};
  for (const entry of entries) {
    if (entry.kind === "connection") depths[entry.profile.id] = 0;
    else for (const profile of entry.profiles) depths[profile.id] = 1;
  }
  return depths;
}

/**
 * Every row the sidebar draws, in order: folders, the connections inside and
 * outside them, and the open objects under each connection. Pure, so what the
 * tree shows can be read without a DOM.
 */
export function sidebarRows(input: SidebarRowsInput): SidebarRow[] {
  const { entries, closedFolders, opened, openRows } = input;
  const depths = rowDepths(entries);
  // Node ids are unique inside one server, not across two, so every key
  // carries its profile: two connections to the same database would otherwise
  // collide on every row.
  const objects: ObjectRow[] = [];
  for (const profile of visibleProfiles(entries, closedFolders))
    if (opened(profile.id))
      for (const row of openRows(profile.id, (depths[profile.id] ?? 0) + 1))
        objects.push({
          kind: "object",
          key: `${profile.id}${SEPARATOR}${row.id}`,
          profileId: profile.id,
          row,
        });
  // Every open row is listed: the explorer draws only the ones in view, so
  // this costs a walk of the open tree, never a DOM node per row. Rows stay
  // grouped by profile and in order, so each connection takes its own run.
  const out: SidebarRow[] = [];
  let index = 0;
  const pushConnection = (profile: ConnectionProfile) => {
    out.push({
      kind: "connection",
      key: profile.id,
      profileId: profile.id,
      profile,
      depth: depths[profile.id] ?? 0,
    });
    while (index < objects.length && objects[index]!.profileId === profile.id)
      out.push(objects[index++]!);
  };
  for (const entry of entries) {
    if (entry.kind === "connection") {
      pushConnection(entry.profile);
      continue;
    }
    out.push({
      kind: "folder",
      key: `#folder${SEPARATOR}${entry.name}`,
      name: entry.name,
      held: entry.profiles.length,
    });
    // A closed folder draws nothing under it, and costs nothing: its
    // connections never reach `visibleProfiles`, so their objects are never
    // laid out.
    if (!closedFolders.has(entry.name))
      for (const profile of entry.profiles) pushConnection(profile);
  }
  return out;
}
