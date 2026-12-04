import { afterEach, describe, expect, it } from "vitest";
import { computed, effectScope, nextTick, ref, type EffectScope } from "vue";
import { EditorState } from "@codemirror/state";
import type { ConnectionProfile } from "../src/connections/types";
import { useWorkspace } from "../src/editor/useWorkspace";
import { relationId } from "../src/metadata/tree";
import type { RelationInfo } from "../src/metadata/types";
import { tableSource } from "../src/metadata/tableData";
import { newPage } from "../src/queries/paging";
import { tableSnapshot } from "../src/queries/tableTabSnapshot";
import {
  QuerySessions,
  type QueryApi,
  type SessionSnapshot,
} from "../src/queries/sessions";
import type { ResultDescriptor } from "../src/queries/results";
import { useTableWorkspace } from "../src/queries/useTableWorkspace";

const scopes: EffectScope[] = [];
afterEach(() => scopes.splice(0).forEach((scope) => scope.stop()));

const connection: ConnectionProfile = {
  id: "p1",
  name: "Warehouse",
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
  readOnly: false,
  databases: [],
  folder: "",
  targetKey: "original-route",
  hasPassword: true,
};
const relation: RelationInfo = {
  view: false,
  columns: ["id", "label"].map((name) => ({
    name,
    dataType: "text",
    notNull: name === "id",
    hasDefault: false,
    generated: false,
    identityAlways: false,
  })),
  rowKey: { kind: "primary", name: "pk_orders", columns: ["id"] },
  keys: [],
  foreignKeys: [],
  referencedBy: [],
  indexes: [],
};

