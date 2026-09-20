import { visibleProfiles, type SidebarEntry } from "../connections/folders";
import type { ConnectionProfile } from "../connections/types";
import { boundRows, SEPARATOR, type TreeRow } from "./tree";
import { MAX_ROWS } from "./types";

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
/** The rows the sidebar's bound is spent on: everything under a connection. */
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
  /** The node a connection has selected, for keeping it inside the bound. */
  selectedId: (profileId: string) => string;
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
 * tree shows and what its bound leaves out can be read without a DOM.
 */
export function sidebarRows(input: SidebarRowsInput): SidebarRow[] {
  const { entries, closedFolders, opened, openRows, selectedId } = input;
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
  // The bound is the whole sidebar's, not one connection's — but it is spent
  // on objects alone. Connection rows carry the twisty, Refresh, Edit and
  // delete, so a window that dropped them would take away the controls a user
  // needs to collapse whatever overran it.
  const drawn =
    objects.length <= MAX_ROWS
      ? objects
      : boundRows(
          objects,
          objects.findIndex(
            (object) => selectedId(object.profileId) === object.row.id,
          ),
          (hidden, above, neighbour): ObjectRow => ({
            kind: "object",
            key: above ? "#limit-above" : "#limit-below",
            profileId: neighbour.profileId,
            row: {
              kind: "limit",
              id: above ? "#limit-above" : "#limit-below",
              // The depth of the row it sits against, so the marker lines up
              // under a connection filed in a folder as well as a loose one.
              depth: neighbour.row.depth,
              hidden,
            },
          }),
        );
  // Drawn rows stay grouped by profile and in order, so each connection takes
  // the run of them that belongs to it.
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
    while (index < drawn.length && drawn[index]!.profileId === profile.id)
      out.push(drawn[index++]!);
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
