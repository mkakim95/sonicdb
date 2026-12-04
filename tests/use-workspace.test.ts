import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope, isProxy } from "vue";
import { EditorState } from "@codemirror/state";
import { history, undo } from "@codemirror/commands";
import { useWorkspace } from "../src/editor/useWorkspace";
import { createHash } from "node:crypto";

const make = () =>
  useWorkspace((doc = "") =>
    EditorState.create({ doc, extensions: [history()] }),
  );

describe("workspace presentation state", () => {
  it("keeps tab summaries stable across cursor moves and edits within a nonempty draft", () => {
    const workspace = make();
    workspace.setText("sql-1", "SELECT 1");
    const tabs = workspace.tabs.value;
    const state = workspace.activeTab.value.state;
    const moved = state.update({ selection: { anchor: 1 } }).state;
    workspace.update(moved);
    expect(workspace.activeTab.value.state).toBe(moved);
    expect(workspace.cursor.value).toBe("Ln 1, Col 2");
    expect(workspace.tabs.value).toBe(tabs);

    workspace.update(
      moved.update({ changes: { from: moved.doc.length, insert: ";" } }).state,
    );
    expect(workspace.tabs.value).toBe(tabs);
  });

  it("waits for a pending save and writes changes made during it before an explicit flush returns", async () => {
    let completeFirst!: () => void;
    const write = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            completeFirst = resolve;
          }),
      )
      .mockResolvedValue(undefined);
    const workspace = useWorkspace((doc) => EditorState.create({ doc }), {
      snapshot: null,
      write,
    });
    workspace.setText("sql-1", "SELECT 1");
    const first = workspace.persist();
    workspace.setText("sql-1", "SELECT 2");
    const flush = workspace.persist();
    expect(write).toHaveBeenCalledTimes(1);
    completeFirst();
    expect(await first).toBe(true);
    expect(await flush).toBe(true);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.lastCall?.[0].tabs[0].doc).toBe("SELECT 2");
  });

  it("leaves a refused async save paused through edits and blur until an explicit retry", async () => {
    vi.useFakeTimers();
    try {
      const write = vi
        .fn()
        .mockRejectedValueOnce(new Error("quota"))
        .mockResolvedValue(undefined);
      const workspace = useWorkspace((doc) => EditorState.create({ doc }), {
        snapshot: null,
        write,
      });
      workspace.setText("sql-1", "SELECT 1");
      await vi.runAllTimersAsync();
      expect(workspace.saveError.value).toMatch(/could not be saved/i);
      workspace.setText("sql-1", "SELECT 2");
      workspace.flushPending();
      await vi.runAllTimersAsync();
      expect(write).toHaveBeenCalledTimes(1);
      expect(await workspace.persist()).toBe(true);
      expect(workspace.saveError.value).toBe("");
      expect(write.mock.lastCall?.[0].tabs[0].doc).toBe("SELECT 2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores a saved file binding as dirty until its document hash is checked", async () => {
    const text = "SELECT 1;";
    const hash = createHash("sha256").update(text).digest("hex");
    const raw = JSON.stringify({
      version: 3,
      nextId: 2,
      activeId: "sql-1",
      tabs: [
        {
          id: "sql-1",
          title: "report.sql",
          doc: text,
          auto: false,
          file: {
            path: "/tmp/report.sql",
            diskRevision: hash,
            savedTextHash: hash,
            lineEnding: "lf",
            bom: false,
          },
        },
      ],
    });
    const values = new Map([["sonicdb.sql-workspace.v3", raw]]);
    const ws = useWorkspace((doc = "") => EditorState.create({ doc }), {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
    } as Storage);
    expect(ws.tabs.value[0].fileDirty).toBe(true);
    await ws.checkFileBaselines();
    expect(ws.tabs.value[0].fileDirty).toBe(false);
    expect(ws.getState("sql-1")?.doc.toString()).toBe(text);
  });
  it("recognizes a restored dirty file when the user edits back to the saved text", async () => {
    const savedText = "SELECT 1;";
    const hash = createHash("sha256").update(savedText).digest("hex");
    const raw = JSON.stringify({
      version: 3,
      nextId: 2,
      activeId: "sql-1",
      tabs: [
        {
          id: "sql-1",
          title: "report.sql",
          doc: "SELECT 2;",
          auto: false,
          file: {
            path: "/tmp/report.sql",
            diskRevision: hash,
            savedTextHash: hash,
            lineEnding: "lf",
            bom: false,
          },
        },
      ],
    });
    const ws = useWorkspace((doc = "") => EditorState.create({ doc }), {
      getItem: (key: string) =>
        key === "sonicdb.sql-workspace.v3" ? raw : null,
      setItem: () => {},
    } as unknown as Storage);
    await ws.checkFileBaselines();
    expect(ws.tabs.value[0].fileDirty).toBe(true);
    ws.setText("sql-1", savedText);
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(ws.tabs.value[0].fileDirty).toBe(false);
  });
  it("migrates v1 SQL tabs to v2 without deleting the old payload", () => {
    const old = JSON.stringify({
      version: 1,
      nextId: 4,
      activeId: "sql-2",
      tabs: [
        { id: "sql-1", title: "mine", doc: "unfinished", auto: false },
        {
          id: "sql-2",
          title: "report",
          doc: "SELECT 1",
          binding: { profileId: "p", database: "db", targetKey: "route" },
        },
      ],
    });
    const values = new Map([["sonicdb.sql-workspace.v1", old]]);
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    } as Storage;
    const ws = useWorkspace((doc = "") => EditorState.create({ doc }), storage);
    expect(ws.activeId.value).toBe("sql-2");
    expect(ws.getState("sql-1")?.doc.toString()).toBe("unfinished");
    expect(values.get("sonicdb.sql-workspace.v1")).toBe(old);
    expect(JSON.parse(values.get("sonicdb.sql-workspace.v3")!)).toMatchObject({
      version: 3,
      nextId: 4,
      activeId: "sql-2",
    });
  });
  it("keeps malformed v2 raw and restores SQL when only a table field is invalid", () => {
    const raw = JSON.stringify({
      version: 2,
      nextId: 2,
      activeId: "sql-1",
      tabs: [
        {
          id: "sql-1",
          title: "orders",
          doc: "SELECT 1",
          binding: {
            profileId: "p",
            database: "analytics",
            targetKey: "route",
          },
          table: {
            engine: "postgresql",
            nodeId: "t\x1fanalytics\x1fpublic\x1forders",
            sql: "SELECT 1",
            size: 100,
            offset: -1,
            filter: "",
            order: "",
          },
        },
      ],
    });
    const values = new Map([["sonicdb.sql-workspace.v2", raw]]);
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    } as Storage;
    const ws = useWorkspace((doc = "") => EditorState.create({ doc }), storage);
    expect(ws.getState("sql-1")?.doc.toString()).toBe("SELECT 1");
    expect(ws.getTable("sql-1")).toBeUndefined();
    expect(ws.recoveryNotice).toMatch(/table context was invalid/i);
    ws.setText("sql-1", "SELECT 2");
    expect(values.get("sonicdb.sql-workspace.v2")).toBe(raw);
    expect(
      useWorkspace(
        (doc) => EditorState.create({ doc }),
        storage,
      ).activeTab.value.state.doc.toString(),
    ).toBe("SELECT 2");
  });
  it("preserves the original file binding snapshot and autosaves recovered drafts across reloads", () => {
    vi.useFakeTimers();
    try {
      const key = "sonicdb.sql-workspace.v3";
      const raw = JSON.stringify({
        version: 3,
        nextId: 2,
        activeId: "sql-1",
        tabs: [{ id: "sql-1", title: "report.sql", doc: "SELECT 1", file: {} }],
      });
      const values = new Map([[key, raw]]);
      let backupBlocked = true;
      const open = () =>
        useWorkspace((doc) => EditorState.create({ doc }), {
          getItem: (key) => values.get(key) ?? null,
          setItem: (destination, value) => {
            if (backupBlocked && destination !== key) throw new Error("quota");
            values.set(destination, value);
          },
        });
      const ws = open();
      ws.add("SELECT 2");
      expect(ws.persist()).toBe(false);
      expect(ws.saveError.value).toBeTruthy();
      expect(values.get(key)).toBe(raw);
      backupBlocked = false;
      ws.update(
        ws.activeTab.value.state.update({ changes: { from: 8, insert: ";" } })
          .state,
      );
      vi.advanceTimersByTime(1500);
      const restored = open();
      expect(restored.activeTab.value.state.doc.toString()).toBe("SELECT 2;");
      expect(restored.getState("sql-1")?.doc.toString()).toBe("SELECT 1");
      expect(restored.getFile("sql-1")).toBeUndefined();
      expect(ws.saveError.value).toBe("");
      expect([...values.values()]).toContain(raw);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    "{",
    JSON.stringify({
      version: 99,
      nextId: 2,
      activeId: "sql-1",
      tabs: [{ id: "sql-1", title: "x", doc: "SELECT 1" }],
    }),
    JSON.stringify({
      version: 2,
      nextId: 2,
      activeId: "sql-1",
      tabs: [
        { id: "sql-1", title: "x", doc: "A" },
        { id: "sql-1", title: "y", doc: "B" },
      ],
    }),
    JSON.stringify({
      version: 2,
      nextId: 2,
      activeId: "sql-9",
      tabs: [{ id: "sql-1", title: "x", doc: "SELECT 1" }],
    }),
  ])("refuses malformed v2 without falling back to v1", (raw) => {
    const values = new Map([
      ["sonicdb.sql-workspace.v2", raw],
      [
        "sonicdb.sql-workspace.v1",
        JSON.stringify({
          version: 1,
          nextId: 2,
          activeId: "sql-1",
          tabs: [{ id: "sql-1", title: "old", doc: "SELECT old" }],
        }),
      ],
    ]);
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    } as Storage;
    const ws = useWorkspace((doc = "") => EditorState.create({ doc }), storage);
    expect(ws.activeTab.value.state.doc.toString()).toBe("");
    expect(ws.saveError.value).toMatch(/could not be restored/i);
    ws.setText(ws.activeId.value, "SELECT fresh");
    expect(values.get("sonicdb.sql-workspace.v2")).toBe(raw);
  });
  it("restores open SQL tabs, their active tab and numbering after reload", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    } as Storage;
    const first = useWorkspace(
      (doc = "") => EditorState.create({ doc }),
      storage,
    );
    first.update(
      first.activeTab.value.state.update({
        changes: { from: 0, insert: "SELECT 1;" },
      }).state,
    );
    first.add("DELETE FROM draft;", "Draft console");
    first.setBinding("sql-2", {
      profileId: "p",
      database: "analytics",
      targetKey: "route-1",
    });
    first.persist();
    const restored = useWorkspace(
      (doc = "") => EditorState.create({ doc }),
      storage,
    );
    expect(restored.tabs.value.map((tab) => tab.title)).toEqual([
      "Query 1",
      "Draft console",
    ]);
    expect(restored.activeTab.value.state.doc.toString()).toBe(
      "DELETE FROM draft;",
    );
    expect(restored.getBinding("sql-2")).toEqual({
      profileId: "p",
      database: "analytics",
      targetKey: "route-1",
    });
    restored.activate("sql-1");
    expect(restored.activeTab.value.state.doc.toString()).toBe("SELECT 1;");
    restored.close("sql-1", true);
    const again = useWorkspace(
      (doc = "") => EditorState.create({ doc }),
      storage,
    );
    expect(again.tabs.value.map((tab) => tab.title)).toEqual(["Draft console"]);
    expect(again.add().title).toBe("Query 3");
  });

  it("reports a failed save instead of claiming the SQL is safe", () => {
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
    } as unknown as Storage;
    const ws = useWorkspace((doc = "") => EditorState.create({ doc }), storage);
    ws.update(
      ws.activeTab.value.state.update({
        changes: { from: 0, insert: "SELECT 1" },
      }).state,
    );
    ws.persist();
    expect(ws.saveError.value).toMatch(/could not be saved/i);
  });
  it("edits a background tab with its own undo history and leaves the active tab intact", () => {
    const ws = make();
    const first = ws.activeId.value;
    ws.update(
      ws.activeTab.value.state.update({
        changes: { from: 0, insert: "unsaved SQL" },
      }).state,
    );
    const saved = ws.activeTab.value.state;
    const table = ws.add("SELECT * FROM orders LIMIT 500").id;
    ws.activate(first);
    ws.setText(table, "SELECT * FROM orders LIMIT 500 OFFSET 500");
    expect(ws.activeTab.value.state).toBe(saved);
    ws.activate(table);
    undo({
      state: ws.activeTab.value.state,
      dispatch: (tr) => ws.update(tr.state),
    });
    expect(ws.activeTab.value.state.doc.toString()).toBe(
      "SELECT * FROM orders LIMIT 500",
    );
    expect(
      undo({
        state: ws.activeTab.value.state,
        dispatch: (tr) => ws.update(tr.state),
      }),
    ).toBe(false);
    ws.close(table, true);
    ws.setText(table, "late background write");
    expect(ws.activeTab.value.state).toBe(saved);
    expect(ws.getState(table)).toBeUndefined();
  });
  it("updates cursor and dirty indicators without a separate refresh call", () => {
    const ws = make();
    expect(ws.cursor.value).toBe("Ln 1, Col 1");
    expect(ws.tabs.value[0].hasText).toBe(false);
    expect(ws.hasText.value).toBe(false);
    const state = ws.activeTab.value.state.update({
      changes: { from: 0, insert: "select\n1" },
      selection: { anchor: 8 },
    }).state;
    ws.update(state);
    expect(ws.activeTab.value.state).toBe(state);
    expect(isProxy(ws.activeTab.value.state)).toBe(false);
    expect(ws.cursor.value).toBe("Ln 2, Col 2");
    expect(ws.tabs.value[0].hasText).toBe(true);
    expect(ws.hasText.value).toBe(true);
  });

  it("keeps each tab's editor state and undo while closing only confirmed text", () => {
    const ws = make();
    const first = ws.activeId.value;
    ws.update(
      ws.activeTab.value.state.update({
        changes: { from: 0, insert: "select 1" },
      }).state,
    );
    const saved = ws.activeTab.value.state;
    const second = ws.add().id;
    expect(ws.activeId.value).toBe(second);
    expect(ws.tabs.value).toHaveLength(2);
    expect(ws.close(first)).toBe(true);
    expect(ws.restoreClosed()?.id).toBe(first);
    ws.activate(first);
    expect(ws.activeTab.value.state).toBe(saved);
    undo({
      state: ws.activeTab.value.state,
      dispatch: (tr) => ws.update(tr.state),
    });
    expect(ws.hasText.value).toBe(false);
    expect(ws.close(first)).toBe(true);
    expect(ws.activeId.value).toBe(second);
    ws.close(second);
    expect(ws.tabs.value).toHaveLength(1);
    expect(ws.activeId.value).not.toBe(second);
  });

  // Recall from query history opens a statement the user did not type. It must
  // never edit the document they are in the middle of writing.
  it("opens recalled text in a new tab and leaves the active document alone", () => {
    const ws = make();
    const first = ws.activeId.value;
    ws.update(
      ws.activeTab.value.state.update({
        changes: { from: 0, insert: "half-written query" },
      }).state,
    );

    const recalled = ws.add("SELECT * FROM ÄPFEL");
    expect(ws.activeId.value).toBe(recalled.id);
    expect(ws.activeTab.value.state.doc.toString()).toBe("SELECT * FROM ÄPFEL");
    expect(ws.tabs.value).toHaveLength(2);
    ws.activate(first);
    expect(ws.activeTab.value.state.doc.toString()).toBe("half-written query");
  });
  it("lists tabs by when they were last in front, for ⌘E", () => {
    const workspace = make();
    const first = workspace.activeId.value;
    const second = workspace.add().id;
    const third = workspace.add().id;
    expect(workspace.recent.value).toEqual([third, second, first]);
    workspace.activate(first);
    expect(workspace.recent.value).toEqual([first, third, second]);
    workspace.close(first);
    // Closing moves the front to the tab that took its place.
    expect(workspace.recent.value[0]).toBe(workspace.activeId.value);
    expect(workspace.recent.value).toHaveLength(2);
    expect(workspace.recent.value).not.toContain(first);
  });
});