function fixture(
  options: {
    restored?: boolean;
    profile?: ConnectionProfile;
    bareSelect?: string;
    columns?: string[];
    applyFailureRows?: string[][];
  } = {},
) {
  const scope = effectScope();
  scopes.push(scope);
  return scope.run(() => {
    const profile = options.profile ?? { ...connection };
    const profiles = ref([profile]);
    const workspace = useWorkspace((doc = "") => EditorState.create({ doc }));
    const node = {
      id: relationId(
        profile.engine === "postgresql" ? "analytics" : null,
        "public",
        "orders",
      ),
      kind: "table" as const,
      name: "orders",
      detail: "",
      expandable: true,
    };
    const descriptors = new Map<string, ResultDescriptor>();
    const submissions: string[] = [];
    const metadataReads: string[] = [];
    let rows = options.applyFailureRows
      ? [
          ["1", "Original"],
          ["2", "Second"],
        ]
      : [["1", "Original"]];
    let transaction: SessionSnapshot["transaction"] = "none";
    const snapshot = (): SessionSnapshot => ({
      profileId: profile.id,
      engine: profile.engine,
      activity: "idle",
      transaction,
      affinity: "clean",
      connected: true,
      queryId: null,
      transactionStartedAt: null,
      capabilities: [],
    });
    const api: QueryApi = {
      execute: async (_id, _profile, queryId, sql, _database, tableRead) => {
        submissions.push(sql);
        const consoleTable = options.bareSelect === sql;
        const columns = options.columns ?? ["id", "label"];
        const failedApply =
          !!options.applyFailureRows && /^(DO |SAVEPOINT )/.test(sql);
        if (sql === "BEGIN" || sql.startsWith("ROLLBACK TO SAVEPOINT"))
          transaction = "active";
        if (failedApply && transaction === "active") transaction = "failed";
        if (failedApply) rows = options.applyFailureRows!;
        const result: ResultDescriptor = {
          resultId: queryId,
          status: "completed",
          rowsRetained: 1,
          retainedBytes: 32,
          limitReason: null,
          tableNodeId: tableRead?.nodeId ?? (consoleTable ? node.id : null),
          sets: [
            {
              rowCount: rows.length,
              rowVersions: !!tableRead || consoleTable,
              columns: columns.map((name) => ({
                name,
                nativeType: "text",
                nativeTypeId: 25,
                typeModifier: -1,
                nullable: null,
                representation: "textOrBinary",
              })),
            },
          ],
        };
        descriptors.set(queryId, result);
        return {
          queryId,
          status: failedApply ? "failed" : "completed",
          elapsedMs: 1,
          rowsSeen: "1",
          message: "Done",
          session: snapshot(),
          result,
          messages: failedApply
            ? [
                {
                  kind: "error",
                  text: "Row conflict",
                  sqlState: "SDB01",
                  position: null,
                  truncated: false,
                },
              ]
            : [],
          messagesTruncated: false,
        };
      },
      cancel: async () => {},
      snapshot: async () => snapshot(),
      reconnect: async () => snapshot(),
      close: async () => {},
      closeKeepingResults: async () => {},
      closeAll: async () => {},
      resultDescriptor: async (id) => descriptors.get(id)!,
      setResultActive: async () => {},
      releaseResult: async () => {},
    };
    let sequence = 0;
    const sessions = new QuerySessions(api, () => `query-${++sequence}`);
    const session = computed(() => sessions.get(workspace.activeId.value));
    const activeProfile = computed(() =>
      profiles.value.find((item) => item.id === session.value.profileId),
    );
    if (options.restored) {
      const page = newPage(tableSource(profile, node)!);
      const id = workspace.activeId.value;
      workspace.setBinding(id, {
        profileId: profile.id,
        database: "",
        targetKey: profile.targetKey!,
      });
      workspace.setPage(id, page.sql, tableSnapshot(page));
      sessions.select(id, profile.id);
    }
    const tables = useTableWorkspace({
      workspace,
      profiles,
      activeProfile,
      session,
      sessions,
      desktop: true,
      openTab: (sql, title) => workspace.add(sql, title).id,
      runQuery: async (id, _full, tableRead) => {
        const sql = workspace.getState(id)!.doc.toString();
        const outcome = await sessions.run(id, sql, undefined, tableRead);
        return { sql, outcome: outcome ?? null };
      },
      editsApi: {
        relation: async (profileId, nodeId) => {
          metadataReads.push(`${profileId}:${nodeId}`);
          return relation;
        },
        copyRange: async (
          _id,
          _set,
          rowStart,
          rowEnd,
          columnStart,
          columnEnd,
        ) =>
          rows.slice(rowStart, rowEnd).map((row) =>
            (options.columns ?? ["id", "label"])
              .map((name) => row[name === "id" ? 0 : 1]!)
              .slice(columnStart, columnEnd)
              .map((data) => ({
                data,
                isNull: false,
                encoding: "utf8" as const,
              })),
          ),
        readVersion: async () => ({
          tableOid: "16384",
          xmin: "8",
          ctid: "(0,1)",
        }),
        readRows: async (_tab, _result, _node, rows, columns) =>
          rows.map((row) => ({
            row,
            cells: columns.map((column) => ({
              data: ["1", "Original"][column]!,
              isNull: false,
              encoding: "utf8" as const,
            })),
            version: { tableOid: "16384", xmin: "8", ctid: "(0,1)" },
          })),
      },
    });
    return {
      tables,
      workspace,
      sessions,
      session,
      profiles,
      profile,
      node,
      submissions,
      metadataReads,
    };
  })!;
}

async function opened() {
  const f = fixture();
  await f.tables.openTableRows({ profile: f.profile, node: f.node });
  await nextTick();
  return f;
}

