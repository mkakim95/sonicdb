import { describe, expect, it } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { undo, undoDepth } from "@codemirror/commands";
import {
  appearanceChange,
  createSqlState,
  editorAppearance,
  editorAppearanceFor,
  sqlLanguage,
  sqlLanguageFor,
  type EditorAppearance,
} from "../src/editor/config";

const light: EditorAppearance = {
  resolvedTheme: "light",
  fontSize: 16,
  lineWrapping: true,
};

/** A tab someone has typed in twice and selected part of. */
function typedState() {
  let state = createSqlState("select 1;");
  state = state.update({
    changes: { from: 9, insert: "\nselect 2;" },
    userEvent: "input.type",
  }).state;
  state = state.update({
    changes: { from: 0, insert: "-- x\n" },
    userEvent: "input.type",
  }).state;
  return state.update({ selection: EditorSelection.range(5, 11) }).state;
}

const wraps = (state: ReturnType<typeof createSqlState>) =>
  state.facet(EditorView.contentAttributes).some((attrs) =>
    // A computed source has no class of its own until a view exists.
    typeof attrs === "function"
      ? false
      : /\bcm-lineWrapping\b/.test(String(attrs.class ?? "")),
  );

describe("editor appearance", () => {
  it("is one extension per appearance, so an unchanged one is recognised", () => {
    expect(editorAppearanceFor(light)).toBe(editorAppearanceFor({ ...light }));
    expect(editorAppearanceFor(light)).not.toBe(
      editorAppearanceFor({ ...light, fontSize: 17 }),
    );
  });

  it("starts a new tab dark, unwrapped and in its own compartment", () => {
    const state = createSqlState("select 1;");
    expect(editorAppearance.get(state)).toBe(
      editorAppearanceFor({
        resolvedTheme: "dark",
        fontSize: 13,
        lineWrapping: false,
      }),
    );
    expect(state.facet(EditorView.darkTheme)).toBe(true);
    expect(wraps(state)).toBe(false);
  });

  it("can start a tab in the appearance already chosen", () => {
    const state = createSqlState("select 1;", light);
    expect(state.facet(EditorView.darkTheme)).toBe(false);
    expect(wraps(state)).toBe(true);
  });

  it("uses dark editor controls for Umber", () => {
    const state = createSqlState("select 1;", {
      resolvedTheme: "umber",
      fontSize: 13,
      lineWrapping: false,
    });
    expect(state.facet(EditorView.darkTheme)).toBe(true);
  });

  it("changes theme and wrapping without touching the text, selection or undo", () => {
    const before = typedState();
    const spec = appearanceChange(before, light)!;
    expect(spec).not.toBeNull();
    const transaction = before.update(spec);
    const after = transaction.state;
    expect(transaction.docChanged).toBe(false);
    expect(after.doc).toBe(before.doc);
    expect(after.selection.eq(before.selection)).toBe(true);
    expect(undoDepth(after)).toBe(undoDepth(before));
    expect(after.facet(EditorView.darkTheme)).toBe(false);
    expect(wraps(after)).toBe(true);

    // The typing is still what ⌘Z takes back, one step at a time.
    let undone = after;
    undo({
      state: undone,
      dispatch: (tr) => (undone = tr.state),
    });
    expect(undone.doc.toString()).toBe("select 1;\nselect 2;");
  });

  it("asks for nothing when the tab already looks right", () => {
    const state = typedState().update(
      appearanceChange(typedState(), light)!,
    ).state;
    expect(appearanceChange(state, { ...light })).toBeNull();
  });

  it("leaves the SQL language compartment alone", () => {
    let state = createSqlState("select 1;");
    const clickhouse = sqlLanguageFor("clickhouse", null);
    state = state.update({
      effects: sqlLanguage.reconfigure(clickhouse),
    }).state;
    state = state.update(appearanceChange(state, light)!).state;
    expect(sqlLanguage.get(state)).toBe(clickhouse);
    state = state.update({
      effects: sqlLanguage.reconfigure(sqlLanguageFor("postgresql", null)),
    }).state;
    expect(editorAppearance.get(state)).toBe(editorAppearanceFor(light));
  });
});
