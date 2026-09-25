import { describe, expect, it } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import { history, undo, undoDepth } from "@codemirror/commands";
import { Workspace, parseWorkspace } from "../src/editor/workspace";

const make = () =>
  new Workspace(() =>
    EditorState.create({
      extensions: [history(), EditorState.allowMultipleSelections.of(true)],
    }),
  );

describe("SQL workspace", () => {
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
});
