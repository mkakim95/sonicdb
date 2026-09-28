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
  options: { restored?: boolean; profile?: ConnectionProfile } = {},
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
    const snapshot = (): SessionSnapshot => ({
      profileId: profile.id,
      engine: profile.engine,
      activity: "idle",
      transaction: "none",
      affinity: "clean",
      connected: true,
      queryId: null,
      transactionStartedAt: null,
      capabilities: [],
    });
    const api: QueryApi = {
      execute: async (_id, _profile, queryId, sql, _database, tableRead) => {
        submissions.push(sql);
        const result: ResultDescriptor = {
          resultId: queryId,
          status: "completed",
          rowsRetained: 1,
          retainedBytes: 32,
          limitReason: null,
          tableNodeId: tableRead?.nodeId,
          sets: [
            {
              rowCount: 1,
              rowVersions: !!tableRead,
              columns: ["id", "label"].map((name) => ({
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
          status: "completed",
          elapsedMs: 1,
          rowsSeen: "1",
          message: "Done",
          session: snapshot(),
          result,
          messages: [],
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
          [["1", "Original"]].slice(rowStart, rowEnd).map((row) =>
            row.slice(columnStart, columnEnd).map((data) => ({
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
      profileId: "p1",
      expectedTargetKey: "original-route",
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

  it.each([
    {
      profile: { ...connection, readOnly: true },
      reason: "This connection is read-only.",
    },
    {
      profile: { ...connection, engine: "clickhouse" as const },
      reason: "ClickHouse tables are read-only here.",
    },
  ])(
    "keeps $reason tables read-only without fetching edit metadata",
    async ({ profile, reason }) => {
      const f = fixture({ profile });
      await f.tables.openTableRows({ profile, node: f.node });
      expect(f.tables.edits.tabs[f.workspace.activeId.value]?.reason).toBe(
        reason,
      );
      expect(f.tables.activeEdits.value?.state).toBe("readonly");
      expect(f.metadataReads).toEqual([]);
      expect(f.tables.activeCsvTarget.value).toBeNull();
    },
  );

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
