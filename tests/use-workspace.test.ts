import { describe, expect, it } from "vitest";
import { isProxy } from "vue";
import { EditorState } from "@codemirror/state";
import { history, undo } from "@codemirror/commands";
import { useWorkspace } from "../src/editor/useWorkspace";

const make = () =>
  useWorkspace((doc = "") =>
    EditorState.create({ doc, extensions: [history()] }),
  );

describe("workspace presentation state", () => {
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
    expect(ws.close(first)).toBe(false);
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
});
