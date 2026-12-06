import { invokeCommand as invoke } from "../ipc/commands";

export interface PostgresPlanNode {
  path: string;
  depth: number;
  label: string;
  totalMs: number;
  ownMs: number;
  hasTiming: boolean;
  percent: number | null;
  estimatedRows: number | null;
  skewed: boolean;
  conditions: [string, string][];
  tempReadBlocks: number | null;
  tempWrittenBlocks: number | null;
  rows: number | null;
  loops: number | null;
  sharedHitBlocks: number | null;
  sharedReadBlocks: number | null;
  additionalBufferBlocks: [label: string, value: number][];
}

export interface PostgresPlan {
  raw: unknown;
  nodes: PostgresPlanNode[];
  slowestPath: string | null;
  planningMs: number | null;
  executionMs: number | null;
}

export const postgresAnalysisApi = {
  run: (tabId: string, queryId: string) =>
    invoke("analyze_postgres_query", { tabId, queryId }),
};

const millisFormatter = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 2,
});

export function formatMillis(value: number): string {
  return `${millisFormatter.format(value)} ms`;
}

const additionalBufferFields = [
  ["Shared Dirtied Blocks", "Shared dirtied blocks"],
  ["Shared Written Blocks", "Shared written blocks"],
  ["Local Hit Blocks", "Local hit blocks"],
  ["Local Read Blocks", "Local read blocks"],
  ["Local Dirtied Blocks", "Local dirtied blocks"],
  ["Local Written Blocks", "Local written blocks"],
] as const;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function buildPostgresPlan(value: unknown): PostgresPlan {
  const root = Array.isArray(value) ? record(value[0]) : null;
  if (!root || !record(root.Plan))
    throw new Error("PostgreSQL plan is unavailable.");

  const nodes: PostgresPlanNode[] = [];
  let slowestPath: string | null = null;
  let slowestMs = -1;
  function visit(value: unknown, path: string, depth: number): number {
    const source = record(value);
    if (!source || typeof source["Node Type"] !== "string")
      throw new Error("PostgreSQL plan is unavailable.");
    if (depth > 64 || nodes.length >= 2_000)
      throw new Error("PostgreSQL plan is too large to display.");

    const nodeType = source["Node Type"];
    const relation = source["Relation Name"];
    const index = source["Index Name"];
    const label =
      typeof index === "string"
        ? `${nodeType} using ${index}`
        : typeof relation === "string"
          ? `${nodeType} on ${relation}`
          : nodeType;
    const loops = number(source["Actual Loops"]);
    const duration = number(source["Actual Total Time"]);
    const totalMs = (duration ?? 0) * (loops ?? 1);
    const rows = number(source["Actual Rows"]);
    const estimatedRows = number(source["Plan Rows"]);
    const node: PostgresPlanNode = {
      path,
      depth,
      label,
      totalMs,
      ownMs: 0,
      hasTiming: duration !== null,
      rows,
      estimatedRows,
      skewed:
        loops !== 0 &&
        rows !== null &&
        estimatedRows !== null &&
        Math.max(rows, estimatedRows) > 10 * Math.min(rows, estimatedRows),
      conditions: [
        "Filter",
        "Index Cond",
        "Join Cond",
        "Hash Cond",
        "Merge Cond",
        "Join Filter",
        "Recheck Cond",
      ].flatMap((key) =>
        typeof source[key] === "string" ? [[key, source[key]]] : [],
      ),
      tempReadBlocks: number(source["Temp Read Blocks"]),
      tempWrittenBlocks: number(source["Temp Written Blocks"]),
      percent: null,
      loops,
      sharedHitBlocks: number(source["Shared Hit Blocks"]),
      sharedReadBlocks: number(source["Shared Read Blocks"]),
      additionalBufferBlocks: additionalBufferFields.flatMap(([key, label]) => {
        const count = number(source[key]);
        return count === null ? [] : [[label, count]];
      }),
    };
    nodes.push(node);

    const children = Array.isArray(source.Plans) ? source.Plans : [];
    let childMs = 0;
    children.forEach((child, index) => {
      childMs += visit(child, `${path}.${index}`, depth + 1);
    });
    // PostgreSQL reports time per loop and includes child work in parent time.
    // Parallel and asynchronous nodes make subtraction an approximation.
    node.ownMs = Math.max(0, totalMs - childMs);
    const execution = number(root?.["Execution Time"]);
    if (execution && duration !== null)
      node.percent = (100 * node.ownMs) / execution;
    if (duration !== null && node.ownMs > slowestMs) {
      slowestMs = node.ownMs;
      slowestPath = path;
    }
    return totalMs;
  }

  visit(root.Plan, "0", 0);
  return {
    raw: value,
    nodes,
    slowestPath,
    planningMs: number(root["Planning Time"]),
    executionMs: number(root["Execution Time"]),
  };
}
