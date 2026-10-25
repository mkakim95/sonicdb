import { describe, expect, it, vi } from "vitest";
import { groupProfiles } from "../src/connections/folders";
import type { ConnectionProfile } from "../src/connections/types";
import { rowDepths, sidebarRows } from "../src/metadata/sidebar";
import { SEPARATOR, type TreeNode, type TreeRow } from "../src/metadata/tree";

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
  clientCertificatePath: "",
  clientKeyPath: "",
  clientCertificateAuth: false,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: true,
  databases: [],
  hasPassword: true,
  readOnly: false,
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
  } = {},
) {
  const open = new Set(over.open ?? profiles.map(({ id }) => id));
  return sidebarRows({
    entries: groupProfiles(profiles, over.made ?? []),
    closedFolders: new Set(over.closed ?? []),
    opened: (id) => open.has(id),
    openRows: over.openRows ?? (() => []),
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
          : row.kind === "connection"
            ? [row.kind, row.profile.name, row.depth]
            : [row.kind],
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
      openRows: (_profileId, depth) => [objectRow("public", depth)],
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

describe("every open row", () => {
  // The explorer draws only the rows in view, so the list it is handed holds
  // every open row: nothing is left out to keep the DOM small.
  it("lists every open row, however many are open", () => {
    const listed = rows([profile("alpha")], {
      openRows: () => objectRows("t", 5000, 1),
    });
    expect(listed).toHaveLength(5001);
    expect(listed.at(-1)).toMatchObject({
      kind: "object",
      key: `id-alpha${SEPARATOR}t-4999`,
    });
  });

  it("keeps each connection's rows under it, in order", () => {
    const listed = rows([profile("alpha"), profile("beta")], {
      openRows: (profileId) => objectRows(profileId, 1500, 1),
    });
    expect(listed.map((row) => row.kind === "object" && row.profileId)).toEqual(
      [
        false,
        ...Array(1500).fill("id-alpha"),
        false,
        ...Array(1500).fill("id-beta"),
      ],
    );
  });
});
