import type { Completion } from "@codemirror/autocomplete";
import type { Engine } from "../connections/types";
import {
  MAX_REFERENCED_RELATIONS,
  type CatalogRequest,
  type RelationHint,
} from "../metadata/completionCatalog";
import { relationId } from "../metadata/tree";
import { edgeVisible, renderOn } from "../queries/joinSql";
import type { ProductivitySite } from "./productivityContext";

export async function joinOptions(
  engine: Engine,
  site: Extract<ProductivitySite, { kind: "join" }>,
  catalog: CatalogRequest,
): Promise<Completion[]> {
  const { database } = catalog;
  if (
    engine === "clickhouse" ||
    !database ||
    !catalog.relationships ||
    catalog.reasons.size ||
    site.left.length >= MAX_REFERENCED_RELATIONS
  )
    return [];
  const right = await catalog.resolve(site.right.parts);
  if (!right || right.kind !== "table" || catalog.reasons.size) return [];
  const id = (r: RelationHint) => relationId(database, r.namespace, r.name);
  const edges = await catalog.relationships(right);
  if (!edges || catalog.reasons.size) return [];
  const fallback = catalog.missingIncoming?.(right);
  const choices: Completion[] = [];
  const rightId = id(right);
  for (const binding of site.left) {
    if (catalog.reasons.size) return [];
    const left = await catalog.resolve(binding.parts);
    if (!left || left.kind !== "table") continue;
    const leftId = id(left);
    // When the reverse listing was capped, use the left table's actual
    // declarations instead of mixing them with a partial mirror.
    const forward =
      fallback && leftId !== rightId
        ? await catalog.relationships(left)
        : edges;
    const matching =
      leftId === rightId
        ? edges.filter((e) => e.source === leftId && e.target === rightId)
        : [
            ...(forward ?? []).filter(
              (e) => e.source === leftId && e.target === rightId,
            ),
            ...edges.filter((e) => e.source === rightId && e.target === leftId),
          ];
    if (!matching.length) continue;
    const [leftColumns, rightColumns] = await Promise.all([
      catalog.columns(left),
      catalog.columns(right),
    ]);
    if (!leftColumns || !rightColumns) continue;
    const leftNames = leftColumns.map((c) => c.name),
      rightNames = rightColumns.map((c) => c.name);
    for (const edge of matching) {
      for (const reverse of [false, true]) {
        if (
          edge.source !== (reverse ? rightId : leftId) ||
          edge.target !== (reverse ? leftId : rightId)
        )
          continue;
        const [source, target] = reverse
          ? [rightNames, leftNames]
          : [leftNames, rightNames];
        const [from, to] = reverse
          ? [site.right.name, binding.name]
          : [binding.name, site.right.name];
        if (!edgeVisible(edge, source, target)) continue;
        const label = renderOn(engine, edge, from, to);
        if (label)
          choices.push({
            label,
            type: "property",
            boost: 10,
            detail:
              edge.name +
              " · " +
              from +
              " → " +
              to +
              (engine === "redshift" ? " · informational" : ""),
          });
      }
    }
  }
  return catalog.reasons.size ? [] : choices;
}