describe("table workspace lifecycle", () => {
  it("restores a table without executing SQL and loads only on an explicit action", async () => {
    const f = fixture({ restored: true });
    expect(f.tables.activePage.value?.rows).toBe(-1);
    expect(f.submissions).toEqual([]);
    expect(f.metadataReads).toEqual([]);
    await f.tables.loadRestoredPage();
    expect(f.submissions).toHaveLength(1);
    expect(f.tables.activePage.value?.rows).toBe(1);
    expect(f.tables.activeEdits.value?.state).toBe("editable");
  });

  it("refuses a restored table after its saved connection route changes", async () => {
    const f = fixture({ restored: true });
    f.profiles.value[0]!.targetKey = "another-route";
    await f.tables.loadRestoredPage();
    expect(f.submissions).toEqual([]);
    expect(f.metadataReads).toEqual([]);
    expect(f.tables.activeCsvTarget.value).toBeNull();
  });

  it("allows edits only for the current versioned table result", async () => {
    const f = await opened();
    const id = f.workspace.activeId.value;
    expect(f.tables.activeEdits.value?.state).toBe("editable");
    expect(f.tables.activeCsvTarget.value).toEqual({
      engine: "postgresql",
      profileId: "p1",
      expectedTargetKey: "original-route",
      destination: "Warehouse · analytics · public.orders",
      nodeId: f.node.id,
    });
    f.session.value.outcome!.result.sets[0]!.rowVersions = false;
    expect(f.tables.activeEdits.value?.state).toBe("readonly");
    expect(f.tables.activeEdits.value?.editable("label")).toBe(false);
    f.session.value.outcome!.result.sets[0]!.rowVersions = true;
    f.session.value.latestResultId = "newer-result";
    expect(await f.tables.activeEdits.value?.begin(0, "label")).toBeUndefined();
    expect(f.tables.edits.count(id)).toBe(0);
  });

  it("disables editing and CSV import on read-only profiles", async () => {
    const profile = { ...connection, readOnly: true };
    const f = fixture({ profile });
    await f.tables.openTableRows({ profile, node: f.node });
    expect(f.tables.edits.tabs[f.workspace.activeId.value]?.reason).toBe(
      "This connection is read-only.",
    );
    expect(f.tables.activeEdits.value?.state).toBe("readonly");
    expect(f.metadataReads).toEqual([]);
    expect(f.tables.activeCsvTarget.value).toBeNull();
  });

  it("allows ClickHouse CSV import while keeping individual cells read-only", async () => {
    const profile = { ...connection, engine: "clickhouse" as const };
    const f = fixture({ profile });
    await f.tables.openTableRows({ profile, node: f.node });
    expect(f.tables.activeEdits.value?.state).toBe("readonly");
    expect(f.metadataReads).toEqual([]);
    expect(f.tables.activeCsvTarget.value).toEqual({
      engine: "clickhouse",
      profileId: profile.id,
      expectedTargetKey: profile.targetKey,
      destination: "Warehouse · public.orders",
      nodeId: f.node.id,
    });
    f.profiles.value[0]!.readOnly = true;
    expect(f.tables.activeCsvTarget.value).toBeNull();
  });

  it("keeps pending changes attached to their row when the page is reloaded", async () => {
    const f = await opened();
    const id = f.workspace.activeId.value;
    expect(await f.tables.activeEdits.value!.begin(0, "label")).toBe(
      "Original",
    );
    f.tables.activeEdits.value!.set(0, "label", { text: "Changed" });
    const previousResult = f.session.value.latestResultId;
    await f.tables.reloadPage(id);
    await nextTick();
    expect(f.session.value.latestResultId).not.toBe(previousResult);
    expect(f.tables.edits.count(id)).toBe(1);
    expect(f.tables.edits.value(id, 0, "label")).toEqual({ text: "Changed" });
    expect(f.metadataReads).toHaveLength(1);
  });

  it("preserves drafts when a connection returns from read-only mode", async () => {
    const f = await opened();
    const id = f.workspace.activeId.value;
    await f.tables.activeEdits.value!.begin(0, "label");
    f.tables.activeEdits.value!.set(0, "label", { text: "Changed" });
    const previous = f.profiles.value;
    f.profiles.value = [{ ...previous[0]!, readOnly: true }];
    await f.tables.syncConnectionModes(f.profiles.value, previous);
    await nextTick();
    expect(f.tables.activeEdits.value?.state).toBe("readonly");
    const readOnly = f.profiles.value;
    f.profiles.value = [{ ...readOnly[0]!, readOnly: false }];
    await f.tables.syncConnectionModes(f.profiles.value, readOnly);
    await nextTick();
    expect(f.tables.edits.value(id, 0, "label")).toEqual({ text: "Changed" });
    expect(f.tables.edits.count(id)).toBe(1);
    expect(f.metadataReads).toHaveLength(1);
  });

  it("removes table editing context after selecting another route but keeps SQL", async () => {
    const f = await opened();
    const id = f.workspace.activeId.value;
    const sql = f.workspace.getState(id)!.doc.toString();
    const binding = f.workspace.getBinding(id);
    f.profiles.value[0]!.targetKey = "another-route";
    f.tables.reconcileConnection(id, f.profile.id, binding);
    expect(f.tables.activePage.value).toBeNull();
    expect(f.workspace.getTable(id)).toBeUndefined();
    expect(f.tables.edits.tabs[id]).toBeUndefined();
    expect(f.workspace.getState(id)!.doc.toString()).toBe(sql);
  });

  it("restores a closed table as an unloaded page", async () => {
    const f = await opened();
    const id = f.workspace.activeId.value;
    f.tables.closeTable(id);
    f.workspace.close(id, true);
    const tab = f.workspace.restoreClosed()!;
    f.tables.restoreTable(tab.id);
    expect(f.tables.activePage.value?.rows).toBe(-1);
    expect(f.tables.activeEdits.value).toBeNull();
    expect(f.submissions).toHaveLength(1);
  });
});

