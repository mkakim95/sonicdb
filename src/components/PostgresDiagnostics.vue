<script setup lang="ts">
import type { DiagnosticData } from "../ipc/generated/DiagnosticData";
import type { StatementAvailability } from "../ipc/generated/StatementAvailability";
import { formatCount } from "../formatCount";
import { formatByteCount } from "../queries/analysis";
import {
  agoText,
  deadShare,
  statementTime,
} from "../queries/postgresDiagnostics";
import ExpandableSql from "./ExpandableSql.vue";

defineProps<{
  data: Extract<DiagnosticData, { kind: "slowQueries" | "tables" }>;
}>();
const emit = defineEmits<{ console: [sql: string] }>();
const statementsEmpty: Record<StatementAvailability, string> = {
  ready: "No statements recorded for this database yet.",
  notInstalled:
    "pg_stat_statements is not installed in this database. After the library is preloaded, an administrator can run CREATE EXTENSION pg_stat_statements.",
  notLoaded:
    "pg_stat_statements is installed but not loaded. Add it to shared_preload_libraries and restart the server. Managed services set this in their parameter settings.",
  notPermitted: "This account cannot read pg_stat_statements.",
};
</script>

<template>
  <template v-if="data.kind === 'slowQueries'">
    <p v-if="!data.rows.statements.length" class="history-empty">
      {{ statementsEmpty[data.rows.availability] }}
    </p>
    <ul v-else class="session-monitor-list">
      <li
        v-for="(statement, index) in data.rows.statements"
        :key="`${statement.queryId}:${statement.user}:${index}`"
        class="session-monitor-entry"
      >
        <div class="session-monitor-meta">
          <strong>{{ statement.user || "Unknown user" }}</strong>
          <span>Calls: {{ formatCount(statement.calls) }}</span>
          <span>Total time: {{ statementTime(statement.totalMs) }}</span>
          <span>Mean time: {{ statementTime(statement.meanMs) }}</span>
          <span>Rows: {{ formatCount(statement.rows) }}</span>
        </div>
        <template v-if="statement.query !== null">
          <ExpandableSql
            :sql="statement.query"
            engine="postgresql"
            expand-label="Expand displayed SQL"
          />
          <button
            v-if="statement.textComplete"
            class="secondary-button open-console"
            @click="emit('console', statement.query)"
          >
            Open in console
          </button>
        </template>
        <p v-else class="session-monitor-hint">
          Query text hidden from this account
        </p>
      </li>
    </ul>
  </template>
  <template v-else>
    <p v-if="data.rows.estimated" class="session-monitor-hint" role="status">
      A table is locked or sizes took too long to read. Sizes are estimates from
      the last vacuum or analyze.
    </p>
    <p v-if="!data.rows.tables.length" class="history-empty">
      No tables in this database.
    </p>
    <ul v-else class="session-monitor-list">
      <li
        v-for="table in data.rows.tables"
        :key="`${table.schema}:${table.table}`"
        class="session-monitor-entry"
      >
        <div class="session-monitor-meta">
          <strong>{{ table.schema }}.{{ table.table }}</strong>
          <span v-if="table.autovacuumOff" class="monitor-issue-text"
            >Autovacuum off</span
          >
        </div>
        <div class="monitor-metrics">
          <template v-if="table.totalBytes !== null">
            <span>Size: {{ formatByteCount(table.totalBytes) }}</span>
            <span v-if="table.indexBytes !== null"
              >Indexes: {{ formatByteCount(table.indexBytes) }}</span
            >
            <span v-if="data.rows.estimated">Estimated</span>
          </template>
          <span v-else>Size unknown</span>
          <span>Live rows: {{ formatCount(table.liveRows) }}</span>
          <span
            >Dead rows: {{ formatCount(table.deadRows) }} ({{
              deadShare(table.liveRows, table.deadRows)
            }})</span
          >
        </div>
        <div class="monitor-metrics">
          <span>Last vacuum: {{ agoText(table.vacuumedAgoMs) }}</span>
          <span>Last analyze: {{ agoText(table.analyzedAgoMs) }}</span>
        </div>
      </li>
    </ul>
  </template>
</template>

<style scoped>
.session-monitor-entry {
  overflow-wrap: anywhere;
}
.open-console {
  display: block;
  margin-top: 8px;
}
</style>
