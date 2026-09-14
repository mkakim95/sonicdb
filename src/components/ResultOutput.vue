<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { QueryOutcome } from "../queries/sessions";
import { resultApi } from "../queries/results";
import ResultGrid from "./ResultGrid.vue";
const props = defineProps<{
  outcome: QueryOutcome | null;
  busy: boolean;
  canNavigate: boolean;
}>();
const emit = defineEmits<{ navigate: [position: number] }>();
const panel = ref<"results" | "messages">("results");
const setIndex = ref(0),
  exporting = ref(false),
  exportMessage = ref("");
let generation = 0;
watch(
  () => props.outcome?.queryId,
  () => {
    generation++;
    setIndex.value = 0;
    exportMessage.value = "";
    exporting.value = false;
    panel.value = props.outcome?.status === "failed" ? "messages" : "results";
  },
  { immediate: true },
);
const result = computed(() => props.outcome?.result);
const hasData = computed(
  () =>
    !!result.value &&
    result.value.status !== "evicted" &&
    result.value.sets.length > 0,
);
const incomplete = computed(
  () => !!props.outcome && props.outcome.status !== "completed",
);
async function exportResult(format: "csv" | "json") {
  if (!result.value || exporting.value) return;
  const token = generation;
  const id = result.value.resultId;
  const set = setIndex.value;
  exporting.value = true;
  exportMessage.value = "";
  try {
    const outcome =
      format === "csv"
        ? await resultApi.exportCsv(id, set)
        : await resultApi.exportJson(id, set);
    if (token === generation)
      exportMessage.value =
        outcome.status === "cancelled"
          ? "Export cancelled."
          : `Exported ${outcome.rowsExported} retained rows${outcome.incomplete ? " (incomplete query result)" : ""}.${
              outcome.renamedKeys
                ? ` ${outcome.renamedKeys} duplicate or empty column names were renamed.`
                : ""
            }`;
  } catch (e) {
    if (token === generation)
      exportMessage.value =
        typeof e === "string" ? e : "Could not export this result.";
  } finally {
    if (token === generation) exporting.value = false;
  }
}
</script>
<template>
  <section class="result-region" aria-label="Query output">
    <div class="output-header">
      <div role="tablist" aria-label="Output panels">
        <button
          role="tab"
          :aria-selected="panel === 'results'"
          @click="panel = 'results'"
        >
          Results</button
        ><button
          role="tab"
          :aria-selected="panel === 'messages'"
          @click="panel = 'messages'"
        >
          Messages<span v-if="outcome?.messages?.length">
            ({{ outcome.messages.length }})</span
          >
        </button>
      </div>
      <span class="output-status">{{
        outcome
          ? `${outcome.status} · ${outcome.elapsedMs} ms · ${outcome.result?.rowsRetained ?? outcome.rowsSeen} rows retained`
          : busy
            ? "Running query…"
            : "No query executed"
      }}</span>
    </div>
    <div
      v-if="outcome"
      class="result-summary"
      :class="{ 'result-incomplete': incomplete }"
    >
      <h2>{{ outcome.status }}</h2>
      <span>{{ outcome.message }}</span>
      <span v-if="incomplete && result?.rowsRetained"
        >Only {{ result.rowsRetained }} retained rows are available. Export
        includes these rows only.</span
      >
      <span v-if="result?.limitReason">{{ result.limitReason }}</span>
    </div>
    <template v-if="panel === 'results'">
      <div
        v-if="result?.status === 'evicted'"
        class="output-empty"
        role="tabpanel"
        aria-label="Results"
      >
        <h2>Result data was evicted</h2>
        <p>
          Result data was evicted to keep memory bounded. Run the query again.
        </p>
      </div>
      <template v-else-if="hasData && result">
        <div class="result-actions">
          <label
            >Result set
            <select v-model.number="setIndex" aria-label="Result set">
              <option
                v-for="(set, index) in result.sets"
                :key="index"
                :value="index"
              >
                {{ index + 1 }} · {{ set.rowCount }} rows
              </option>
            </select></label
          >
          <span>{{ result.sets[setIndex]?.columns.length }} columns</span>
          <button
            class="secondary-button"
            :disabled="exporting"
            @click="exportResult('csv')"
          >
            {{ exporting ? "Exporting…" : "Export CSV" }}</button
          ><button
            class="secondary-button"
            :disabled="exporting"
            @click="exportResult('json')"
          >
            {{ exporting ? "Exporting…" : "Export JSON" }}
          </button>
          <span v-if="exportMessage" role="status">{{ exportMessage }}</span>
        </div>
        <div class="grid-panel" role="tabpanel" aria-label="Results">
          <ResultGrid :result="result" :set-index="setIndex" />
        </div>
      </template>
      <div v-else class="output-empty" role="tabpanel" aria-label="Results">
        <h2>
          {{
            outcome
              ? "No tabular result"
              : busy
                ? "Running query…"
                : "Your results will appear here"
          }}
        </h2>
        <p>
          {{
            outcome
              ? "See Messages for command details."
              : "Write a query. Connect a database. Explore your data."
          }}
        </p>
      </div>
    </template>
    <div v-else class="messages-panel" role="tabpanel" aria-label="Messages">
      <template v-if="outcome">
        <p v-if="!outcome.messages?.length">{{ outcome.message }}</p>
        <article
          v-for="(message, index) in outcome.messages"
          :key="index"
          class="query-message"
          :class="`message-${message.kind}`"
        >
          <div>
            <strong>{{ message.kind }}</strong
            ><code v-if="message.sqlState">{{ message.sqlState }}</code
            ><button
              v-if="message.kind === 'error' && message.position !== null"
              class="secondary-button"
              :disabled="!canNavigate"
              @click="emit('navigate', message.position)"
            >
              Go to error
            </button>
          </div>
          <pre>{{ message.text }}</pre>
          <small v-if="message.truncated">Message shortened.</small>
        </article>
        <p
          v-if="
            !canNavigate &&
            outcome.messages?.some(
              (m) => m.kind === 'error' && m.position !== null,
            )
          "
        >
          SQL changed since execution. Error positions are no longer
          highlighted.
        </p>
        <p v-if="outcome.messagesTruncated">
          Additional messages were omitted to keep memory bounded.
        </p>
      </template>
      <div v-else class="output-empty">
        <h2>No messages yet</h2>
        <p>Query status, timing and database messages will appear here.</p>
      </div>
    </div>
  </section>
</template>
