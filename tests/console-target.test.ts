import { expect, it } from "vitest";
import { emptyDraft } from "../src/connections/form";
import { relationId } from "../src/metadata/tree";
import { currentConsoleTarget as target } from "../src/editor/consoleTarget";
const profile = {
  ...emptyDraft("postgresql"),
  database: "main",
  readOnly: true,
  id: "p",
  targetKey: "key",
  hasPassword: false,
};
const binding = { profileId: "p", targetKey: "key", database: "reporting" };
it("checks read-only PostgreSQL and Redshift bindings against the destination", () => {
  for (const engine of ["postgresql", "redshift"] as const) {
    const p = { ...profile, engine };
    expect(target(p, binding, "reporting", undefined)).toEqual({
      profile: p,
      database: "reporting",
    });
    expect(target(p, binding, "main", undefined)).toBeNull();
    expect(
      target(p, { ...binding, targetKey: "old" }, "reporting", undefined),
    ).toBeNull();
  }
});
it("uses confirmed USE or a qualified ClickHouse table and refuses an unknown database", () => {
  const p = { ...profile, engine: "clickhouse" as const };
  const b = { ...binding, database: "" };
  const t = {
    engine: p.engine,
    from: "",
    title: "",
    nodeId: relationId(null, "metrics", "events"),
    database: "",
  };
  expect(target(p, b, "main", "logs")?.database).toBe("logs");
  expect(target(p, b, "main", null)).toBeNull();
  expect(target(p, b, "main", "logs", t)?.database).toBe("metrics");
  expect(target(p, b, "main", null, t)).toBeNull();
  expect(
    target(p, b, "main", undefined, {
      ...t,
      nodeId: relationId("db", "public", "events"),
    }),
  ).toBeNull();
});
