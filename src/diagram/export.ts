import { invokeCommand } from "../ipc/commands";
import {
  qualifiedTable,
  type Diagram,
  type DiagramRelationship,
  type DiagramTable,
} from "./model";

export type DiagramFormat = "png" | "svg" | "mmd" | "puml";

const linesafe = (value: string) =>
  value.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ");
const mermaidLabel = (value: string) =>
  linesafe(value)
    .replace(/["%\\<>#]/g, (character) => `#${character.charCodeAt(0)};`)
    .replace(/(direction) (?=TB|BT|RL|LR)/gi, "$1#32;");
const umlLabel = (value: string) =>
  Array.from(value, (character) =>
    /[\p{L}\p{N} ._,-]/u.test(character)
      ? character
      : `<U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`,
  ).join("");
const token = (value: string, fallback: string) => {
  const cleaned = value.replace(/[^\p{L}\p{N}_()[\]-]+/gu, "_");
  return /^\p{L}/u.test(cleaned) && !/^(PK|FK|UK)\b/i.test(cleaned)
    ? cleaned
    : fallback;
};
export const relationshipLabel = (relationship: DiagramRelationship) =>
  relationship.pairs
    .map(({ source, target }) => `${source} → ${target}`)
    .join(", ");

function cardinality(source: DiagramTable, relationship: DiagramRelationship) {
  const names = new Set(relationship.pairs.map((pair) => pair.source));
  const unique = source.keys.some(
    (key) =>
      key.columns.length > 0 &&
      key.columns.every((column) => names.has(column)),
  );
  const required = relationship.pairs.every(
    (pair) =>
      source.columns.find((column) => column.name === pair.source)?.notNull,
  );
  return { left: unique ? "|o" : "}o", right: required ? "||" : "o|" };
}

export function exportDiagramText(
  diagram: Diagram,
  format: "mmd" | "puml",
): string {
  const mermaid = format === "mmd";
  const idOf = new Map(
    diagram.tables.map((table, index) => [
      table.id,
      { table, id: `table_${index + 1}` },
    ]),
  );
  const lines = [
    mermaid ? "erDiagram" : "@startuml",
    mermaid ? "    direction LR" : "left to right direction",
  ];
  for (const { table, id } of idOf.values()) {
    for (const key of table.keys) {
      const kind = key.kind === "primary" ? "PK" : "UK";
      const description = `${key.name} (${key.columns.join(", ")})`;
      lines.push(
        `${mermaid ? "    %%" : "'"} ${id} ${kind} ${mermaid ? mermaidLabel(description) : linesafe(description)}`,
      );
    }
    if (mermaid) {
      const entity = `    ${id}["${mermaidLabel(qualifiedTable(table))}"]`;
      if (!table.columns.length) {
        lines.push(entity);
        continue;
      }
      lines.push(`${entity} {`);
      const names = new Set<string>();
      table.columns.forEach((column, index) => {
        const type = token(column.type, "type");
        const normalized = token(column.name, `column_${index + 1}`);
        let name = normalized;
        for (let suffix = 2; names.has(name); suffix++)
          name = `${normalized}_${suffix}`;
        names.add(name);
        const keys = column.keys.length ? ` ${column.keys.join(", ")}` : "";
        const description =
          name !== column.name || type !== column.type
            ? ` "${mermaidLabel(`${column.name}: ${column.type}`)}"`
            : "";
        lines.push(`        ${type} ${name}${keys}${description}`);
      });
      lines.push("    }");
    } else {
      lines.push(`entity "${umlLabel(qualifiedTable(table))}" as ${id} {`);
      for (const column of table.columns) {
        const keys = column.keys.length ? ` <<${column.keys.join(", ")}>>` : "";
        lines.push(
          `    ${umlLabel(column.name)} : ${umlLabel(column.type)}${keys}`,
        );
      }
      lines.push("}");
    }
  }
  for (const link of diagram.relationships) {
    const source = idOf.get(link.source);
    const target = idOf.get(link.target);
    if (!source || !target) continue;
    const { left, right } = cardinality(source.table, link);
    const label = `${link.name} (${relationshipLabel(link)})`;
    lines.push(
      mermaid
        ? `    ${source.id} ${left}..${right} ${target.id} : "${mermaidLabel(label)}"`
        : `${source.id} ${left}..${right} ${target.id} : ${umlLabel(label)}`,
    );
  }
  if (!mermaid) lines.push("@enduml");
  return lines.join("\n") + "\n";
}

export function exportDiagramSvg(
  svg: SVGSVGElement,
  width: number,
  height: number,
): string {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));
  clone.setAttribute("viewBox", `0 0 ${width} ${height}`);
  clone.querySelector("[data-viewport]")?.removeAttribute("transform");
  clone
    .querySelectorAll("[data-interaction]")
    .forEach((element) => element.remove());
  const style = getComputedStyle(svg);
  for (const shape of clone.querySelectorAll("[fill], [stroke], [tabindex]")) {
    for (const attribute of ["fill", "stroke"]) {
      const value = /^var\((--[\w-]+)\)$/.exec(
        shape.getAttribute(attribute) ?? "",
      );
      if (value)
        shape.setAttribute(attribute, style.getPropertyValue(value[1]!).trim());
    }
    shape.removeAttribute("tabindex");
    shape.removeAttribute("role");
    shape.removeAttribute("aria-pressed");
  }
  return new XMLSerializer()
    .serializeToString(clone)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "�");
}

async function png(svg: string, width: number, height: number): Promise<Blob> {
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  const scale = Math.min(
    2,
    8192 / width,
    8192 / height,
    Math.sqrt(10_000_000 / (width * height)),
  );
  canvas.width = Math.max(1, Math.floor(width * scale));
  canvas.height = Math.max(1, Math.floor(height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not create the diagram image.");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (file) =>
        file
          ? resolve(file)
          : reject(new Error("Could not encode the diagram image.")),
      "image/png",
    ),
  );
}

export async function saveDiagram(
  format: DiagramFormat,
  schema: string,
  diagram: Diagram,
  svg: SVGSVGElement,
  width: number,
  height: number,
) {
  let contents: Uint8Array;
  if (format === "mmd" || format === "puml") {
    contents = new TextEncoder().encode(exportDiagramText(diagram, format));
  } else {
    const document = exportDiagramSvg(svg, width, height);
    contents =
      format === "svg"
        ? new TextEncoder().encode(document)
        : new Uint8Array(
            await (await png(document, width, height)).arrayBuffer(),
          );
  }
  return invokeCommand("export_er_diagram", {
    format,
    schema,
    contents: Array.from(contents),
  });
}