describe("SQL draft autosave", () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function storage() {
    const values = new Map<string, string>();
    const writes: string[] = [];
    return {
      values,
      writes,
      api: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => {
          values.set(key, value);
          writes.push(value);
        },
      } as Storage,
    };
  }

  function append(ws: ReturnType<typeof useWorkspace>, text: string) {
    const state = ws.activeTab.value.state;
    ws.update(
      state.update({ changes: { from: state.doc.length, insert: text } }).state,
    );
  }

  it("coalesces edits and restores the latest draft after the idle interval", () => {
    vi.useFakeTimers();
    const saved = storage();
    const ws = useWorkspace(
      (doc = "") => EditorState.create({ doc }),
      saved.api,
    );
    append(ws, "SEL");
    vi.advanceTimersByTime(100);
    append(ws, "ECT ");
    vi.advanceTimersByTime(100);
    append(ws, "1;");
    expect(saved.writes).toHaveLength(0);
    vi.advanceTimersByTime(300);
    expect(saved.writes).toHaveLength(1);
    const reloaded = useWorkspace(
      (doc = "") => EditorState.create({ doc }),
      saved.api,
    );
    expect(reloaded.activeTab.value.state.doc.toString()).toBe("SELECT 1;");
  });

  it("saves during a continuous typing burst without waiting for inactivity", () => {
    vi.useFakeTimers();
    const saved = storage();
    const ws = useWorkspace(
      (doc = "") => EditorState.create({ doc }),
      saved.api,
    );
    for (let i = 0; i < 20; i++) {
      append(ws, "x");
      vi.advanceTimersByTime(100);
    }
    expect(saved.writes.length).toBeGreaterThan(0);
    expect(saved.writes.length).toBeLessThan(3);
    expect(saved.writes[0]).toContain('"doc":"x');
  });

  it("explicit persist flushes the pending draft and cancels the delayed write", () => {
    vi.useFakeTimers();
    const saved = storage();
    const ws = useWorkspace(
      (doc = "") => EditorState.create({ doc }),
      saved.api,
    );
    append(ws, "SELECT pending;");
    expect(saved.writes).toHaveLength(0);
    expect(ws.persist()).toBe(true);
    expect(saved.writes).toHaveLength(1);
    vi.advanceTimersByTime(2000);
    expect(saved.writes).toHaveLength(1);
    const restored = useWorkspace(
      (doc = "") => EditorState.create({ doc }),
      saved.api,
    );
    expect(restored.activeTab.value.state.doc.toString()).toBe(
      "SELECT pending;",
    );
  });

  it("flushes a draft on window blur and when the document becomes hidden", () => {
    vi.useFakeTimers();
    const saved = storage();
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: "visible",
    });
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    const scope = effectScope();
    const ws = scope.run(() =>
      useWorkspace((text = "") => EditorState.create({ doc: text }), saved.api),
    )!;
    append(ws, "SELECT 1;");
    expect(saved.writes).toHaveLength(0);
    win.dispatchEvent(new Event("blur"));
    expect(JSON.parse(saved.writes[0]).tabs[0].doc).toBe("SELECT 1;");
    append(ws, " SELECT 2;");
    expect(saved.writes).toHaveLength(1);
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(JSON.parse(saved.writes[1]).tabs[0].doc).toBe("SELECT 1; SELECT 2;");
    append(ws, " SELECT 3;");
    expect(saved.writes).toHaveLength(2);
    win.dispatchEvent(new Event("pagehide"));
    expect(JSON.parse(saved.writes[2]).tabs[0].doc).toBe(
      "SELECT 1; SELECT 2; SELECT 3;",
    );
    scope.stop();
    append(ws, " SELECT 4;");
    win.dispatchEvent(new Event("pagehide"));
    expect(saved.writes).toHaveLength(3);
  });

  it("does not retain browser event handlers when used outside a component scope", () => {
    vi.useFakeTimers();
    const saved = storage();
    const win = new EventTarget();
    vi.stubGlobal("window", win);
    const ws = useWorkspace(
      (doc = "") => EditorState.create({ doc }),
      saved.api,
    );
    append(ws, "SELECT draft;");
    win.dispatchEvent(new Event("pagehide"));
    expect(saved.writes).toHaveLength(0);
    vi.advanceTimersByTime(300);
    expect(JSON.parse(saved.writes[0]).tabs[0].doc).toBe("SELECT draft;");
  });

  it("keeps a failed flush visible until a later save succeeds", () => {
    vi.useFakeTimers();
    let blocked = true;
    const saved = storage();
    const api = {
      ...saved.api,
      setItem: (key: string, value: string) => {
        if (blocked) throw new Error("quota");
        saved.api.setItem(key, value);
      },
    } as Storage;
    const ws = useWorkspace((doc = "") => EditorState.create({ doc }), api);
    append(ws, "SELECT 1;");
    expect(ws.persist()).toBe(false);
    expect(ws.saveError.value).toMatch(/could not be saved/i);
    blocked = false;
    expect(ws.persist()).toBe(true);
    expect(ws.saveError.value).toBe("");
    expect(JSON.parse(saved.writes[0]).tabs[0].doc).toBe("SELECT 1;");
  });
});
