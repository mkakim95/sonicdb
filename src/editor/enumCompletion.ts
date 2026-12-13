import type { Completion } from "@codemirror/autocomplete";
import type { CatalogRequest } from "../metadata/completionCatalog";
import { sqlValue } from "../queries/gridCopy";
import type { ProductivitySite } from "./productivityContext";

export function enumLiteral(label: string): string {
  return sqlValue(
    { data: label, isNull: false, encoding: "utf8" },
    "postgresql",
    "text",
  );
}

function escapeControl(c: string) {
  const escaped = JSON.stringify(c).slice(1, -1);
  return escaped === c
    ? "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")
    : escaped;
}

export async function enumOptions(
  site: Extract<ProductivitySite, { kind: "value" }>,
  catalog: CatalogRequest,
  prefix: string,
  apply: (text: string) => Completion["apply"],
): Promise<Completion[]> {
  if (!catalog.enumLabels || catalog.reasons.size) return [];
  const relation = await catalog.resolve(site.binding.parts);
  if (!relation || catalog.reasons.size) return [];
  const columns = await catalog.columns(relation);
  if (catalog.reasons.size || !columns?.some((c) => c.name === site.column))
    return [];
  const labels = await catalog.enumLabels(relation, site.column);
  if (!labels || [...catalog.reasons].some((reason) => reason !== "truncated"))
    return [];
  const matches = labels.filter((label) =>
    label.toLowerCase().startsWith(prefix.toLowerCase()),
  );
  const display = matches.map(
    (label) =>
      label.replace(/[\p{Cc}\u2028\u2029]/gu, escapeControl) || "(empty)",
  );
  return matches.map((label, index) => {
    const literal = enumLiteral(label);
    const name = display[index];
    const ambiguous = display.indexOf(name) !== display.lastIndexOf(name);
    return {
      // Equal match scores let the boosts preserve catalog order even
      // when case-sensitive fuzzy ranking would favor a later label.
      label: prefix || name,
      displayLabel: name,
      type: "enum",
      detail: ambiguous
        ? literal.replace(/[\p{Cc}\u2028\u2029]/gu, escapeControl)
        : "enum · " + site.column,
      boost: 99 - index,
      apply: apply(literal),
    };
  });
}
