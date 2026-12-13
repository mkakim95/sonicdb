import { describe, expect, it, vi } from "vitest";
import {
  containerMenu,
  guardedScript,
  isDataRelation,
  nodeActivation,
  objectMenu,
  objectProfileTarget,
  parseObjectMenuId,
  relationHintKind,
  scriptConsole,
} from "../src/metadata/objectActions";
import type {
  MetadataKind,
  MetadataNode,
  ObjectCapabilities,
} from "../src/metadata/types";
import type { ConnectionProfile } from "../src/connections/types";

const node = (
  kind: MetadataKind,
  capabilities?: Partial<ObjectCapabilities>,
  extra: Partial<MetadataNode> = {},
): MetadataNode => ({
  id: `fixture-${kind}`,
  kind,
  name: "fixture",
  detail: "",
  expandable: kind === "group",
  ...(capabilities
    ? {
        capabilities: {
          createKinds: [],
          showDdl: true,
          editSql: true,
          dropSql: true,
          designTable: false,
          ...capabilities,
        },
      }
    : {}),
  ...extra,
});
const ids = (items: { id: string }[]) => items.map((item) => item.id);

const profile = (over: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: "11111111-1111-4111-8111-111111111111",
  name: "Fixture",
  engine: "postgresql",
  host: "db.example",
  port: 5432,
  database: "shop",
  username: "reader",
  tlsMode: "verify-full",
  caCertificatePem: null,
  clientCertificatePath: "",
  clientKeyPath: "",
  clientCertificateAuth: false,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 60,
  ssh: null,
  historyEnabled: true,
  readOnly: false,
  databases: [],
  folder: "",
  hasPassword: true,
  ...over,
});

describe("relation kinds", () => {
  it("opens data only for relations, including materialized and foreign tables", () => {
    const opens: MetadataKind[] = [
      "table",
      "view",
      "materializedView",
      "foreignTable",
    ];
    for (const kind of opens) expect(isDataRelation(kind)).toBe(true);
    const others: MetadataKind[] = [
      "database",
      "namespace",
      "column",
      "group",
      "key",
      "foreignKey",
      "index",
      "function",
      "procedure",
      "sequence",
      "enum",
      "domain",
      "compositeType",
      "rangeType",
      "trigger",
      "constraint",
      "extension",
      "role",
      "user",
      "dictionary",
    ];
    for (const kind of others) expect(isDataRelation(kind)).toBe(false);
  });

  it("keeps the completion and edit eligibility the old kinds had", () => {
    // A materialized view was listed as a view and a foreign table as a table.
    expect(relationHintKind("materializedView")).toBe("view");
    expect(relationHintKind("foreignTable")).toBe("table");
    expect(relationHintKind("table")).toBe("table");
    expect(relationHintKind("view")).toBe("view");
    expect(relationHintKind("function")).toBeNull();
  });
});

