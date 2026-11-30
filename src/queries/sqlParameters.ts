import type { Engine } from "../connections/types";
import { scanSqlParameters } from "./statement";

interface SqlParameter {
  name: string;
  from: number;
  to: number;
}

export interface ParameterReplacement {
  from: number;
  to: number;
  length: number;
}
export interface ParameterizedSql {
  sql: string;
  replacements: ParameterReplacement[];
}

export interface ParameterValue {
  kind: "text" | "number" | "boolean" | "null";
  text: string;
}

export function sqlParameters(sql: string, engine: Engine): SqlParameter[] {
  const parameters: SqlParameter[] = [];
  scanSqlParameters(sql, engine, (from, to, name) =>
    parameters.push({ name, from, to }),
  );
  return parameters;
}

function literal(
  name: string,
  value: ParameterValue | undefined,
  engine: Engine,
) {
  if (!value) throw new Error(`Enter a value for ${name}.`);
  if (value.kind === "null") return "NULL";
  if (value.kind === "number") {
    const number = value.text.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(number))
      throw new Error(`Enter a valid number for ${name}.`);
    return number;
  }
  if (value.kind === "boolean") return value.text === "true" ? "TRUE" : "FALSE";
  if (value.text.includes("\0"))
    throw new Error(`Remove the NUL character from ${name}.`);
  const bytes = new TextEncoder().encode(value.text);
  if (!bytes.length) return "''";
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  if (engine === "postgresql")
    return `E'${hex.map((byte) => `\\x${byte}`).join("")}'`;
  if (engine === "redshift")
    return `FROM_VARBYTE(FROM_HEX('${hex.join("")}'), 'utf8')`;
  return `unhex('${hex.join("")}')`;
}

export function bindSqlParameters(
  sql: string,
  parameters: SqlParameter[],
  values: Record<string, ParameterValue>,
  engine: Engine,
) {
  const literals = new Map<string, string>();
  const replacements: ParameterReplacement[] = [];
  const parts: string[] = [];
  let offset = 0;
  let length = sql.length;
  for (const parameter of parameters) {
    if (!literals.has(parameter.name))
      literals.set(
        parameter.name,
        literal(parameter.name, values[parameter.name], engine),
      );
    const rendered = `(${literals.get(parameter.name)})`;
    length += rendered.length - parameter.name.length;
    if (length > 1024 * 1024)
      throw new Error("The query with parameter values must fit within 1 MiB.");
    parts.push(sql.slice(offset, parameter.from), rendered);
    replacements.push({
      from: parameter.from,
      to: parameter.to,
      length: rendered.length,
    });
    offset = parameter.to;
  }
  parts.push(sql.slice(offset));
  const rendered = parts.join("");
  if (new TextEncoder().encode(rendered).length > 1024 * 1024)
    throw new Error("The query with parameter values must fit within 1 MiB.");
  return { sql: rendered, replacements } satisfies ParameterizedSql;
}