async function consoleResult(options: Parameters<typeof fixture>[0] = {}) {
  const sql = options.bareSelect ?? "SELECT * FROM public.orders";
  const f = fixture({ ...options, bareSelect: sql });
  const id = f.workspace.activeId.value;
  f.workspace.setText(id, sql);
  f.workspace.setBinding(id, {
    profileId: f.profile.id,
    database: "",
    targetKey: f.profile.targetKey!,
  });
  f.sessions.select(id, f.profile.id);
  await f.tables.runQuery();
  await nextTick();
  await nextTick();
  return f;
}

describe("plain SELECT result editing", () => {
  it("edits a server-identified SELECT result without creating an Open Data page", async () => {
    const f = await consoleResult();
    expect(f.tables.activePage.value).toBeNull();
    expect(f.tables.activeEdits.value?.state).toBe("editable");
    expect(await f.tables.activeEdits.value!.begin(0, "label")).toBe(
      "Original",
    );
    f.tables.activeEdits.value!.set(0, "label", { text: "Changed" });
    expect(f.tables.activeEdits.value!.script()).toContain(
      'UPDATE "public"."orders" SET "label" = E\'Changed\' WHERE "id" = E\'1\'',
    );
    expect(f.tables.activeCsvTarget.value).toBeNull();
  });

  it("restores cell updates after read-only mode is disabled and the SELECT reruns", async () => {
    const f = await consoleResult();
    const id = f.workspace.activeId.value;
    expect(f.tables.activeEdits.value?.state).toBe("editable");

    const writable = f.profiles.value;
    f.profiles.value = [{ ...writable[0]!, readOnly: true }];
    await f.tables.syncConnectionModes(f.profiles.value, writable);
    await nextTick();
    expect(f.tables.activeEdits.value?.editable("label")).toBe(false);

    const readOnly = f.profiles.value;
    f.profiles.value = [{ ...readOnly[0]!, readOnly: false }];
    await f.tables.syncConnectionModes(f.profiles.value, readOnly);
    await nextTick();
    await f.tables.runQuery();
    await nextTick();
    await nextTick();

    expect(f.tables.activeEdits.value?.state).toBe("editable");
    expect(await f.tables.activeEdits.value!.begin(0, "label")).toBe(
      "Original",
    );
    f.tables.activeEdits.value!.set(0, "label", { text: "Changed" });
    expect(f.tables.edits.count(id)).toBe(1);
    expect(await f.tables.activeEdits.value!.submit()).toBe(true);
    expect(f.submissions[2]).toContain(
      'UPDATE "public"."orders" SET "label" = E\'Changed\' WHERE "id" = E\'1\'',
    );
    expect(f.tables.edits.count(id)).toBe(0);
  });

  it("applies changes and refreshes the executed SELECT without replacing typed SQL", async () => {
    const original =
      "SELECT id, label FROM public.orders WHERE id = 1 ORDER BY label LIMIT 1 OFFSET 0;";
    const f = await consoleResult({ bareSelect: original });
    const id = f.workspace.activeId.value;
    await f.tables.activeEdits.value!.begin(0, "label");
    f.tables.activeEdits.value!.set(0, "label", { text: "Changed" });
    const typed = "SELECT * FROM other_table WHERE id = 2";
    f.workspace.setText(id, typed);
    expect(await f.tables.activeEdits.value!.submit()).toBe(true);
    expect(f.submissions).toHaveLength(3);
    expect(f.submissions[1]).toContain("WHERE \"id\" = E'1' AND tableoid");
    expect(f.submissions[2]).toBe(original);
    expect(f.workspace.getState(id)!.doc.toString()).toBe(typed);
    expect(f.tables.edits.count(id)).toBe(0);
  });

  it("requires all row-key columns in the projection", async () => {
    const f = await consoleResult({
      bareSelect: "SELECT label FROM public.orders",
      columns: ["label"],
    });
    expect(f.tables.activeEdits.value?.state).toBe("readonly");
    expect(f.tables.activeEdits.value?.editable("label")).toBe(false);
    expect(await f.tables.activeEdits.value?.begin(0, "label")).toBeUndefined();
    expect(f.submissions).toHaveLength(1);
  });

  it("disables editing for the next query when the server supplies no table versions", async () => {
    const f = await consoleResult();
    f.workspace.setText(
      f.workspace.activeId.value,
      "SELECT * FROM public.orders WHERE id = 1",
    );
    await f.tables.runQuery();
    await nextTick();
    expect(f.tables.activeEdits.value?.state).not.toBe("editable");
    expect(await f.tables.activeEdits.value?.begin(0, "label")).toBeUndefined();
  });

  it("refuses an old SELECT result after the connection route changes", async () => {
    const f = await consoleResult();
    f.profiles.value[0]!.targetKey = "another-route";
    expect(f.tables.activeEdits.value?.state).not.toBe("editable");
    expect(await f.tables.activeEdits.value?.begin(0, "label")).toBeUndefined();
  });

  it("refuses editing a SELECT retained from another session database", async () => {
    const f = await consoleResult();
    f.session.value.database = "other_database";
    expect(f.tables.activeEdits.value?.state).not.toBe("editable");
    expect(await f.tables.activeEdits.value?.begin(0, "label")).toBeUndefined();
  });

  it("suspends editing while another query is running", async () => {
    const f = await consoleResult();
    f.session.value.busy = true;
    expect(f.tables.activeEdits.value?.editable("label")).toBe(false);
    expect(await f.tables.activeEdits.value?.begin(0, "label")).toBeUndefined();
  });

  it("opens a referenced row from a plain SELECT on the same connection", async () => {
    const f = await consoleResult();
    f.tables.openRelatedRow({
      namespace: "public",
      relation: "users",
      filter: "\"id\" = E'42'",
      label: "users 42",
    });
    await nextTick();
    await nextTick();
    expect(f.workspace.tabs.value).toHaveLength(2);
    expect(f.tables.activePage.value?.source.nodeId).toBe(
      relationId("analytics", "public", "users"),
    );
    expect(f.submissions[1]).toBe(
      'SELECT * FROM "public"."users" WHERE "id" = E\'42\' LIMIT 500',
    );
  });

  it("never permits row insertion through a retained SELECT edit handle", async () => {
    const f = await consoleResult();
    const id = f.workspace.activeId.value;
    const selected = f.tables.activeEdits.value!;
    await f.tables.openTableRows({ profile: f.profile, node: f.node });
    expect(selected.addRow()).toBe(-1);
    expect(f.tables.edits.count(id)).toBe(0);
  });

  it("recovers a failed first Manual edit before refreshing the table", async () => {
    const f = fixture({ applyFailureRows: [["1", "Original"]] });
    await f.tables.openTableRows({ profile: f.profile, node: f.node });
    const id = f.workspace.activeId.value;
    f.sessions.setTransactionMode(id, "manual");
    const edits = f.tables.activeEdits.value!;
    await edits.begin(0, "label");
    edits.set(0, "label", { text: "Changed" });
    expect(await edits.submit()).toBe(false);
    expect(f.submissions).toEqual([
      expect.stringMatching(/^SELECT /),
      "BEGIN",
      expect.stringMatching(/^SAVEPOINT sonicdb_edit;/),
      "ROLLBACK TO SAVEPOINT sonicdb_edit;\nRELEASE SAVEPOINT sonicdb_edit;\n",
      expect.stringMatching(/^SELECT /),
    ]);
    expect(f.session.value.snapshot?.transaction).toBe("active");
    expect(f.tables.edits.count(id)).toBe(1);
  });

  it("keeps a failed Apply draft on its row key after the refresh changes row order", async () => {
    const f = await consoleResult({
      applyFailureRows: [
        ["2", "Second"],
        ["1", "Updated elsewhere"],
      ],
    });
    const id = f.workspace.activeId.value;
    await f.tables.activeEdits.value!.begin(0, "label");
    f.tables.activeEdits.value!.set(0, "label", { text: "Changed" });
    expect(await f.tables.edits.submit(id)).toBe(false);
    await expect
      .poll(() => f.tables.edits.value(id, 1, "label"))
      .toEqual({ text: "Changed" });
    expect(f.tables.edits.value(id, 0, "label")).toBeUndefined();
    expect(f.tables.edits.count(id)).toBe(1);
    expect(f.tables.edits.script(id)).toContain(
      "WHERE \"id\" = E'1' AND tableoid",
    );
  });

  it("shows pending cells only on the result they belong to when a previous result is pinned", async () => {
    const f = await consoleResult();
    const id = f.workspace.activeId.value;
    const previous = f.session.value.latestResultId!;
    f.sessions.toggleResultPin(id, previous, 0);
    await f.sessions.run(id, f.workspace.getState(id)!.doc.toString());
    await nextTick();
    const latest = f.session.value.latestResultId!;
    await f.tables.activeEdits.value!.begin(0, "label");
    f.tables.activeEdits.value!.set(0, "label", { text: "Changed" });

    f.sessions.selectResult(id, previous, 0);
    await nextTick();
    expect(f.tables.activeEdits.value?.state).toBe("readonly");
    expect(f.tables.activeEdits.value?.value(0, "label")).toBeUndefined();
    expect(f.tables.activeEdits.value?.info).toBeNull();
    expect(f.tables.edits.count(id)).toBe(1);

    f.sessions.selectResult(id, latest, 0);
    await expect
      .poll(() => f.tables.activeEdits.value?.value(0, "label"))
      .toEqual({ text: "Changed" });
    expect(f.tables.activeEdits.value?.state).toBe("editable");
  });

  it("preserves drafts but refuses Apply after the result changes to another table", async () => {
    const f = await consoleResult();
    const id = f.workspace.activeId.value;
    await f.tables.activeEdits.value!.begin(0, "label");
    f.tables.activeEdits.value!.set(0, "label", { text: "Changed" });
    f.session.value.outcome!.result.tableNodeId = relationId(
      "analytics",
      "public",
      "other",
    );
    expect(await f.tables.edits.submit(id)).toBe(false);
    expect(f.tables.edits.count(id)).toBe(1);
    expect(f.submissions).toHaveLength(1);
  });
});
