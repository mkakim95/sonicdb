import { it, expect, vi } from "vitest";
import { emptyDraft } from "../src/connections/form";
import { relationId } from "../src/metadata/tree";
import {
  sameRoute,
  createRelationLibrary,
  entryFor,
  resolveEntry,
  type RelationEntry,
} from "../src/metadata/relationLibrary";
const profile = {
  ...emptyDraft("postgresql"),
  id: "p",
  targetKey: "old",
  hasPassword: true,
};
const entry: RelationEntry = {
  profileId: "p",
  targetKey: "old",
  engine: "postgresql",
  kind: "table",
  nodeId: relationId("db", "public", "orders"),
};
it("refuses a profile moved to a different server", () => {
  const entry: RelationEntry = {
    profileId: "p",
    targetKey: "old",
    engine: "postgresql",
    kind: "table",
    nodeId: relationId("db", "public", "orders"),
  };
  expect(
    sameRoute(entry, { id: "p", targetKey: "new", engine: "postgresql" }),
  ).toBe(false);
  expect(
    sameRoute(entry, { id: "p", targetKey: "old", engine: "postgresql" }),
  ).toBe(true);
});

it("resolves a renamed profile but refuses changed targets and restricted databases", () => {
  const current = { ...profile, name: "Renamed" };
  const target = resolveEntry(entry, [current])!;
  expect(target.profile).toBe(current);
  expect(entryFor(current, target.node)).toEqual(entry);
  for (const p of [
    { ...profile, targetKey: "new" },
    { ...profile, databases: ["other"] },
    { ...profile, redshiftDataApi: true },
  ])
    expect(resolveEntry(entry, [p])).toBeNull();
  expect(
    resolveEntry({ ...entry, engine: "clickhouse" }, [
      { ...profile, engine: "clickhouse" },
    ]),
  ).toBeNull();
});
it("persists minimal favorites only and caps each live profile independently", () => {
  let data = JSON.stringify([
    null,
    {},
    entry,
    { ...entry, kind: "column" },
    { ...entry, nodeId: "t" },
    { ...entry, password: "secret" },
  ]);
  const storage = {
    getItem: () => data,
    setItem: (_key: string, s: string) => {
      data = s;
    },
  };
  const list = createRelationLibrary(storage);
  expect(list.favorites).toEqual([entry]);
  list.toggle({ ...entry, profileId: "q" });
  expect(JSON.parse(data)).toHaveLength(2);
  expect(data).not.toContain("secret");
  for (let i = 0; i < 100; i++) {
    const item = { ...entry, nodeId: relationId("db", "public", "x" + i) };
    list.toggle(item);
    list.visit(item);
  }
  expect(list.favorites).toHaveLength(101);
  expect(list.warning).toContain("Remove a favorite");
  expect(list.recents).toHaveLength(10);
  const restored = createRelationLibrary(storage);
  expect(restored.favorites).toHaveLength(101);
  expect(restored.recents).toHaveLength(0);
  restored.removeProfile("p");
  expect(JSON.parse(data)).toEqual([{ ...entry, profileId: "q" }]);
});
it("keeps in-memory favorites when storage fails", () => {
  const list = createRelationLibrary({
    getItem: () => "{",
    setItem: vi.fn(() => {
      throw Error("quota");
    }),
  });
  expect(list.warning).toBeTruthy();
  list.toggle(entry);
  expect(list.warning).toBeTruthy();
  expect(list.favorites).toEqual([entry]);
});
