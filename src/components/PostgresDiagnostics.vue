<script setup lang="ts">
import type { DiagnosticData } from "../ipc/generated/DiagnosticData";
import { formatCount } from "../formatCount";
import { formatByteCount } from "../queries/analysis";
import { agoText, deadShare } from "../queries/postgresDiagnostics";

defineProps<{ data: Extract<DiagnosticData, { kind: "tables" }> }>();
</script>

<template>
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

<style scoped>
.session-monitor-entry {
  overflow-wrap: anywhere;
}
</style>
