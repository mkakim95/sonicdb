import { describe, expect, it, vi } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import { history, undo, undoDepth } from "@codemirror/commands";
import { Workspace, parseWorkspace } from "../src/editor/workspace";
import { restoreTablePage } from "../src/queries/tableTabSnapshot";
import { createHash } from "node:crypto";

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const file = {
  path: "/tmp/report.sql",
  diskRevision: digest("on disk"),
  savedTextHash: digest("SELECT 1;"),
  lineEnding: "lf" as const,
  bom: false,
};

const make = () =>
  new Workspace(() =>
    EditorState.create({
      extensions: [history(), EditorState.allowMultipleSelections.of(true)],
    }),
  );

describe("SQL workspace", () => {
  it("excludes private documents, titles and routes even when every tab is private", () => {
    const ws = new Workspace((doc = "") => EditorState.create({ doc }));
    const regular = ws.active;
    ws.setText(regular.id, "SELECT 1");
    const secret = ws.add("SELECT 'private-text'", "private-title");
    secret.privateSession = true;
    ws.setBinding(secret.id, {
      profileId: "private-profile",
      database: "private-db",
      targetKey: "private-route",
    });
    const mixed = ws.snapshot();
    expect(mixed.activeId).toBe(regular.id);
    expect(mixed.tabs[0].doc).toBe("SELECT 1");
    expect(JSON.stringify(mixed)).not.toContain("private");
    ws.close(regular.id);
    ws.forgetDrafts();
    const blank = parseWorkspace(JSON.stringify(ws.snapshot()));
    expect(blank?.tabs[0].doc).toBe("");
    expect(JSON.stringify(blank)).not.toContain("private");
    ws.close(secret.id);
    expect(ws.restoreClosed()).toBeNull();
  });
  it("restores an ER diagram beside the original SQL draft", () => {
    const create = (doc = "") => EditorState.create({ doc });
    const workspace = new Workspace(create);
    workspace.setText(workspace.active.id, "SELECT 1;");
    const target = {
      profileId: "warehouse",
      targetKey: "route-1",
      database: "analytics",
      namespace: "public",
    };
    const diagram = workspace.addDiagram(target, "public — ER Diagram");
    const restored = new Workspace(
      create,
      parseWorkspace(JSON.stringify(workspace.snapshot())),
    );
    expect(restored.active.id).toBe(diagram.id);
    expect(restored.active.diagram).toEqual(target);
    expect(restored.tabs[0].state.doc.toString()).toBe("SELECT 1;");
    expect(restored.setFile(diagram.id, file, "")).toBe(false);
  });
  it("reopens a saved workspace with more than a thousand tabs", () => {
    const create = (doc = "") => EditorState.create({ doc });
    const workspace = new Workspace(create);
    for (let i = 2; i <= 1001; i++) workspace.add(`SELECT ${i}`);
    const snapshot = workspace.snapshot();
    const restored = new Workspace(
      create,
      parseWorkspace(JSON.stringify(snapshot)),
    );
    expect(restored.tabs).toHaveLength(1001);
    expect(restored.snapshot()).toEqual(snapshot);
    expect(restored.add().id).toBe("sql-1002");
  });
  it("reuses unchanged tab text across snapshots and converts an edited document once", () => {
    const ws = new Workspace((doc = "") => EditorState.create({ doc }));
    const background = ws.active;
    ws.setText(background.id, "SELECT background;");
    ws.add("SELECT active;");
    const backgroundString = vi.spyOn(background.state.doc, "toString");
    const activeString = vi.spyOn(ws.active.state.doc, "toString");
    const first = ws.snapshot();
    ws.snapshot();
    expect(first.tabs.map((tab) => tab.doc)).toEqual([
      "SELECT background;",
      "SELECT active;",
    ]);
    expect(backgroundString).toHaveBeenCalledTimes(1);
    expect(activeString).toHaveBeenCalledTimes(1);
    const changed = ws.active.state.update({
      changes: { from: 7, to: 13, insert: "new" },
    }).state;
    const changedString = vi.spyOn(changed.doc, "toString");
    ws.update(changed);
    expect(ws.snapshot().tabs[1].doc).toBe("SELECT new;");
    expect(changedString).toHaveBeenCalledTimes(1);
    backgroundString.mockRestore();
    activeString.mockRestore();
    changedString.mockRestore();
  });
  it("keeps a file tab's saved baseline through edits, undo and Save As", () => {
    const ws = new Workspace((doc = "") =>
      EditorState.create({ doc, extensions: [history()] }),
    );
    const original = ws.addFile("SELECT 1;", file);
    expect(ws.fileDirty(original.id)).toBe(false);
    ws.update(
      original.state.update({ changes: { from: 9, insert: " -- edit" } }).state,
    );
    expect(ws.fileDirty(original.id)).toBe(true);
    undo({ state: ws.active.state, dispatch: (tr) => ws.update(tr.state) });
    expect(ws.fileDirty(original.id)).toBe(false);
    ws.setFile(original.id, { ...file, path: "/tmp/renamed.sql" }, "SELECT 1;");
    expect(original.title).toBe("renamed.sql");
    ws.rename(original.id, "mine", "renamed.sql");
    ws.setFile(original.id, { ...file, path: "/tmp/third.sql" }, "SELECT 1;");
    expect(original.title).toBe("mine");
    ws.rename(original.id, "", "fallback");
    expect(original.title).toBe("third.sql");
    expect(
      ws.snapshot().tabs.find((tab) => tab.id === original.id)?.file?.path,
    ).toBe("/tmp/third.sql");
  });
  it("never attaches table context to a file tab", () => {
    const ws = new Workspace((doc = "") => EditorState.create({ doc }));
    const tab = ws.addFile("SELECT 1;", file);
    ws.setTable(tab.id, {
      engine: "postgresql",
      nodeId: "t\x1fdb\x1fpublic\x1ft",
      sql: "SELECT 1;",
      size: 100,
      offset: 0,
      filter: "",
      order: "",
    });
    expect(tab.table).toBeUndefined();
    expect(tab.file).toEqual(file);
  });

  it("restores a closed file draft without binding it over a newly opened copy", () => {
    const ws = new Workspace((doc = "") =>
      EditorState.create({ doc, extensions: [history()] }),
    );
    const original = ws.addFile("SELECT 1;", file);
    ws.update(
      original.state.update({ changes: { from: 9, insert: " -- draft" } })
        .state,
    );
    expect(ws.close(original.id)).toBe(true);
    const reopened = ws.addFile("SELECT 1;", file);
    const restored = ws.restoreClosed();
    expect(restored?.id).toBe(original.id);
    expect(restored?.state.doc.toString()).toBe("SELECT 1; -- draft");
    expect(restored?.file).toBeUndefined();
    expect(restored?.title).toContain("restored draft");
    expect(reopened.file?.path).toBe(file.path);
    expect(ws.tabs.filter((tab) => tab.file?.path === file.path)).toHaveLength(
      1,
    );
    expect(
      ws.snapshot().tabs.find((tab) => tab.id === original.id)?.file,
    ).toBeUndefined();
  });

  it("migrates v2 to v3 without losing table context and discards a damaged file binding", () => {
    const old = {
      version: 2,
      nextId: 3,
      activeId: "sql-2",
      tabs: [
        { id: "sql-1", title: "draft", doc: "SELECT 1;" },
        {
          id: "sql-2",
          title: "bad",
          doc: "SELECT 2;",
          file: { ...file, diskRevision: "bad" },
        },
      ],
    };
    const parsed = parseWorkspace(JSON.stringify(old))!;
    expect(parsed.version).toBe(3);
    expect(parsed.tabs[1].doc).toBe("SELECT 2;");
    expect(parsed.tabs[1].file).toBeUndefined();
  });
  it("round-trips PostgreSQL and ClickHouse table settings without runtime results", () => {
    const pgSql =
      'SELECT * FROM "public"."orders" WHERE status = \'paid\' ORDER BY id DESC LIMIT 100 OFFSET 200';
    const chSql = "SELECT * FROM `analytics`.`events` LIMIT 500 OFFSET 1000";
    const raw = {
      version: 2,
      nextId: 4,
      activeId: "sql-2",
      tabs: [
        {
          id: "sql-1",
          title: "orders",
          auto: false,
          doc: pgSql,
          binding: {
            profileId: "pg",
            database: "analytics",
            targetKey: "pg-route",
          },
          table: {
            engine: "postgresql",
            nodeId: "t\x1fanalytics\x1fpublic\x1forders",
            sql: pgSql,
            size: 100,
            offset: 200,
            filter: "status = 'paid'",
            order: "id DESC",
          },
        },
        {
          id: "sql-2",
          title: "events",
          auto: false,
          doc: chSql,
          binding: { profileId: "ch", database: "", targetKey: "ch-route" },
          table: {
            engine: "clickhouse",
            nodeId: "t\x1fanalytics\x1fevents",
            sql: chSql,
            size: 500,
            offset: 1000,
            filter: "",
            order: "",
          },
        },
      ],
    };
    const restored = new Workspace(
      (doc = "") => EditorState.create({ doc }),
      parseWorkspace(JSON.stringify(raw)),
    );
    expect(restored.snapshot()).toEqual({ ...raw, version: 3 });
    for (const tab of restored.snapshot().tabs) {
      const page = restoreTablePage(tab.table, tab.doc, tab.binding);
      expect(page).toMatchObject({
        rows: -1,
        total: -1,
        complete: false,
        size: tab.table?.size,
        offset: tab.table?.offset,
      });
    }
  });
  it("migrates v1 SQL tabs to v2 without guessing a table", () => {
    const raw = JSON.stringify({
      version: 1,
      nextId: 5,
      activeId: "sql-2",
      tabs: [
        {
          id: "sql-3",
          title: "Draft",
          auto: false,
          doc: "SELECT * FROM orders LIMIT 100",
          binding: {
            profileId: "p",
            database: "analytics",
            targetKey: "route",
          },
        },
        { id: "sql-2", title: "Query 2", auto: true, doc: "unfinished" },
      ],
    });
    const parsed = parseWorkspace(raw)!;
    const ws = new Workspace((doc = "") => EditorState.create({ doc }), parsed);
    expect(ws.snapshot()).toEqual({
      version: 3,
      nextId: 5,
      activeId: "sql-2",
      tabs: [
        {
          id: "sql-3",
          title: "Draft",
          doc: "SELECT * FROM orders LIMIT 100",
          auto: false,
          binding: {
            profileId: "p",
            database: "analytics",
            targetKey: "route",
          },
        },
        { id: "sql-2", title: "Query 2", doc: "unfinished", auto: true },
      ],
    });
  });
  it("opens one empty tab and replaces the last closed tab", () => {
    const ws = make();
    const first = ws.active.id;
    expect(ws.tabs).toHaveLength(1);
    expect(ws.active.state.doc.length).toBe(0);
    expect(ws.close(first)).toBe(true);
    expect(ws.tabs).toHaveLength(1);
    expect(ws.active.id).not.toBe(first);
  });
  it("closes saved SQL, restores the last closed tab, and reorders open tabs", () => {
    const ws = make();
    const first = ws.active.id;
    ws.update(
      ws.active.state.update({ changes: { from: 0, insert: "select 1" } })
        .state,
    );
    const second = ws.add().id;
    const third = ws.add().id;
    expect(ws.move(third, first)).toBe(true);
    expect(ws.tabs.map((tab) => tab.id)).toEqual([third, first, second]);
    expect(ws.close(first)).toBe(true);
    expect(ws.tabs.map((tab) => tab.id)).toEqual([third, second]);
    expect(ws.restoreClosed()?.id).toBe(first);
    expect(ws.tabs.map((tab) => tab.id)).toEqual([third, first, second]);
    expect(ws.active.state.doc.toString()).toBe("select 1");
  });
  it("isolates text, multiple selections and undo when switching", () => {
    const ws = make();
    const first = ws.active.id;
    ws.update(
      ws.active.state.update({ changes: { from: 0, insert: "select 42;" } })
        .state,
    );
    ws.update(
      ws.active.state.update({
        selection: EditorSelection.create([
          EditorSelection.range(0, 6),
          EditorSelection.cursor(10),
        ]),
      }).state,
    );
    const second = ws.add().id;
    ws.update(
      ws.active.state.update({ changes: { from: 0, insert: "select 7;" } })
        .state,
    );
    ws.activate(first);
    expect(ws.active.state.doc.toString()).toBe("select 42;");
    expect(ws.active.state.selection.ranges.map((r) => [r.from, r.to])).toEqual(
      [
        [0, 6],
        [10, 10],
      ],
    );
    expect(undoDepth(ws.active.state)).toBe(1);
    undo({ state: ws.active.state, dispatch: (tr) => ws.update(tr.state) });
    expect(ws.active.state.doc.length).toBe(0);
    ws.activate(second);
    expect(ws.active.state.doc.toString()).toBe("select 7;");
  });
  it("closes saved text and can restore it", () => {
    const ws = make();
    const id = ws.active.id;
    ws.update(
      ws.active.state.update({ changes: { from: 0, insert: " " } }).state,
    );
    expect(ws.hasText).toBe(true);
    expect(ws.close(id)).toBe(true);
    expect(ws.active.id).not.toBe(id);
    expect(ws.restoreClosed()?.id).toBe(id);
    expect(ws.hasText).toBe(true);
    expect(ws.tabs.map((tab) => tab.id)).toEqual([id]);
  });
  it("closing a background tab preserves active editor and selects a neighbour on active close", () => {
    const ws = make();
    const first = ws.active.id;
    const second = ws.add().id;
    const third = ws.add().id;
    ws.close(first);
    expect(ws.active.id).toBe(third);
    ws.close(third);
    expect(ws.active.id).toBe(second);
    expect(ws.close("missing")).toBe(false);
    expect(ws.activate("missing")).toBe(false);
  });
  // A tab opened for an object is named after it; the numbering behind the
  // untitled ones still advances, so no two tabs can end up called Query 2.
  it("names a tab after the object it was opened for", () => {
    const ws = make();
    const named = ws.add("SELECT * FROM t", "public.orders");
    expect(named.title).toBe("public.orders");
    expect(ws.add().title).toBe("Query 3");
    expect(ws.add("SELECT 1", "").title).toBe("Query 4");
  });
  it("names an untitled tab after where it runs until the user names it", () => {
    const ws = make();
    const first = ws.active;
    expect(first.title).toBe("Query 1");
    expect(first.auto).toBe(true);
    expect(ws.retitle(first.id, "shop — console")).toBe(true);
    expect(first.title).toBe("shop — console");
    // A table's tab is named for the table and follows nothing.
    const table = ws.add("SELECT 1", "public.orders");
    expect(table.auto).toBe(false);
    expect(ws.retitle(table.id, "shop — console")).toBe(false);
    expect(table.title).toBe("public.orders");
    // The user's own name sticks; an empty one hands the tab back.
    expect(ws.rename(first.id, "  daily report  ", "fallback")).toBe(true);
    expect(first.title).toBe("daily report");
    expect(ws.retitle(first.id, "other — console")).toBe(false);
    ws.rename(first.id, " ", "shop — console");
    expect(first).toMatchObject({ title: "shop — console", auto: true });
    expect(ws.rename("sql-99", "x", "y")).toBe(false);
  });
  it("keeps whether a title follows its connection across a restart", () => {
    const ws = make();
    ws.add("", "public.orders");
    ws.rename(ws.tabs[0]!.id, "mine", "Query 1");
    const snapshot = ws.snapshot();
    const restored = new Workspace(
      () => EditorState.create(),
      parseWorkspace(JSON.stringify(snapshot)),
    );
    expect(restored.tabs.map((tab) => tab.auto)).toEqual([false, false]);
    // Saved before titles followed anything: only an untitled one follows.
    const legacy = parseWorkspace(
      JSON.stringify({
        version: 1,
        nextId: 3,
        activeId: "sql-1",
        tabs: [
          { id: "sql-1", title: "Query 1", doc: "" },
          { id: "sql-2", title: "Warehouse console", doc: "" },
        ],
      }),
    );
    const upgraded = new Workspace(() => EditorState.create(), legacy);
    expect(upgraded.tabs.map((tab) => tab.auto)).toEqual([true, false]);
    expect(
      parseWorkspace(
        JSON.stringify({
          ...snapshot,
          tabs: [{ ...snapshot.tabs[0], auto: 1 }],
        }),
      ),
    ).toBeNull();
  });
  it("persists an explicitly fixed title even when it looks like an automatic one", () => {
    const ws = make();
    ws.rename(ws.active.id, "Query 7", "Query 1");
    const snapshot = ws.snapshot();
    expect(snapshot.tabs[0]?.auto).toBe(false);
    const restored = new Workspace(
      (doc = "") => EditorState.create({ doc }),
      parseWorkspace(JSON.stringify(snapshot)),
    );
    expect(restored.active.auto).toBe(false);
    expect(restored.retitle(restored.active.id, "other — console")).toBe(false);
    expect(restored.active.title).toBe("Query 7");
  });
});