describe("object menus", () => {
  it("opens SQL for a routine without exposing Open data", () => {
    const menu = objectMenu(
      node("function", {}, { id: "fixture-function", detail: "(integer)" }),
      false,
    );
    expect(ids(menu)).toContain("ddl");
    expect(ids(menu)).toContain("object:edit");
    expect(ids(menu)).toContain("object:drop");
    expect(ids(menu)).not.toContain("open");
    expect(ids(menu)).not.toContain("select");
    expect(menu.find((item) => item.id === "object:edit")?.label).toBe(
      "Edit SQL",
    );
    expect(menu.find((item) => item.id === "object:drop")?.label).toBe(
      "Drop SQL",
    );
  });

  it("hides every script-producing entry on a read-only profile but keeps reading", () => {
    for (const kind of ["function", "role", "sequence", "trigger"] as const) {
      const menu = objectMenu(node(kind, {}), true);
      expect(ids(menu)).toEqual(["ddl", "copy"]);
    }
    const group = node("group", {
      createKinds: ["compositeType", "rangeType"],
    });
    expect(objectMenu(group, true)).toEqual([]);
    const table = objectMenu(
      node("table", { createKinds: ["trigger", "index"] }),
      true,
    );
    expect(ids(table)).toEqual(["open", "select", "generate", "ddl", "copy"]);
  });

  it("offers create on a group, as a submenu when it holds more than one kind", () => {
    const single = objectMenu(
      node("group", { createKinds: ["sequence"] }),
      false,
    );
    expect(ids(single)).toEqual(["object:create:sequence"]);
    expect(single[0].label).toBe("Create sequence SQL");
    const several = objectMenu(
      node("group", { createKinds: ["compositeType", "rangeType"] }),
      false,
    );
    expect(ids(several)).toEqual(["object:create"]);
    expect(ids(several[0].children ?? [])).toEqual([
      "object:create:compositeType",
      "object:create:rangeType",
    ]);
    expect(several[0].children?.map((item) => item.label)).toEqual([
      "Composite type",
      "Range type",
    ]);
    // A group without a create kind has no menu at all.
    expect(objectMenu(node("group", {}), false)).toEqual([]);
  });

  it("keeps a relation's own actions and adds the scripts its capabilities allow", () => {
    const menu = objectMenu(
      node("table", { createKinds: ["trigger", "constraint"] }),
      false,
    );
    expect(ids(menu)).toEqual([
      "open",
      "select",
      "generate",
      "ddl",
      "object:edit",
      "object:drop",
      "object:create",
      "copy",
    ]);
    // A node that predates capabilities keeps exactly what it had.
    expect(ids(objectMenu(node("table"), false))).toEqual([
      "open",
      "select",
      "generate",
      "ddl",
      "copy",
    ]);
    expect(ids(objectMenu(node("column"), false))).toEqual(["copy"]);
  });

  it("gives a configuration object a definition but never an edit or drop", () => {
    const menu = objectMenu(
      node("function", { editSql: false, dropSql: false }),
      false,
    );
    expect(ids(menu)).toEqual(["ddl", "copy"]);
  });

  it("builds container menus from the engine's creatable relations", () => {
    const schema = node("namespace");
    expect(
      ids(
        containerMenu(schema, "postgresql", false).find(
          (item) => item.id === "object:create",
        )!.children ?? [],
      ),
    ).toEqual([
      "object:create:table",
      "object:create:view",
      "object:create:materializedView",
      "object:create:foreignTable",
    ]);
    expect(
      ids(
        containerMenu(node("database"), "clickhouse", false).find(
          (item) => item.id === "object:create",
        )!.children ?? [],
      ),
    ).toEqual([
      "object:create:table",
      "object:create:view",
      "object:create:materializedView",
    ]);
    // A PostgreSQL database holds schemas, not relations; it creates nothing.
    expect(containerMenu(node("database"), "postgresql", false)).toEqual([]);
    expect(containerMenu(schema, "postgresql", true)).toEqual([]);
  });

  it("reads menu ids back into an action and kind", () => {
    expect(parseObjectMenuId("object:edit")).toEqual({ action: "edit" });
    expect(parseObjectMenuId("object:drop")).toEqual({ action: "drop" });
    expect(parseObjectMenuId("object:create:rangeType")).toEqual({
      action: "create",
      kind: "rangeType",
    });
    expect(parseObjectMenuId("object:create")).toBeNull();
    expect(parseObjectMenuId("object:create:bogus")).toBeNull();
    expect(parseObjectMenuId("ddl")).toBeNull();
  });

  it("double-click opens rows for relations, a definition for other leaves, and nothing for groups", () => {
    expect(nodeActivation(node("table"))).toBe("rows");
    expect(nodeActivation(node("materializedView"))).toBe("rows");
    expect(nodeActivation(node("function", {}))).toBe("definition");
    expect(nodeActivation(node("role", {}))).toBe("definition");
    expect(nodeActivation(node("function", { showDdl: false }))).toBeNull();
    expect(nodeActivation(node("group", {}))).toBeNull();
    expect(nodeActivation(node("column"))).toBeNull();
    expect(nodeActivation(node("function"))).toBeNull();
  });
});

