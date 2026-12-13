import { describe, expect, it, vi } from "vitest";
import { CompletionContext } from "@codemirror/autocomplete";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import type { Engine } from "../src/connections/types";
import {
  analysisCounters,
  analyzeCompletion,
  lexicalContextAt,
  MAX_STATEMENT_LENGTH,
} from "../src/editor/completionContext";
import {
  analyzeCompletionAt,
  completionDocumentField,
  lexicalContextAtState,
} from "../src/editor/completionDocument";
import {
  dialectFor,
  inCommentOrLiteral,
  localCompletionSource,
} from "../src/editor/sqlDialects";

function state(doc: string) {
  return EditorState.create({ doc, extensions: completionDocumentField });
}

describe("versioned completion document", () => {
  it("uses known bounds to reject an oversized statement without copying it again", () => {
    const doc = `SELECT o. FROM orders o WHERE x IN (${"1,".repeat(MAX_STATEMENT_LENGTH)}1)`;
    const current = state(doc);
    analyzeCompletionAt(current, 9, "postgresql");
    const reads = vi.spyOn(current.doc, "sliceString");
    try {
      expect(
        analyzeCompletionAt(current, 9, "postgresql").context,
      ).toMatchObject({
        mode: "none",
        partial: true,
        statementFrom: 0,
        statementTo: doc.length,
      });
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
  });

  it("leaves lexical work out of the transaction and reads only up to local completion", () => {
    const prefix = "SELECT co;\n";
    const current = state(prefix + "SELECT /* note */ 1;\n".repeat(20_000));
    analyzeCompletionAt(current, current.doc.length, "postgresql");
    const change = current.update({ changes: { from: 0, insert: "/*" } });
    const doc = change.newDoc;
    const reads = vi.spyOn(doc, "sliceString");
    const copies = vi.spyOn(doc, "toString");
    try {
      const changed = change.state;
      expect(reads).not.toHaveBeenCalled();
      expect(copies).not.toHaveBeenCalled();

      const pos = prefix.indexOf(";") + 2;
      const complete = localCompletionSource("postgresql");
      expect(complete(new CompletionContext(changed, pos, true))).toBeNull();
      const calls = reads.mock.calls.length;
      expect(complete(new CompletionContext(changed, pos, true))).toBeNull();
      expect(reads).toHaveBeenCalledTimes(calls);
      expect(copies).not.toHaveBeenCalled();
      expect(
        reads.mock.calls.reduce(
          (sum, [from, to]) => sum + ((to ?? doc.length) - (from ?? 0)),
          0,
        ),
      ).toBeLessThan(1_000);
    } finally {
      reads.mockRestore();
      copies.mockRestore();
    }
  });

  it("continues beyond a reused prefix to suppress completion in an unread literal", () => {
    const initial = "SELECT 1;\nSELECT 2;\nSELECT 3;\nSELECT 'inside';";
    const current = state(initial);
    expect(
      lexicalContextAtState(current, initial.indexOf("3"), "postgresql"),
    ).toBeNull();
    const changed = current
      .update({ changes: { from: 7, to: 8, insert: "004" } })
      .state.update({ changes: { from: 0, insert: "-- notes\n" } }).state;
    const shift = changed.doc.length - current.doc.length;
    expect(
      lexicalContextAtState(
        changed,
        initial.indexOf("inside") + shift + 3,
        "postgresql",
      ),
    ).toBe("string");
  });

  it.each([
    ["postgresql", "'", "'", "String", false],
    ["postgresql", "E'", "\\'", "String", true],
    ["redshift", "'", "\\\\'", "String", false],
    ["clickhouse", "'", "\\''", "String", false],
    ["postgresql", "$tag$", "$tag$", "String", false],
    ["postgresql", "/*", "*/", "BlockComment", false],
  ] as const)(
    "%s reads the end of a large parsed %s token without copying its body",
    (engine, open, close, name, suppressed) => {
      const current = EditorState.create({
        doc: open + "literal content\n".repeat(12_000) + close,
        extensions: dialectFor(engine).language,
      });
      const pos = current.doc.length;
      expect(
        ensureSyntaxTree(current, pos, 1000)?.resolveInner(pos, -1).name,
      ).toBe(name);
      const reads = vi.spyOn(current.doc, "sliceString");
      try {
        expect(inCommentOrLiteral(current, pos, engine)).toBe(suppressed);
        expect(reads).not.toHaveBeenCalled();
      } finally {
        reads.mockRestore();
      }
    },
  );

  it("reads a newly unterminated statement in one pass to find its exact bounds", () => {
    const current = state("SELECT /* note */ 1;\n".repeat(20_000));
    analyzeCompletionAt(current, current.doc.length, "postgresql");
    const changed = current.update({
      changes: { from: 0, insert: "/*" },
    }).state;
    const reads = vi.spyOn(changed.doc, "sliceString");
    try {
      const pos = 12;
      expect(
        analyzeCompletionAt(changed, pos, "postgresql").context,
      ).toMatchObject({
        partial: true,
        statementFrom: 0,
        statementTo: changed.doc.length,
      });
      expect(
        reads.mock.calls.reduce(
          (sum, [from, to]) => sum + ((to ?? changed.doc.length) - (from ?? 0)),
          0,
        ),
      ).toBeLessThan(changed.doc.length + 1_000);
    } finally {
      reads.mockRestore();
    }
  });
  it("recognizes a closed dollar-quoted literal when its closing tag is after the cursor", () => {
    const doc = "SELECT $tag$ FROM orders $tag$;";
    const pos = doc.indexOf("orders") + 3;
    for (const engine of ["postgresql", "clickhouse"] as const) {
      expect(lexicalContextAt(doc, pos, engine)).toBe("string");
      expect(lexicalContextAtState(state(doc), pos, engine)).toBe("string");
    }
  });
  it("updates a small edit without copying or scanning the unchanged script", () => {
    const prefix = "SELECT 1;\n".repeat(20_000);
    const current = state(prefix + "SELECT o. FROM orders o;\n" + prefix);
    const pos = prefix.length + 9;
    analyzeCompletionAt(current, pos, "postgresql");
    const change = current.update({ changes: { from: pos, insert: "id" } });
    const doc = change.newDoc;
    const reads = vi.spyOn(doc, "sliceString");
    const copies = vi.spyOn(doc, "toString");
    try {
      const result = analyzeCompletionAt(change.state, pos + 2, "postgresql");
      expect(result.context).toMatchObject({
        qualifier: ["o"],
        prefix: "id",
        replaceFrom: pos,
        replaceTo: pos + 2,
      });
      expect(result.scope.bindings.map(({ name }) => name)).toEqual(["o"]);
      expect(copies).not.toHaveBeenCalled();
      expect(
        reads.mock.calls.reduce(
          (sum, [from, to]) => sum + ((to ?? doc.length) - (from ?? 0)),
          0,
        ),
      ).toBeLessThan(1_000);
    } finally {
      reads.mockRestore();
      copies.mockRestore();
    }
  });

  it("reuses unchanged active analysis after edits elsewhere and maps its offsets", () => {
    const current = state("SELECT 1;\nSELECT o. FROM orders o;");
    const pos = 19;
    analyzeCompletionAt(current, pos, "postgresql");
    analysisCounters.tokens = 0;
    const changed = current.update({
      changes: { from: 0, insert: "SELECT 2;\n" },
    }).state;
    expect(
      analyzeCompletionAt(changed, pos + 10, "postgresql").context,
    ).toMatchObject({ qualifier: ["o"], statementFrom: 19, replaceFrom: 29 });
    expect(analysisCounters.tokens).toBe(0);
    expect(
      analyzeCompletionAt(current, pos, "postgresql").context.replaceFrom,
    ).toBe(pos);
  });

  for (const engine of ["postgresql", "clickhouse"] as const) {
    it(`${engine}: preserves boundaries and lexical context across quote/comment edits and undo`, () => {
      let current = state(
        "SELECT 1;\nSELECT /* nested /* ; */ note */ 'x;y', $tag$a;b$tag$;\nSELECT o. FROM orders o;\nSELECT 4;",
      );
      function check(value: EditorState) {
        const doc = value.doc.toString();
        const pos = doc.indexOf("o. FROM") + 2;
        expect(analyzeCompletionAt(value, pos, engine)).toEqual(
          analyzeCompletion(doc, pos, engine),
        );
        for (let at = 0; at <= doc.length; at++)
          expect(
            lexicalContextAtState(value, at, engine),
            `cursor ${at} in ${doc}`,
          ).toBe(lexicalContextAt(doc, at, engine));
      }
      check(current);
      for (const change of [
        { from: 0, insert: "/*" },
        { from: 0, to: 2, insert: "-- ;\n" },
        { from: 0, to: 5, insert: "$new$" },
        { from: 0, to: 5, insert: "SELECT 'x';\n" },
        { from: 4, to: 8, insert: "// ' ;\n" },
      ]) {
        const previous = current;
        const transaction = current.update({ changes: change });
        current = transaction.state;
        check(current);
        check(previous);
        check(
          current.update({ changes: transaction.changes.invert(previous.doc) })
            .state,
        );
      }
    });
  }

  it("applies separated edits and keeps dialect-specific caches apart", () => {
    let current = state(
      "SELECT 1 // ; SELECT x;\nSELECT o. FROM orders o;\nSELECT 3;",
    );
    for (const engine of ["postgresql", "clickhouse"] as Engine[])
      analyzeCompletionAt(current, 32, engine);
    current = current.update({
      changes: [
        { from: 0, to: 6, insert: "SELECT /* ; */" },
        { from: 54, to: 55, insert: "'a;b'" },
      ],
    }).state;
    const doc = current.doc.toString();
    for (const engine of ["postgresql", "clickhouse"] as Engine[])
      for (let pos = 0; pos <= doc.length; pos++) {
        expect(analyzeCompletionAt(current, pos, engine)).toEqual(
          analyzeCompletion(doc, pos, engine),
        );
        expect(lexicalContextAtState(current, pos, engine)).toBe(
          lexicalContextAt(doc, pos, engine),
        );
      }
  });

  it("keeps cursor-aware unfinished identifier recovery across cached separators", () => {
    for (const active of [
      'SELECT o."Tot| FROM orders AS "o"; SELECT 2;',
      'SELECT o."Tot| FROM orders AS "o; SELECT 2;\nSELECT 3;',
      'SELECT o."Tot|; FROM orders o\nSELECT 3;',
      'SELECT "Order| from partner" FROM orders; SELECT 3;',
    ]) {
      const pos = active.indexOf("|");
      const doc = active.replace("|", "");
      const current = state("SELECT 1;\n" + doc);
      expect(analyzeCompletionAt(current, pos + 10, "postgresql")).toEqual(
        analyzeCompletion("SELECT 1;\n" + doc, pos + 10, "postgresql"),
      );
    }
  });

  it("matches a fresh analysis through successive delimiter and quote edits", () => {
    let current = state(
      "SELECT a. FROM alpha a;\nSELECT b. FROM beta b;\nSELECT 'text;value', $$body;body$$;\n",
    );
    let seed = 73;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % limit;
    };
    const edits = [
      "/*",
      "*/",
      "$$",
      "$tag$",
      "'",
      '"',
      "--",
      "\n",
      ";",
      "//",
      "#",
      "SELECT x FROM y",
    ];
    for (let iteration = 0; iteration < 80; iteration++) {
      const text = current.doc.toString();
      for (const engine of ["postgresql", "clickhouse"] as const)
        for (const pos of [0, text.length, random(text.length + 1)]) {
          expect(
            analyzeCompletionAt(current, pos, engine),
            `${iteration}: ${engine} at ${pos} in ${text}`,
          ).toEqual(analyzeCompletion(text, pos, engine));
          expect(
            lexicalContextAtState(current, pos, engine),
            `${iteration}: ${engine} at ${pos} in ${text}`,
          ).toBe(lexicalContextAt(text, pos, engine));
        }
      const from = random(text.length + 1);
      current = current.update({
        changes: {
          from,
          to: Math.min(text.length, from + random(4)),
          insert: edits[random(edits.length)],
        },
      }).state;
    }
  });
});

it("translates projection offsets after an astral character and a separator", () => {
  const doc = "SELECT '🚀'; SELECT t.* FROM things t";
  const pos = doc.indexOf("*") + 1;
  expect(analyzeCompletionAt(state(doc), pos, "postgresql").site).toMatchObject(
    { kind: "star", from: pos - 3, to: pos },
  );
});
