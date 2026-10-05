import { describe, expect, it } from "vitest";
import {
  isDataRelation,
  relationHintKind,
} from "../src/metadata/objectActions";
import type { MetadataKind } from "../src/metadata/types";

describe("relation kinds", () => {
  it("opens data only for relations, including materialized and foreign tables", () => {
    const opens: MetadataKind[] = [
      "table",
      "view",
      "materializedView",
      "foreignTable",
    ];
    for (const kind of opens) expect(isDataRelation(kind)).toBe(true);
    const others: MetadataKind[] = [
      "database",
      "namespace",
      "column",
      "group",
      "key",
      "foreignKey",
      "index",
      "function",
      "procedure",
      "sequence",
      "enum",
      "domain",
      "compositeType",
      "rangeType",
      "trigger",
      "constraint",
      "extension",
      "role",
      "user",
      "dictionary",
    ];
    for (const kind of others) expect(isDataRelation(kind)).toBe(false);
  });

  it("keeps the completion and edit eligibility the old kinds had", () => {
    // A materialized view was listed as a view and a foreign table as a table.
    expect(relationHintKind("materializedView")).toBe("view");
    expect(relationHintKind("foreignTable")).toBe("table");
    expect(relationHintKind("table")).toBe("table");
    expect(relationHintKind("view")).toBe("view");
    expect(relationHintKind("function")).toBeNull();
  });
});