describe("object script routing", () => {
  it("opens a script on the database the backend names, never one decoded from the id", () => {
    const request = scriptConsole(profile(), {
      sql: 'DROP ROLE "r";\n',
      title: "Drop role r",
      database: "shop",
    });
    expect(request).toEqual({
      profile: expect.objectContaining({ id: profile().id }),
      database: "shop",
      sql: 'DROP ROLE "r";\n',
      title: "Drop role r",
    });
    // A script always ends in a newline so the cursor lands below it.
    expect(
      scriptConsole(profile(), { sql: "SELECT 1", title: "t", database: "d" })
        .sql,
    ).toBe("SELECT 1\n");
  });

  it("serializes every part of the route and nothing cosmetic", () => {
    const base = objectProfileTarget(profile());
    expect(objectProfileTarget(profile({ name: "Renamed", folder: "x" }))).toBe(
      base,
    );
    expect(objectProfileTarget(profile({ hasPassword: false }))).toBe(base);
    for (const change of [
      { host: "other" },
      { port: 5433 },
      { database: "other" },
      { username: "writer" },
      { tlsMode: "disable" as const },
      { caCertificatePem: "pem" },
      { clientCertificatePath: "/tmp/other.crt" },
      { clientKeyPath: "/tmp/other.key" },
      { clientCertificateAuth: true },
      { readOnly: true },
      { engine: "clickhouse" as const },
      {
        ssh: {
          host: "bastion",
          port: 22,
          username: "tunnel",
          auth: "privateKey" as const,
          privateKeyPath: "/k",
          agentSocketPath: "",
        },
      },
    ]) {
      expect(
        objectProfileTarget(profile(change)),
        JSON.stringify(change),
      ).not.toBe(base);
    }
    const ssh = (auth: "privateKey" | "password") =>
      profile({
        ssh: {
          host: "b",
          port: 22,
          username: "t",
          auth,
          privateKeyPath: "",
          agentSocketPath: "",
        },
      });
    expect(objectProfileTarget(ssh("password"))).not.toBe(
      objectProfileTarget(ssh("privateKey")),
    );
  });

  it("discards a reply that arrives after the profile, the route or the tree moved", async () => {
    let current: ConnectionProfile | undefined = profile();
    let generation = 1;
    const guard = { profile: () => current, generation: () => generation };
    const load = (value: string) => vi.fn(async () => value);

    expect(await guardedScript(profile(), guard, load("fresh"))).toBe("fresh");

    // Edited to another host while the request was in flight.
    const edited = guardedScript(profile(), guard, async () => {
      current = profile({ host: "elsewhere" });
      return "late";
    });
    expect(await edited).toBeNull();

    // Refreshed: the tree generation moved.
    current = profile();
    const refreshed = guardedScript(profile(), guard, async () => {
      generation += 1;
      return "late";
    });
    expect(await refreshed).toBeNull();

    // Deleted.
    const deleted = guardedScript(profile(), guard, async () => {
      current = undefined;
      return "late";
    });
    expect(await deleted).toBeNull();

    // A rejection is the caller's error, not a stale reply.
    current = profile();
    await expect(
      guardedScript(profile(), guard, async () => {
        throw new Error("denied");
      }),
    ).rejects.toThrow("denied");
  });
});

it("offers the designer on designable tables and containers, never read-only", () => {
  const table = {
    id: "t",
    kind: "table" as const,
    name: "orders",
    detail: "",
    expandable: true,
    capabilities: {
      createKinds: [],
      showDdl: true,
      editSql: true,
      dropSql: true,
      designTable: true,
    },
  };
  expect(objectMenu(table, false).map((item) => item.id)).toContain(
    "design:modify",
  );
  expect(objectMenu(table, false).map((item) => item.id)).toContain(
    "design:add-column",
  );
  expect(objectMenu(table, true).map((item) => item.id)).not.toContain(
    "design:add-column",
  );
  expect(
    objectMenu(
      { ...table, capabilities: { ...table.capabilities, designTable: false } },
      false,
    ).map((item) => item.id),
  ).not.toContain("design:add-column");
  expect(objectMenu(table, true).map((item) => item.id)).not.toContain(
    "design:modify",
  );
  expect(
    objectMenu(
      { ...table, capabilities: { ...table.capabilities, designTable: false } },
      false,
    ).map((item) => item.id),
  ).not.toContain("design:modify");
  const schema = {
    id: "n",
    kind: "namespace" as const,
    name: "public",
    detail: "",
    expandable: true,
  };
  expect(containerMenu(schema, "postgresql", false)[0]).toMatchObject({
    id: "design:new",
    label: "New table…",
  });
  expect(containerMenu(schema, "postgresql", true)).toEqual([]);
});

