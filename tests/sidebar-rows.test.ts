import { describe, expect, it, vi } from "vitest";
import { groupProfiles } from "../src/connections/folders";
import type { ConnectionProfile } from "../src/connections/types";
import { rowDepths, sidebarRows } from "../src/metadata/sidebar";
import { SEPARATOR, type TreeNode, type TreeRow } from "../src/metadata/tree";
import { MAX_ROWS } from "../src/metadata/types";

const profile = (name: string, folder = ""): ConnectionProfile => ({
  id: `id-${name}`,
  name,
  engine: "postgresql",
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "disable",
  caCertificatePem: null,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: true,
  databases: [],
  hasPassword: true,
  folder,
});

/** One object row of a connection's tree, at the depth the sidebar drew it. */
const objectRow = (id: string, depth: number): TreeRow => ({
  kind: "node",
  id,
  depth,
  node: { id, kind: "table", name: id, detail: "", expandable: false },
  state: {} as TreeNode,
});

/** `count` rows of one connection's tree, all at the same depth. */
const objectRows = (prefix: string, count: number, depth: number) =>
  Array.from({ length: count }, (_, index) =>
    objectRow(`${prefix}-${index}`, depth),
  );

function rows(
  profiles: ConnectionProfile[],
  over: {
    made?: string[];
    closed?: string[];
    open?: string[];
    openRows?: (profileId: string, depth: number) => TreeRow[];
    selected?: string;
  } = {},
) {
  const open = new Set(over.open ?? profiles.map(({ id }) => id));
  return sidebarRows({
    entries: groupProfiles(profiles, over.made ?? []),
    closedFolders: new Set(over.closed ?? []),
    opened: (id) => open.has(id),
    openRows: over.openRows ?? (() => []),
    selectedId: () => over.selected ?? "",
  });
}

describe("the sidebar's top level", () => {
  it("interleaves folders and loose connections by name, and files the rest one level in", () => {
    const drawn = rows([profile("zulu"), profile("beta", "prod")], {
      made: ["empty"],
    });
    expect(
      drawn.map((row) =>
        row.kind === "folder"
          ? [row.kind, row.name, row.held]
          : [row.kind, row.profile.name, row.depth],
      ),
    ).toEqual([
      ["folder", "empty", 0],
      ["folder", "prod", 1],
      ["connection", "beta", 1],
      ["connection", "zulu", 0],
    ]);
  });

  it("gives every connection the depth its own row is drawn at", () => {
    const entries = groupProfiles(
      [profile("zulu"), profile("beta", "prod")],
      ["empty"],
    );
    expect(rowDepths(entries)).toEqual({ "id-zulu": 0, "id-beta": 1 });
  });

  // A closed folder is not a folder whose rows are hidden after the fact: its
  // connections are never laid out, so a collapsed folder costs nothing.
  it("draws nothing under a closed folder, and never lays its objects out", () => {
    const openRows = vi.fn(() => [objectRow("public", 2)]);
    const drawn = rows([profile("beta", "prod")], {
      closed: ["prod"],
      openRows,
    });
    expect(drawn.map((row) => row.kind)).toEqual(["folder"]);
    expect(openRows).not.toHaveBeenCalled();
  });
});

describe("objects under their connection", () => {
  it("draws each connection's rows one level in from it, keyed by profile", () => {
    const drawn = rows([profile("alpha"), profile("beta", "prod")], {
      openRows: (profileId, depth) => [objectRow("public", depth)],
    });
    expect(
      drawn.map((row) => [
        row.kind,
        row.key,
        row.kind === "object" ? row.row.depth : 0,
      ]),
    ).toEqual([
      ["connection", "id-alpha", 0],
      ["object", `id-alpha${SEPARATOR}public`, 1],
      ["folder", `#folder${SEPARATOR}prod`, 0],
      ["connection", "id-beta", 0],
      ["object", `id-beta${SEPARATOR}public`, 2],
    ]);
  });

  it("draws no objects for a connection that is closed", () => {
    const drawn = rows([profile("alpha"), profile("beta")], {
      open: ["id-alpha"],
      openRows: (profileId, depth) => [objectRow(`${profileId}-public`, depth)],
    });
    expect(drawn.map((row) => row.kind)).toEqual([
      "connection",
      "object",
      "connection",
    ]);
  });
});

describe("the render bound", () => {
  const wide = (count: number, depth = 1) =>
    rows([profile("alpha")], {
      openRows: () => objectRows("t", count, depth),
    });

  it("draws everything while the whole sidebar fits inside the bound", () => {
    const drawn = wide(MAX_ROWS);
    expect(drawn).toHaveLength(MAX_ROWS + 1);
    expect(drawn.every((row) => row.key !== "#limit-below")).toBe(true);
  });

  it("names what it left out below, at the depth of the row it sits against", () => {
    const drawn = wide(MAX_ROWS + 500);
    const last = drawn.at(-1)!;
    expect(drawn).toHaveLength(MAX_ROWS + 2);
    expect(last).toMatchObject({
      kind: "object",
      key: "#limit-below",
      profileId: "id-alpha",
      row: { kind: "limit", hidden: 500, depth: 1 },
    });
    // The connection row survives the bound: it carries the twisty and the
    // controls a user needs to collapse whatever overran the sidebar.
    expect(drawn[0]).toMatchObject({ kind: "connection" });
  });

  it("moves the window to hold a selection that lies past the bound", () => {
    const drawn = rows([profile("alpha")], {
      openRows: () => objectRows("t", 5000, 1),
      selected: "t-2500",
    });
    const keys = drawn.map((row) => row.key);
    expect(keys[1]).toBe("#limit-above");
    expect(keys.at(-1)).toBe("#limit-below");
    expect(keys).toContain(`id-alpha${SEPARATOR}t-2500`);
    // The window centres on the selection: 1,500 rows above it, 1,500 below.
    expect(drawn[1]).toMatchObject({ row: { hidden: 1500 } });
    expect(drawn.at(-1)).toMatchObject({ row: { hidden: 1500 } });
    expect(drawn).toHaveLength(MAX_ROWS + 3);
  });

  // The bound belongs to the sidebar, not to one connection: two open trees
  // share it, and the rows drawn stay with the connection they belong to.
  it("spends one bound across every open connection, in order", () => {
    const drawn = rows([profile("alpha"), profile("beta")], {
      openRows: (profileId) => objectRows(profileId, 1500, 1),
    });
    const owners = drawn
      .filter((row) => row.kind === "object")
      .map((row) => row.profileId);
    expect(owners.filter((id) => id === "id-alpha")).toHaveLength(1500);
    // 500 of beta's rows fit, and the marker that says so is beta's too.
    expect(owners.filter((id) => id === "id-beta")).toHaveLength(501);
    expect(drawn.at(-1)).toMatchObject({
      key: "#limit-below",
      profileId: "id-beta",
      row: { hidden: 1000 },
    });
  });

  it("follows the depth of a connection filed in a folder", () => {
    const drawn = rows([profile("beta", "prod")], {
      openRows: (profileId, depth) => objectRows("t", MAX_ROWS + 1, depth),
    });
    expect(drawn.at(-1)).toMatchObject({
      key: "#limit-below",
      row: { kind: "limit", depth: 2, hidden: 1 },
    });
  });
});
