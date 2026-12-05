<script setup lang="ts">
import type { DiagnosticData } from "../ipc/generated/DiagnosticData";
import { formatCount } from "../formatCount";

defineProps<{
  data: Extract<
    DiagnosticData,
    {
      kind:
        "redshiftTableHealth" | "redshiftPerformance" | "redshiftLoadErrors";
    }
  >;
}>();

function metric(value: string | null, unit = "") {
  return value === null ? "Unavailable" : `${formatCount(value)}${unit}`;
}

function spill(value: string | null) {
  return metric(value, value === "1" ? " block" : " blocks");
}

function duration(value: string | null) {
  if (value === null || !/^\d+$/.test(value)) return "Unavailable";
  const microseconds = BigInt(value);
  if (microseconds < 1000n) return `${microseconds} μs`;
  const seconds = microseconds >= 1000000n;
  const scale = seconds ? 1000000n : 1000n;
  const fraction = (microseconds % scale)
    .toString()
    .padStart(seconds ? 6 : 3, "0")
    .replace(/0+$/, "");
  return `${formatCount((microseconds / scale).toString())}${fraction ? `.${fraction}` : ""} ${seconds ? "s" : "ms"}`;
}
</script>

<template>
  <template v-if="data.kind === 'redshiftTableHealth'">
    <p v-if="!data.rows.length" class="history-empty">
      No non-empty tables or materialized views visible to this account.
    </p>
    <ul v-else class="session-monitor-list">
      <li
        v-for="table in data.rows"
        :key="table.tableId"
        class="session-monitor-entry"
      >
        <div class="session-monitor-meta">
          <strong>{{ table.schema }}.{{ table.table }}</strong>
          <code>Table {{ table.tableId }}</code>
        </div>
        <div class="monitor-metrics">
          <span>Size: {{ metric(table.sizeMb, " MB") }}</span>
          <span>Rows: {{ metric(table.rowCount) }}</span>
          <span>Unsorted: {{ metric(table.unsortedPercent, "%") }}</span>
          <span>Stats off: {{ metric(table.statsOffPercent, "%") }}</span>
          <span>Slice row skew: {{ metric(table.rowSkew, "×") }}</span>
        </div>
        <div class="monitor-metrics">
          <span
            >Distribution: {{ table.distributionStyle ?? "Unavailable" }}</span
          >
          <span v-if="table.sortKeys">Sort keys: {{ table.sortKeys }}</span>
          <span v-else-if="table.firstSortKey">
            First sort key: {{ table.firstSortKey }}
            <template v-if="table.sortKeyCount && table.sortKeyCount !== '0'">
              ({{ table.sortKeyCount }} total)
            </template>
          </span>
          <span v-else
            >Sort keys:
            {{ table.sortKeyCount === "0" ? "None" : "Unavailable" }}</span
          >
        </div>
      </li>
    </ul>
  </template>

  <template v-else-if="data.kind === 'redshiftPerformance'">
    <section class="performance-section" aria-label="Optimizer alerts">
      <h3>Optimizer alerts</h3>
      <p
        v-if="data.rows.alertsNotice"
        class="session-monitor-hint"
        role="status"
      >
        {{ data.rows.alertsNotice }}
      </p>
      <template v-else>
        <p class="session-monitor-hint">
          STL_ALERT_EVENT_LOG covers only the main provisioned cluster. Alert
          IDs identify legacy child queries.
        </p>
        <p v-if="!data.rows.alerts.length" class="session-monitor-hint">
          No optimizer alerts visible to this account.
        </p>
        <details v-else>
          <summary>
            {{ data.rows.alerts.length }}
            {{ data.rows.alerts.length === 1 ? "alert" : "alerts"
            }}<template v-if="data.rows.alertsTruncated"> shown</template>
          </summary>
          <ul class="session-monitor-list">
            <li
              v-for="(alert, index) in data.rows.alerts"
              :key="`${alert.queryId}:${index}`"
              class="session-monitor-entry"
            >
              <div class="session-monitor-meta">
                <strong>{{ alert.event }}</strong>
                <span v-if="alert.occurredAt">{{ alert.occurredAt }} UTC</span>
                <code>Legacy query {{ alert.queryId }}</code>
              </div>
              <p v-if="alert.solution" class="session-monitor-hint">
                {{ alert.solution }}
              </p>
            </li>
          </ul>
        </details>
      </template>
    </section>
    <section class="performance-section" aria-label="Recent queries">
      <h3>Recent queries</h3>
      <p v-if="data.rows.stepNotice" class="session-monitor-hint" role="status">
        {{ data.rows.stepNotice }}
      </p>
      <p v-if="!data.rows.queries.length" class="history-empty">
        No recent queries visible to this account.
      </p>
      <ul v-else class="session-monitor-list">
        <li
          v-for="query in data.rows.queries"
          :key="query.queryId"
          class="session-monitor-entry"
        >
          <div class="session-monitor-meta">
            <strong>{{ query.queryType ?? "Query" }}</strong>
            <span v-if="query.status">{{ query.status }}</span>
            <span v-if="query.startedAt">{{ query.startedAt }} UTC</span>
            <code>Query {{ query.queryId }}</code>
          </div>
          <div class="monitor-metrics">
            <span>Queue time: {{ duration(query.queueTimeUs) }}</span>
            <span>Execution time: {{ duration(query.executionTimeUs) }}</span>
            <span>Local spill: {{ spill(query.spilledLocalBlocks) }}</span>
            <span>Remote spill: {{ spill(query.spilledRemoteBlocks) }}</span>
          </div>
          <div v-if="query.nestedLoopSteps !== null" class="monitor-metrics">
            <span>Nested loop steps: {{ metric(query.nestedLoopSteps) }}</span>
            <span>Broadcast steps: {{ metric(query.broadcastSteps) }}</span>
            <span
              >Redistribution steps:
              {{ metric(query.redistributionSteps) }}</span
            >
          </div>
          <pre v-if="query.query" class="session-monitor-sql">{{
            query.query
          }}</pre>
        </li>
      </ul>
    </section>
  </template>

  <template v-else>
    <p
      v-if="data.rows.source === 'stl'"
      class="session-monitor-hint"
      role="status"
    >
      STL_LOAD_ERRORS covers only the main provisioned cluster.
    </p>
    <p v-if="!data.rows.errors.length" class="history-empty">
      No recent COPY errors visible to this account.
    </p>
    <ul v-else class="session-monitor-list">
      <li
        v-for="(error, index) in data.rows.errors"
        :key="`${error.queryId}:${index}`"
        class="session-monitor-entry"
      >
        <div class="session-monitor-meta">
          <strong>{{
            error.errorCode ? `COPY error ${error.errorCode}` : "COPY error"
          }}</strong>
          <span v-if="error.startedAt">{{ error.startedAt }} UTC</span>
          <code
            >{{ data.rows.source === "stl" ? "Legacy query" : "Query" }}
            {{ error.queryId }}</code
          >
        </div>
        <p v-if="error.fileName" class="session-monitor-sql">
          {{ error.fileName }}
        </p>
        <div class="monitor-metrics">
          <span v-if="error.tableId">Table {{ error.tableId }}</span>
          <span v-if="error.lineNumber"
            >Line {{ formatCount(error.lineNumber) }}</span
          >
          <span v-if="error.columnName">Column {{ error.columnName }}</span>
          <span v-if="error.columnType">Type {{ error.columnType }}</span>
          <span v-if="error.position"
            >Position {{ formatCount(error.position) }}</span
          >
        </div>
        <pre v-if="error.message" class="monitor-issue">{{
          error.message
        }}</pre>
      </li>
    </ul>
  </template>
</template>

<style scoped>
.performance-section {
  margin-top: 14px;
}
.performance-section h3 {
  margin: 0;
  font-size: 13px;
}
.performance-section summary {
  margin-top: 8px;
  cursor: pointer;
  font-size: 12px;
}
.session-monitor-entry {
  overflow-wrap: anywhere;
}
</style>