it("offers New table on a writable ClickHouse database", () => {
  const database = {
    id: "d",
    kind: "database" as const,
    name: "analytics",
    detail: "",
    expandable: true,
  };
  expect(containerMenu(database, "clickhouse", false)[0]).toMatchObject({
    id: "design:new",
    label: "New table…",
  });
  expect(containerMenu(database, "clickhouse", true)).toEqual([]);
});

it("agent socket changes invalidate an object action route", () => {
  const ssh = {
    host: "bastion",
    port: 22,
    username: "tunnel",
    auth: "agent" as const,
    privateKeyPath: "",
    agentSocketPath: "/tmp/a.sock",
  };
  expect(objectProfileTarget(profile({ ssh }))).not.toBe(
    objectProfileTarget(
      profile({ ssh: { ...ssh, agentSocketPath: "/tmp/b.sock" } }),
    ),
  );
});

it("AWS and SSM changes invalidate an object action route", () => {
  const base = objectProfileTarget(profile());
  expect(
    objectProfileTarget(
      profile({
        awsCaBundle: "awsRds",
      }),
    ),
  ).not.toBe(base);
  expect(
    objectProfileTarget(
      profile({
        ssm: {
          target: "i-1234567890abcdef0",
          region: "us-east-1",
          awsProfile: "default",
          pluginPath: "",
        },
      }),
    ),
  ).not.toBe(base);
  expect(
    objectProfileTarget(
      profile({
        aws: {
          service: "rdsPostgres",
          auth: "iam",
          region: "us-east-1",
          profile: "default",
          clusterIdentifier: "",
          workgroupName: "",
          autoCreateUser: false,
          dbGroups: "",
        },
      }),
    ),
  ).not.toBe(base);
});

import { generationInput, generateSql } from "../src/queries/generateSql";
import { relationId } from "../src/metadata/tree";
it("only offers supported generation actions", () => {
  const actions = (
    kind: MetadataKind,
    readOnly: boolean,
    engine: ConnectionProfile["engine"],
  ) =>
    ids(
      objectMenu(node(kind), readOnly, undefined, engine).find(
        (i) => i.id === "generate",
      )!.children!,
    );
  expect(actions("table", true, "postgresql")).toEqual([
    "generate:columns",
    "generate:count",
    "generate:byKey",
  ]);
  expect(actions("view", false, "postgresql")).toEqual([
    "generate:columns",
    "generate:count",
  ]);
  expect(actions("table", false, "redshift")).toEqual([
    "generate:columns",
    "generate:count",
  ]);
  expect(actions("table", false, "clickhouse")).toEqual([
    "generate:columns",
    "generate:count",
    "generate:insert",
  ]);
});
it("checks the declared primary key against the verified row key", () => {
  const table = node("table", undefined, {
    id: relationId("shop", "public", "fixture"),
  });
  const pk = {
    name: "pk",
    kind: "primary" as const,
    columns: ["tenant", "id"],
  };
  const info = {
    columns: pk.columns.map((name) => ({
      name,
      dataType: "int",
      notNull: true,
      generated: false,
      identityAlways: false,
      hasDefault: false,
    })),
    view: false,
    rowKey: pk,
    keys: [pk],
    foreignKeys: [],
    referencedBy: [],
    indexes: [],
  };
  const redshift = {
    distStyle: "",
    distKey: null,
    sortStyle: null,
    sortKeys: [],
    external: false,
    externalLocation: null,
    externalFormat: null,
    partitionColumns: [],
  };
  const input = generationInput(profile({ engine: "redshift" }), table, {
    ...info,
    redshift,
  })!;
  expect(generateSql(input, "insert")).toBeNull();
  expect(generateSql(input, "columns")).toContain("SELECT");
  for (const rowKey of [
    null,
    { ...pk, columns: ["id"] },
    { ...pk, name: "other" },
    { ...pk, kind: "unique" as const },
  ]) {
    expect(
      generateSql(
        generationInput(profile(), table, { ...info, rowKey })!,
        "delete",
      ),
    ).toBeNull();
  }
  expect(
    generateSql(generationInput(profile(), table, info)!, "delete"),
  ).toContain('WHERE "tenant" = :key_tenant AND "id" = :key_id');
});
