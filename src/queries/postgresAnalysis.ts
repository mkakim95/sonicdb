import { invokeCommand as invoke } from "../ipc/commands";

export interface PostgresPlanNode {
  path: string;
  depth: number;
  label: string;
  totalMs: number;
  ownMs: number;
  rows: number | null;
  loops: number | null;
  sharedHitBlocks: number | null;
  sharedReadBlocks: number | null;
}

export interface PostgresPlan {
  nodes: PostgresPlanNode[];
  slowestPath: string | null;
  planningMs: number | null;
  executionMs: number | null;
}

export const postgresAnalysisApi = {
  run: (tabId: string, queryId: string) =>
    invoke("analyze_postgres_query", { tabId, queryId }),
};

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
    const node: PostgresPlanNode = {
      path,
      depth,
      label,
      totalMs,
      ownMs: 0,
      rows: number(source["Actual Rows"]),
      loops,
      sharedHitBlocks: number(source["Shared Hit Blocks"]),
      sharedReadBlocks: number(source["Shared Read Blocks"]),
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
    if (duration !== null && node.ownMs > slowestMs) {
      slowestMs = node.ownMs;
      slowestPath = path;
    }
    return totalMs;
  }

  visit(root.Plan, "0", 0);
  return {
    nodes,
    slowestPath,
    planningMs: number(root["Planning Time"]),
    executionMs: number(root["Execution Time"]),
  };
}
