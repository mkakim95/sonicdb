<script setup lang="ts">
import { writeClipboardText } from "../platform/clipboard";
import { computed, ref, watch } from "vue";
import { formatCount } from "../formatCount";
import { formatByteCount, type ClickHouseAnalysis } from "../queries/analysis";
import {
  clickHousePlanGraph,
  postgresPlanGraph,
  redshiftPlanGraph,
} from "../queries/explainPlanGraph";
import { formatMillis, type PostgresPlan } from "../queries/postgresAnalysis";
import type { QueryOutcome } from "../queries/sessions";
import ExplainPlanView from "./ExplainPlanView.vue";

const props = defineProps<{
  analysisOutcome: QueryOutcome | null;
  busy: boolean;
  analysis: ClickHouseAnalysis | null;
  analysisBusy: boolean;
  analysisError: string;
  postgresPlan: PostgresPlan | null;
  postgresBusy: boolean;
  postgresError: string;
  redshiftPlan: string[] | null;
  redshiftBusy: boolean;
  redshiftError: string;
}>();
const emit = defineEmits<{
  runPostgresAnalysis: [];
  runRedshiftAnalysis: [];
  refreshAnalysis: [];
}>();

const engineLabel = computed(() => {
  switch (props.analysisOutcome?.session.engine) {
    case "postgresql":
      return "PostgreSQL";
    case "redshift":
      return "Redshift";
    default:
      return "ClickHouse";
  }
});
const redshiftPlanParts = computed(
  () =>
    props.redshiftPlan
      ?.join("\n")
      .split(
        /(\bDS_BCAST_INNER\b|\bDS_DIST_ALL_INNER\b|\bDS_DIST_BOTH\b|\bXN Nested Loop\b)/,
      ) ?? [],
);
const redistributionHelp: Record<string, string> = {
  DS_DIST_BOTH: "Both sides are redistributed between compute nodes.",
  "XN Nested Loop":
    "Nested loop join. Inspect input sizes and join conditions.",
  DS_BCAST_INNER: "The inner side is broadcast to all compute nodes.",
  DS_DIST_ALL_INNER: "The inner side is redistributed to a single slice.",
};

