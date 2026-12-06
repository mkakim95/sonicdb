import { formatCount } from "../formatCount";
import { formatMillis, type PostgresPlan } from "./postgresAnalysis";

export interface ExplainGraphNode {
  label: string;
  children: ExplainGraphNode[];
  metrics?: [label: string, value: string][];
  details?: string[];
  badge?: string;
}

type IndentedNode = { indent: number; node: ExplainGraphNode };

function appendNode(
  roots: ExplainGraphNode[],
  ancestors: IndentedNode[],
  indent: number,
  node: ExplainGraphNode,
) {
  while (ancestors.length && ancestors[ancestors.length - 1].indent >= indent)
    ancestors.pop();
  const siblings = ancestors[ancestors.length - 1]?.node.children ?? roots;
  siblings.push(node);
  ancestors.push({ indent, node });
}

export function postgresPlanGraph(plan: PostgresPlan): ExplainGraphNode[] {
  const roots: ExplainGraphNode[] = [];
  const ancestors: IndentedNode[] = [];
  for (const node of plan.nodes) {
    const metrics: [string, string][] = [];
    if (node.hasTiming) {
      metrics.push(
        ["Total time", formatMillis(node.totalMs)],
        ["Estimated own time", formatMillis(node.ownMs)],
      );
    }
    const counts = [
      ["Estimated rows", node.estimatedRows],
      ["Actual rows per loop", node.rows],
      ["Loops", node.loops],
      ["Shared hit blocks", node.sharedHitBlocks],
      ["Shared read blocks", node.sharedReadBlocks],
      ...node.additionalBufferBlocks,
      ["Temp blocks read", node.tempReadBlocks],
      ["Temp blocks written", node.tempWrittenBlocks],
    ] as const;
    for (const [label, value] of counts) {
      if (value !== null) metrics.push([label, formatCount(value)]);
    }
    appendNode(roots, ancestors, node.depth, {
      label: node.label,
      metrics,
      details: node.conditions.map(([name, value]) => `${name}: ${value}`),
      badge: node.path === plan.slowestPath ? "Slowest node" : undefined,
      children: [],
    });
  }
  return roots;
}

const maxTextNodes = 2_000;
const maxTextDepth = 64;
const redshiftEstimates = /\s+\(cost=(\S+?)\.\.(\S+) rows=(\d+) width=(\d+)\)$/;
const redshiftDistribution =
  /^((?:XN|CN|S3|PG) (?:[A-Za-z]+ )*(?:Join|Nested Loop))\s+(DS_(?:DIST_[A-Z_]+|BCAST_INNER))$/;

export function redshiftPlanGraph(lines: string[]): ExplainGraphNode[] {
  const roots: ExplainGraphNode[] = [];
  const ancestors: IndentedNode[] = [];
  let count = 0;
  for (const raw of lines) {
    const line = raw.trimEnd();
    const content = line.trimStart();
    if (!content) continue;
    const indent = line.length - content.length;
    const operator = content.replace(/^->\s*/, "");
    const estimate = operator.match(redshiftEstimates);
    if (
      estimate ||
      /^(?:XN|CN|S3|PG)\s|^(?:InitPlan|SubPlan)\b/.test(operator)
    ) {
      const operation = operator.slice(0, estimate?.index ?? operator.length);
      const distribution = operation.match(redshiftDistribution);
      appendNode(roots, ancestors, indent, {
        label: distribution?.[1] ?? operation,
        badge: distribution?.[2],
        metrics: estimate
          ? [
              ["Estimated cost", `${estimate[1]}–${estimate[2]}`],
              ["Estimated rows", formatCount(estimate[3])],
              ["Estimated width", `${formatCount(estimate[4])} bytes`],
            ]
          : undefined,
        children: [],
        details: [],
      });
      if (++count > maxTextNodes || ancestors.length > maxTextDepth) return [];
    } else {
      for (let index = ancestors.length - 1; index >= 0; index--) {
        const owner = ancestors[index];
        if (owner.indent >= indent) continue;
        owner.node.details?.push(content);
        break;
      }
    }
  }
  return roots;
}

const clickHouseBranch = /^((?:[│ ] {2})*)[├└]──\s*(.+)$/;

export function clickHousePlanGraph(plan: string): ExplainGraphNode[] {
  const lines = plan.split("\n");
  const pretty =
    plan.trimStart().startsWith("Output:") ||
    lines.some((line) => clickHouseBranch.test(line));
  const roots: ExplainGraphNode[] = [];
  const ancestors: IndentedNode[] = [];
  let detailIndent = -1;
  let count = 0;
  for (const raw of lines) {
    const line = raw.trimEnd();
    const content = line.trimStart();
    if (!content) continue;
    const previous = ancestors[ancestors.length - 1];
    const branch = pretty ? line.match(clickHouseBranch) : null;
    if (pretty && !branch) {
      if (previous) {
        // A detail line has a guide or spaces in place of its node's marker.
        previous.node.details?.push(
          line.slice(previous.indent).replace(/^[│ ] {2}/, ""),
        );
        continue;
      }
      if (content.startsWith("Output:")) continue;
    }

    const indent = branch ? branch[1].length + 3 : line.length - content.length;
    const label = branch?.[2] ?? content;
    const property = /^[\w -]+:/.test(content);
    const inDetail = detailIndent >= 0 && indent > detailIndent;
    if (!pretty && previous && (inDetail || property)) {
      if (!inDetail)
        detailIndent = /^(Indexes|Projections):/.test(content) ? indent : -1;
      previous.node.details?.push(line.slice(previous.indent));
      continue;
    }
    detailIndent = -1;
    if (!/^[A-Z][\w-]*(?:\s|\(|$)/.test(label)) return [];
    appendNode(roots, ancestors, indent, {
      label,
      children: [],
      details: [],
    });
    if (++count > maxTextNodes || ancestors.length > maxTextDepth) return [];
  }
  return roots;
}
