import { describe, expect, it } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import { history, undo, undoDepth } from "@codemirror/commands";
import { Workspace } from "../src/editor/workspace";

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
  it("does not discard nonempty text without explicit confirmation", () => {
    const ws = make();
    const id = ws.active.id;
    ws.update(
      ws.active.state.update({ changes: { from: 0, insert: " " } }).state,
    );
    expect(ws.hasText).toBe(true);
    expect(ws.close(id)).toBe(false);
    expect(ws.active.id).toBe(id);
    expect(ws.close(id, true)).toBe(true);
    expect(ws.hasText).toBe(false);
    expect(ws.tabs.some((tab) => tab.id === id)).toBe(false);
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
});
