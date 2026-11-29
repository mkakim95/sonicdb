import type { Engine } from "../connections/types";
import { parseRelationId } from "../metadata/tableData";
import { SEPARATOR } from "../metadata/tree";
import type { MetadataNode } from "../metadata/types";
import type { DesignerMode } from "./useTableDesigner";

export const DESIGN_NEW = "design:new";
export const DESIGN_MODIFY = "design:modify";
export const DESIGN_ADD_INDEX = "design:add-index";
export const DESIGN_ADD_COLUMN = "design:add-column";

/** The dialog a menu choice opens, or null when the node cannot have it. */
export function designerMode(
  engine: Engine,
  node: MetadataNode,
  menuId: string,
  parent?: MetadataNode,
): DesignerMode | null {
  if (engine === "redshift") return null;
  if (menuId === "design:edit-column" || menuId === "design:drop-column") {
    const parentId = columnTableId(node);
    if (
      !parentId ||
      parent?.id !== parentId ||
      !parent.capabilities?.designTable
    )
      return null;
    const mode = designerMode(engine, parent, DESIGN_MODIFY);
    return mode && mode.kind !== "create"
      ? {
          ...mode,
          kind: menuId === "design:drop-column" ? "dropColumn" : "editColumn",
          column: node.id.split(SEPARATOR).slice(-1)[0]!,
        }
      : null;
  }
  const [tag, ...parts] = node.id.split(SEPARATOR);
  if (menuId === DESIGN_NEW) {
    if (engine === "postgresql" && tag === "n" && parts.length === 2)
      return { kind: "create", database: parts[0]!, namespace: parts[1]! };
    if (engine === "clickhouse" && tag === "d" && parts.length === 1)
      return { kind: "create", database: parts[0]!, namespace: parts[0]! };
    return null;
  }
  if (
    (menuId !== DESIGN_MODIFY &&
      menuId !== DESIGN_ADD_COLUMN &&
      menuId !== DESIGN_ADD_INDEX) ||
    !node.capabilities?.designTable
  )
    return null;
  const relation = parseRelationId(node.id);
  if (!relation) return null;
  return {
    kind:
      menuId === DESIGN_ADD_INDEX
        ? "addIndex"
        : menuId === DESIGN_ADD_COLUMN
          ? "addColumn"
          : "modify",
    nodeId: node.id,
    database: relation.database ?? relation.namespace,
    namespace: relation.namespace,
    name: relation.relation,
  };
}

/** Resolve the table encoded in a column ID without trusting its display name. */
export function columnTableId(node: MetadataNode): string | null {
  const [tag, ...parts] = node.id.split(SEPARATOR);
  if (
    node.kind !== "column" ||
    tag !== "c" ||
    ![3, 4].includes(parts.length) ||
    parts.some((part) => !part)
  )
    return null;
  return ["t", ...parts.slice(0, -1)].join(SEPARATOR);
}