const collapsed = ref(new Set<string>());
const copyNotice = ref("");
const showGraph = ref(false);
watch(
  () => props.analysisOutcome?.queryId,
  () => {
    showGraph.value = false;
  },
);
watch(
  () => props.postgresPlan,
  () => {
    collapsed.value = new Set();
    copyNotice.value = "";
  },
);
const visibleNodes = computed(() => {
  const nodes = props.postgresPlan?.nodes ?? [];
  let hiddenDepth = Infinity;
  return nodes.flatMap((node, i) => {
    if (node.depth > hiddenDepth) return [];
    hiddenDepth = collapsed.value.has(node.path) ? node.depth : Infinity;
    return [{ node, branch: (nodes[i + 1]?.depth ?? -1) > node.depth }];
  });
});
function toggle(path: string) {
  if (!collapsed.value.delete(path)) collapsed.value.add(path);
}
async function copyPlan() {
  try {
    await writeClipboardText(
      Promise.resolve(JSON.stringify(props.postgresPlan?.raw, null, 2)),
    );
    copyNotice.value = "Plan copied.";
  } catch {
    copyNotice.value = "Could not copy plan.";
  }
}
function getGraphNodes() {
  switch (props.analysisOutcome?.session.engine) {
    case "postgresql":
      return props.postgresPlan ? postgresPlanGraph(props.postgresPlan) : [];
    case "redshift":
      return props.redshiftPlan ? redshiftPlanGraph(props.redshiftPlan) : [];
    case "clickhouse":
      return props.analysis?.plan
        ? clickHousePlanGraph(props.analysis.plan)
        : [];
    default:
      return [];
  }
}
</script>
<template>
  <div
    class="analysis-panel"
    role="tabpanel"
    :aria-label="`${engineLabel} analysis`"
  >
    <template v-if="analysisOutcome?.session.engine === 'postgresql'">
      <div class="analysis-heading">
        <strong>PostgreSQL execution plan</strong>
        <button
          class="secondary-button"
          :disabled="busy || postgresBusy"
          @click="emit('runPostgresAnalysis')"
        >
          {{ postgresBusy ? "Analyzing…" : "Run EXPLAIN ANALYZE" }}
        </button>
      </div>
      <p class="analysis-source">
        This runs the query again in a separate read-only connection. Temp
        tables, uncommitted changes and session settings may differ. Analysis is
        limited to 30 seconds. SELECT functions can still have external effects.
      </p>
      <p v-if="analysisOutcome.status === 'truncated'" class="analysis-note">
        The original result was truncated; EXPLAIN ANALYZE may read more data
        before the 30-second limit.
      </p>
      <p v-if="postgresError" class="analysis-error" role="alert">
        {{ postgresError }}
      </p>
      <p v-if="postgresBusy" role="status">Building execution plan…</p>
      <template v-if="postgresPlan">
        <div class="analysis-metrics">
          <div>
            <span>Execution time</span
            ><strong>{{ formatMillis(postgresPlan.executionMs ?? 0) }}</strong>
          </div>
          <div>
            <span>Planning time</span
            ><strong>{{ formatMillis(postgresPlan.planningMs ?? 0) }}</strong>
          </div>
        </div>
        <p class="analysis-source">
          Highlighting uses estimated own time: node time × loops, less child
          time. Parallel work can make this estimate approximate.
        </p>
        <button class="secondary-button" @click="copyPlan">Copy plan</button>
        <span role="status">{{ copyNotice }}</span>
        <ExplainPlanView
          v-model:show-graph="showGraph"
          default-view="Tree"
          :get-graph-nodes="getGraphNodes"
        />
        <div
          v-show="!showGraph"
          class="postgres-plan"
          role="tree"
          aria-label="Execution plan"
        >
          <div
            v-for="{ node, branch } in visibleNodes"
            :key="node.path"
            class="postgres-plan-node"
            :class="{ 'is-slowest': node.path === postgresPlan.slowestPath }"
            role="treeitem"
            :aria-level="node.depth + 1"
            :style="{ '--plan-indent': `${node.depth * 18}px` }"
          >
            <button
              v-if="branch"
              class="postgres-plan-node-toggle"
              :aria-expanded="!collapsed.has(node.path)"
              :aria-label="`${collapsed.has(node.path) ? 'Expand' : 'Collapse'} ${node.label}`"
              @click="toggle(node.path)"
            >
              {{ collapsed.has(node.path) ? "▸" : "▾" }}
            </button>
            <div class="postgres-plan-node-content">
              <div class="postgres-plan-node-main">
                <strong
                  ><span v-if="node.depth" aria-hidden="true">↳ </span
                  >{{ node.label }}</strong
                >
                <span
                  v-if="node.path === postgresPlan.slowestPath"
                  class="postgres-slowest"
                >
                  Slowest node
                </span>
              </div>
              <div class="postgres-plan-node-stats">
                <span>Own {{ formatMillis(node.ownMs) }}</span>
                <span>Total {{ formatMillis(node.totalMs) }}</span>
                <span v-if="node.percent !== null"
                  ><progress
                    max="100"
                    :value="Math.min(100, node.percent)"
                    aria-label="Share of execution time"
                  />{{ node.percent.toFixed(1) }}% of execution time</span
                >
                <div
                  v-if="node.estimatedRows !== null || node.rows !== null"
                  class="postgres-plan-row-comparison"
                >
                  <span
                    >Estimated
                    {{
                      node.estimatedRows === null
                        ? "unavailable"
                        : `${formatCount(node.estimatedRows)} rows`
                    }}</span
                  >
                  <span
                    >Actual
                    {{
                      node.rows === null
                        ? "unavailable"
                        : `${formatCount(node.rows)} rows/loop`
                    }}</span
                  >
                  <span v-if="node.skewed" class="plan-skew"
                    >Estimate off by over 10×</span
                  >
                </div>
                <span v-if="node.tempReadBlocks !== null"
                  >{{ formatCount(node.tempReadBlocks) }} temp blocks read</span
                >
                <span v-if="node.tempWrittenBlocks !== null"
                  >{{ formatCount(node.tempWrittenBlocks) }} temp blocks
                  written</span
                >
                <span v-if="node.loops !== null"
                  >{{ formatCount(node.loops) }} loops</span
                >
                <span v-if="node.sharedHitBlocks !== null"
                  >{{ formatCount(node.sharedHitBlocks) }} hit blocks</span
                >
                <span v-if="node.sharedReadBlocks !== null"
                  >{{ formatCount(node.sharedReadBlocks) }} read blocks</span
                >
              </div>
              <dl
                v-if="node.conditions.length"
                class="postgres-plan-conditions"
              >
                <template
                  v-for="[label, value] in node.conditions"
                  :key="label"
                >
                  <dt>{{ label }}</dt>
                  <dd>
                    <code>{{ value }}</code>
                  </dd>
                </template>
              </dl>
            </div>
          </div>
        </div>
      </template>
    </template>
    <template v-else-if="analysisOutcome?.session.engine === 'redshift'">
      <div class="analysis-heading">
        <strong>Redshift query plan</strong>
        <button
          class="secondary-button"
          :disabled="busy || redshiftBusy"
          @click="emit('runRedshiftAnalysis')"
        >
          {{ redshiftBusy ? "Planning…" : "Run EXPLAIN" }}
        </button>
      </div>
      <p class="analysis-source">
        EXPLAIN estimates the plan on a separate connection. Temporary tables
        and session settings may differ.
      </p>
      <p v-if="redshiftError" class="analysis-error" role="alert">
        {{ redshiftError }}
      </p>
      <p v-if="redshiftBusy" role="status">Building Redshift query plan…</p>
      <ExplainPlanView
        v-if="redshiftPlan"
        v-model:show-graph="showGraph"
        default-view="Text"
        :get-graph-nodes="getGraphNodes"
      />
      <div v-if="redshiftPlan" v-show="!showGraph" class="analysis-plan">
        <pre
          aria-label="Redshift query plan"
        ><template v-for="(part, index) in redshiftPlanParts" :key="index"><mark v-if="index % 2" class="redshift-plan-redistribution" :title="redistributionHelp[part]">{{ part }}</mark><template v-else>{{ part }}</template></template></pre>
      </div>
    </template>
    <template v-else>
      <div v-if="analysisBusy && !analysis" role="status">
        Loading ClickHouse analysis…
      </div>
      <div
        v-else-if="analysisError && !analysis"
        role="alert"
        class="analysis-error"
      >
        {{ analysisError }}
        <button class="secondary-button" @click="emit('refreshAnalysis')">
          Retry
        </button>
      </div>
      <template v-else-if="analysis">
        <div v-if="analysisError" role="alert" class="analysis-error">
          {{ analysisError }}
        </div>
        <div class="analysis-heading">
          <strong>Query statistics</strong>
          <span v-if="analysisBusy" role="status">Checking…</span>
          <button
            class="secondary-button"
            :disabled="busy || analysisBusy"
            @click="emit('refreshAnalysis')"
          >
            Refresh
          </button>
        </div>
        <div v-if="analysis.metrics" class="analysis-metrics">
          <div>
            <span>Read rows</span
            ><strong>{{ formatCount(analysis.metrics.readRows) }}</strong>
          </div>
          <div>
            <span>Read bytes</span
            ><strong
              :title="`${formatCount(analysis.metrics.readBytes)} bytes`"
              >{{ formatByteCount(analysis.metrics.readBytes) }}</strong
            >
          </div>
          <div>
            <span>Peak memory</span
            ><strong
              :title="`${formatCount(analysis.metrics.memoryBytes)} bytes`"
              >{{ formatByteCount(analysis.metrics.memoryBytes) }}</strong
            >
          </div>
          <div>
            <span>Server time</span
            ><strong>{{ formatCount(analysis.metrics.durationMs) }} ms</strong>
          </div>
        </div>
        <p v-else class="analysis-note">{{ analysis.metricsNote }}</p>
        <p class="analysis-source">
          Statistics from this server's system.query_log for the selected query.
        </p>
        <template v-if="analysis.plan">
          <ExplainPlanView
            v-model:show-graph="showGraph"
            default-view="Text"
            :get-graph-nodes="getGraphNodes"
          />
          <details v-show="!showGraph" class="analysis-plan">
            <summary>EXPLAIN plan</summary>
            <pre>{{ analysis.plan }}</pre>
          </details>
        </template>
        <p v-else class="analysis-note">{{ analysis.planNote }}</p>
        <p v-if="analysis.plan" class="analysis-source">
          EXPLAIN uses a separate read-only request in the original database;
          temporary tables and session settings may differ.
        </p>
      </template>
    </template>
  </div>
</template>
