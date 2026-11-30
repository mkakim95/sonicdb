<script setup lang="ts">
import { computed } from "vue";
import { formatCount } from "../formatCount";
import { formatByteCount, type ClickHouseAnalysis } from "../queries/analysis";
import type { PostgresPlan } from "../queries/postgresAnalysis";
import type { QueryOutcome } from "../queries/sessions";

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
      .split(/(\bDS_BCAST_INNER\b|\bDS_DIST_ALL_INNER\b)/) ?? [],
);
const redistributionHelp: Record<string, string> = {
  DS_BCAST_INNER: "The inner side is broadcast to all compute nodes.",
  DS_DIST_ALL_INNER: "The inner side is redistributed to a single slice.",
};

function formatMillis(value: number): string {
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 2 })} ms`;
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
      <p v-if="postgresError" class="analysis-note" role="alert">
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
        <div class="postgres-plan" role="tree" aria-label="Execution plan">
          <div
            v-for="node in postgresPlan.nodes"
            :key="node.path"
            class="postgres-plan-node"
            :class="{ 'is-slowest': node.path === postgresPlan.slowestPath }"
            role="treeitem"
            :aria-level="node.depth + 1"
            :style="{ paddingInlineStart: `${node.depth * 18 + 10}px` }"
          >
            <div class="postgres-plan-node-main">
              <strong>{{ node.depth ? "↳ " : "" }}{{ node.label }}</strong>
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
              <span v-if="node.rows !== null"
                >{{ formatCount(node.rows) }} rows/loop</span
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
      <p v-if="redshiftError" class="analysis-note" role="alert">
        {{ redshiftError }}
      </p>
      <p v-if="redshiftBusy" role="status">Building Redshift query plan…</p>
      <div v-if="redshiftPlan" class="analysis-plan">
        <pre
          aria-label="Redshift query plan"
        ><template v-for="(part, index) in redshiftPlanParts" :key="index"><mark v-if="index % 2" class="redshift-plan-redistribution" :title="redistributionHelp[part]">{{ part }}</mark><template v-else>{{ part }}</template></template></pre>
      </div>
    </template>
    <template v-else>
      <div v-if="analysisBusy && !analysis" role="status">
        Loading ClickHouse analysis…
      </div>
      <div v-else-if="analysisError && !analysis" role="alert">
        {{ analysisError }}
        <button class="secondary-button" @click="emit('refreshAnalysis')">
          Retry
        </button>
      </div>
      <template v-else-if="analysis">
        <div v-if="analysisError" role="alert" class="analysis-note">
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
        <details v-if="analysis.plan" class="analysis-plan">
          <summary>EXPLAIN plan</summary>
          <pre>{{ analysis.plan }}</pre>
        </details>
        <p v-else class="analysis-note">{{ analysis.planNote }}</p>
        <p v-if="analysis.plan" class="analysis-source">
          EXPLAIN uses a separate read-only request in the original database;
          temporary tables and session settings may differ.
        </p>
      </template>
    </template>
  </div>
</template>
