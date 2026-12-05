import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { captureExecution, positionInEditor } from "../src/queries/errors";
describe("database error positions", () => {
  it("maps one-based Unicode positions plus a nonzero selection offset to UTF-16", () => {
    const state = EditorState.create({
      doc: "-- prefix\nSELECT '🙂Ж', nope",
      selection: { anchor: 10, head: 28 },
    });
    const origin = captureExecution(state);
    const position =
      Array.from(origin.sql.slice(0, origin.sql.indexOf("nope"))).length + 1;
    expect(positionInEditor(origin, state.doc, position)).toEqual({
      from: state.doc.toString().indexOf("nope"),
      to: state.doc.toString().indexOf("nope") + 4,
    });
  });
  it("rejects stale documents, invalid positions, and internal-query positions without external coordinates", () => {
    const state = EditorState.create({ doc: "select 🙂" });
    const origin = captureExecution(state);
    expect(
      positionInEditor(
        origin,
        state.update({ changes: { from: 0, insert: " " } }).state.doc,
        1,
      ),
    ).toBeNull();
    for (const pos of [null, 0, -1, 999, 1.5])
      expect(positionInEditor(origin, state.doc, pos)).toBeNull();
    expect(positionInEditor(origin, state.doc, 8)).toEqual({ from: 7, to: 9 });
    expect(positionInEditor(origin, state.doc, 9)).toEqual({ from: 9, to: 9 });
  });

  it.each(["12.34", ">=", "::", "'first\nsecond'"])(
    "selects the whole SQL token %s in an EXPLAIN error",
    (token) => {
      const doc = `SELECT ${token}`;
      const state = EditorState.create({ doc });
      const origin = { ...captureExecution(state), explain: true };
      expect(
        positionInEditor(origin, state.doc, token.includes("\n") ? 23 : 17),
      ).toEqual({ from: 7, to: doc.length });
    },
  );
});
