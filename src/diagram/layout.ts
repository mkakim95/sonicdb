import type { Diagram, DiagramRelationship, DiagramTable } from "./model";

export const CARD_WIDTH = 312;
export const HEADER_HEIGHT = 50;
export const ROW_HEIGHT = 21;
const MARGIN = 36;
const COLUMN_GAP = 86;
const ROW_GAP = 65;

export interface PlacedTable {
  table: DiagramTable;
  x: number;
  y: number;
  height: number;
  row: number;
  column: number;
  offsets: Map<string, number>;
}

export interface PlacedRelationship {
  relationship: DiagramRelationship;
  path: string;
}

function route(
  source: PlacedTable,
  target: PlacedTable,
  relationship: DiagramRelationship,
  index: number,
) {
  const first = relationship.pairs[0]!;
  const y1 = source.y + (source.offsets.get(first.source) ?? HEADER_HEIGHT / 2);
  const y2 = target.y + (target.offsets.get(first.target) ?? HEADER_HEIGHT / 2);
  const lane = 12 + (index % 6) * 4;
  const x = source.x + CARD_WIDTH;
  if (source === target) {
    const x2 = source.x;
    const top = source.y - lane;
    return `M ${x} ${y1} H ${x + lane} V ${top} H ${x2 - lane} V ${y2} H ${x2}`;
  }
  const right = target.column > source.column;
  const sx = right || target.column === source.column ? x : source.x;
  const tx = right ? target.x : target.x + CARD_WIDTH;
  const start = sx + (sx === x ? lane : -lane);
  const end = tx + (right ? -lane : lane);
  if (
    source.row === target.row &&
    Math.abs(source.column - target.column) === 1
  )
    return `M ${sx} ${y1} H ${start} V ${y2} H ${tx}`;
  if (source.column === target.column)
    return `M ${sx} ${y1} H ${start} V ${y2} H ${tx}`;

  const aisle = target.y - lane;
  return `M ${sx} ${y1} H ${start} V ${aisle} H ${end} V ${y2} H ${tx}`;
}

export function layoutDiagram(diagram: Diagram) {
  const tables: PlacedTable[] = [];
  const byId = new Map<string, PlacedTable>();
  const columns = Math.min(
    16,
    Math.max(1, Math.ceil(Math.sqrt(diagram.tables.length))),
  );
  let y = MARGIN;
  for (let start = 0; start < diagram.tables.length; start += columns) {
    let rowHeight = 0;
    diagram.tables.slice(start, start + columns).forEach((table, column) => {
      const height =
        HEADER_HEIGHT + ROW_HEIGHT * Math.max(1, table.columns.length) + 8;
      const offsets = new Map(
        table.columns.map((field, index) => [
          field.name,
          HEADER_HEIGHT + ROW_HEIGHT * (index + 0.5),
        ]),
      );
      const position = {
        table,
        x: MARGIN + column * (CARD_WIDTH + COLUMN_GAP),
        y,
        height,
        row: start / columns,
        column,
        offsets,
      };
      tables.push(position);
      byId.set(table.id, position);
      rowHeight = Math.max(rowHeight, height);
    });
    y += rowHeight + ROW_GAP;
  }
  const relationships = diagram.relationships.flatMap((relationship, index) => {
    const source = byId.get(relationship.source);
    const target = byId.get(relationship.target);
    return source && target
      ? [{ relationship, path: route(source, target, relationship, index) }]
      : [];
  });
  return {
    tables,
    byId,
    relationships,
    width: 2 * MARGIN + CARD_WIDTH * columns + COLUMN_GAP * (columns - 1),
    height: Math.max(2 * MARGIN, y - ROW_GAP + MARGIN),
  };
}

export type DiagramLayout = ReturnType<typeof layoutDiagram>;
