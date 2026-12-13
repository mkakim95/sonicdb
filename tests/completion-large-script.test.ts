import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import {
  CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import {
  analysisCounters,
  analyzeCompletion,
  MAX_STATEMENT_LENGTH,
} from "../src/editor/completionContext";
import { sqlLanguageFor } from "../src/editor/config";
import { CompletionCatalog } from "../src/metadata/completionCatalog";
import { databaseId, namespaceId, relationId } from "../src/metadata/tree";

/**
 * A small statement in a long script: only it is tokenized, the catalog is
 * read once however often the editor asks, and an oversized active
 * statement falls back at once. Counted, never timed.
 */
const filler =
  "SELECT o.id, u.name, 'it''s; FROM orders x' FROM orders o JOIN users u ON o.user_id = u.id -- ; note\n;\n";
const script = (statements: number, active: string) =>
  filler.repeat(statements / 2) +
  active +
  ";\n" +
  filler.repeat(statements / 2);

describe("a long script", () => {
  it("reuses the document boundaries and active analysis on repeated completion requests", async () => {
    const doc = script(10_000, "SELECT co FROM orders o");
    const pos = doc.indexOf("SELECT co FROM") + "SELECT co".length;
    const state = EditorState.create({
      doc,
      extensions: sqlLanguageFor("postgresql", async () => null),
    });
    const sources = state.languageDataAt<
      (
        context: CompletionContext,
      ) => CompletionResult | null | Promise<CompletionResult | null>
    >("autocomplete", pos);
    for (const source of sources)
      await source(new CompletionContext(state, pos, true));
    const serialize = vi.spyOn(state.doc, "toString");
    analysisCounters.tokens = 0;
    try {
      for (let i = 0; i < 5; i++)
        for (const source of sources)
          await source(new CompletionContext(state, pos, true));
      expect(serialize).not.toHaveBeenCalled();
      expect(analysisCounters.tokens).toBe(0);
    } finally {
      serialize.mockRestore();
    }
  });

  it("tokenizes only the statement at the cursor", () => {
    const doc = script(20_000, "SELECT o. FROM orders o");
    expect(doc.length).toBeGreaterThan(1_500_000);
    const pos = doc.indexOf("SELECT o. FROM") + "SELECT o.".length;
    analysisCounters.tokens = 0;
    const { context, scope } = analyzeCompletion(doc, pos, "postgresql");
    expect(context).toMatchObject({ mode: "expression", qualifier: ["o"] });
    expect(scope.bindings.map(({ name }) => name)).toEqual(["o"]);
    expect(analysisCounters.tokens).toBeLessThan(10);
  });

  it("falls back without tokenizing an active statement over the limit", () => {
    const active = `SELECT o. FROM orders o WHERE x IN (${"1, ".repeat(
      MAX_STATEMENT_LENGTH / 3,
    )}1)`;
    const doc = script(2_000, active);
    const pos = doc.indexOf("SELECT o. FROM") + "SELECT o.".length;
    analysisCounters.tokens = 0;
    expect(analyzeCompletion(doc, pos, "postgresql").context).toMatchObject({
      mode: "none",
      partial: true,
    });
    expect(analysisCounters.tokens).toBe(0);
  });

  it("reads the catalog once for repeated completions anywhere in it", async () => {
    const asked: (string | null)[] = [];
    const listings: Record<string, { kind: string; name: string }[]> = {
      [databaseId("shop")]: [{ kind: "namespace", name: "public" }],
      [namespaceId("shop", "public")]: [{ kind: "table", name: "orders" }],
      [relationId("shop", "public", "orders")]: [
        { kind: "column", name: "id" },
        { kind: "column", name: "total" },
      ],
    };
    const api = {
      async searchPath() {
        return ["public"];
      },
      async children(_profile: string, parent: string | null) {
        asked.push(parent);
        return {
          nodes: (listings[parent ?? ""] ?? []).map((node) => ({
            ...node,
            id: node.name,
            detail: "",
            expandable: true,
          })) as never,
          truncated: false,
          source: "server" as const,
          loadedAtMs: 0,
          warning: null,
        };
      },
    };
    const config = new CompletionCatalog(api).config(
      { id: "p", engine: "postgresql", targetKey: "r" },
      "shop",
      null,
    );
    const doc = script(10_000, "SELECT o. FROM orders o");
    const state = EditorState.create({
      doc,
      extensions: sqlLanguageFor("postgresql", async () => config),
    });
    const pos = doc.indexOf("SELECT o. FROM") + "SELECT o.".length;
    const [, source] = state.languageDataAt<
      (context: CompletionContext) => Promise<CompletionResult | null>
    >("autocomplete", pos);
    for (let i = 0; i < 5; i++) {
      const result = await source(new CompletionContext(state, pos, i > 2));
      expect(result?.options.map((option) => option.label)).toEqual([
        "id",
        "total",
      ]);
    }
    expect(asked).toEqual([
      databaseId("shop"),
      namespaceId("shop", "public"),
      relationId("shop", "public", "orders"),
    ]);
  });
});

import { captureEdit } from "../src/editor/config";
import type { EditorView } from "@codemirror/view";
it("drops delayed edits on a changed loader, cursor, document, owner or unmount", () => {
  const view = {
    state: EditorState.create({ doc: "SELECT *" }),
    dom: { isConnected: true },
  };
  let loader = async () => null;
  let id = "a";
  const capture = () =>
    captureEdit(
      view as unknown as EditorView,
      () => id,
      () => loader,
    );
  let valid = capture();
  expect(valid()).toBe(true);
  loader = async () => null;
  expect(valid()).toBe(false);
  valid = capture();
  id = "b";
  expect(valid()).toBe(false);
  valid = capture();
  view.state = view.state.update({ selection: { anchor: 1 } }).state;
  expect(valid()).toBe(false);
  valid = capture();
  view.state = view.state.update({ changes: { from: 7, insert: "a." } }).state;
  expect(valid()).toBe(false);
  valid = capture();
  view.dom.isConnected = false;
  expect(valid()).toBe(false);
});
