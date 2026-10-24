import type { Engine } from "../connections/types";
import { parseRelationId } from "../metadata/tableData";
import { SEPARATOR } from "../metadata/tree";
import type { MetadataNode } from "../metadata/types";
import type { DesignerMode } from "./useTableDesigner";

export const DESIGN_NEW = "design:new";
export const DESIGN_MODIFY = "design:modify";
export const DESIGN_ADD_COLUMN = "design:add-column";

/** The dialog a menu choice opens, or null when the node cannot have it. */
export function designerMode(
  engine: Engine,
  node: MetadataNode,
  menuId: string,
): DesignerMode | null {
  const [tag, ...parts] = node.id.split(SEPARATOR);
  if (menuId === DESIGN_NEW) {
    if (engine === "postgresql" && tag === "n" && parts.length === 2)
      return { kind: "create", database: parts[0]!, namespace: parts[1]! };
    if (engine === "clickhouse" && tag === "d" && parts.length === 1)
      return { kind: "create", database: parts[0]!, namespace: parts[0]! };
    return null;
  }
  if (
    (menuId !== DESIGN_MODIFY && menuId !== DESIGN_ADD_COLUMN) ||
    !node.capabilities?.designTable
  )
    return null;
  const relation = parseRelationId(node.id);
  if (!relation) return null;
  return {
    kind: menuId === DESIGN_ADD_COLUMN ? "addColumn" : "modify",
    nodeId: node.id,
    database: relation.database ?? relation.namespace,
    namespace: relation.namespace,
    name: relation.relation,
  };
}
