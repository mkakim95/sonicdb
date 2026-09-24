<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { QueryOutcome } from "../queries/sessions";
import { resultApi } from "../queries/results";
import {
  canNext,
  canPrevious,
  knownTotal,
  lastOffset,
  orderSort,
  pageLabel,
  pagesMayShift,
  PAGE_SIZES,
  type PageState,
} from "../queries/paging";
import ClauseBar from "./ClauseBar.vue";
import ResultGrid from "./ResultGrid.vue";
const props = defineProps<{
  outcome: QueryOutcome | null;
  busy: boolean;
  canNavigate: boolean;
  /**
   * The relation this tab is paging through, or null for a statement the user
   * wrote — nothing may rewrite SQL a user typed, so nothing pages it.
   */
  page: PageState | null;
}>();
const emit = defineEmits<{
  navigate: [position: number];
  /** Draw the page starting at this row offset. */
  goto: [offset: number];
  resize: [size: number];
  /** Ask the server for the exact row count; `last` also jumps to the end. */
  count: [last: boolean];
  /** Cycle the sort on this column: ascending, descending, none. */
  sort: [column: string];
  /** Run the relation again with this `WHERE`, or this `ORDER BY`. */
  filter: [clause: string];
  order: [clause: string];
}>();
const total = computed(() => (props.page ? knownTotal(props.page) : null));
/** The arrow a header may draw, which is the `ORDER BY` in effect whenever
 *  that clause is one plain column. */
const sort = computed(() => (props.page ? orderSort(props.page.order) : null));
const panel = ref<"results" | "messages">("results");
const setIndex = ref(0),
  exporting = ref(false),
  exportMessage = ref("");
/** Kept across queries: a format is a habit, not a property of one result. */
const format = ref<"csv" | "json">("csv");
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
async function exportResult() {
  if (!result.value || exporting.value) return;
  const token = generation;
  const id = result.value.resultId;
  const set = setIndex.value;
  exporting.value = true;
  exportMessage.value = "";
  try {
    const outcome =
      format.value === "csv"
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
          <span v-if="exportMessage" role="status">{{ exportMessage }}</span>
          <div class="result-export">
            <label
              >Format
              <select
                v-model="format"
                aria-label="Export format"
                :disabled="exporting"
              >
                <option value="csv">CSV</option>
                <option value="json">JSON</option>
              </select></label
            >
            <button
              class="secondary-button"
              :disabled="exporting"
              @click="exportResult()"
            >
              {{ exporting ? "Exporting…" : "Export" }}
            </button>
          </div>
        </div>
        <!-- Filtering and ordering belong to a tab whose statement the pager
             owns; a statement the user typed is read, never rewritten. -->
        <ClauseBar
          v-if="page"
          :filter="page.filter"
          :order="page.order"
          :busy="busy"
          @filter="emit('filter', $event)"
          @order="emit('order', $event)"
        />
        <div class="grid-panel" role="tabpanel" aria-label="Results">
          <ResultGrid
            :result="result"
            :set-index="setIndex"
            :row-offset="page && setIndex === 0 ? page.offset : 0"
            :sortable="!!page && setIndex === 0"
            :sort="setIndex === 0 ? sort : null"
            :engine="outcome!.session.engine"
            :table-name="page && setIndex === 0 ? page.source.from : undefined"
            @sort="emit('sort', $event)"
          />
          <!-- Floating over the grid, as DataGrip's own pager is. The grid
               scrolls underneath it, so nothing is permanently covered. -->
          <div v-if="page" class="pager" role="group" aria-label="Result pages">
            <button
              aria-label="First page"
              title="First page"
              :disabled="busy || !canPrevious(page)"
              @click="emit('goto', 0)"
            >
              |‹</button
            ><button
              aria-label="Previous page"
              title="Previous page"
              :disabled="busy || !canPrevious(page)"
              @click="emit('goto', Math.max(0, page.offset - page.size))"
            >
              ‹
            </button>
            <span class="pager-range">{{ pageLabel(page) }}</span>
            <!-- Said only where it can bite: with one page there is no other
                 page for a row to move to. -->
            <span
              v-if="pagesMayShift(page)"
              class="pager-unsorted"
              role="status"
              title="Without a sort the server may return a row on two pages and on neither. Click a column header to sort."
              >unsorted</span
            >
            <!-- The `+` is a lower bound the pager got for free. Making it
                 exact costs a count over the whole relation, so it is asked
                 for rather than run behind the user's back. -->
            <button
              v-if="total && !total.exact"
              class="pager-count"
              aria-label="Count rows"
              title="Count every row"
              :disabled="busy"
              @click="emit('count', false)"
            >
              count
            </button>
            <button
              aria-label="Next page"
              title="Next page"
              :disabled="busy || !canNext(page)"
              @click="emit('goto', page.offset + page.size)"
            >
              ›</button
            ><button
              aria-label="Last page"
              title="Last page"
              :disabled="
                busy || (!!total?.exact && !canNext(page) && !canPrevious(page))
              "
              @click="
                total?.exact
                  ? emit('goto', lastOffset(total.rows, page.size))
                  : emit('count', true)
              "
            >
              ›|
            </button>
            <label class="pager-size"
              >Rows
              <select
                aria-label="Rows per page"
                :value="page.size"
                :disabled="busy"
                @change="
                  emit(
                    'resize',
                    Number(($event.target as HTMLSelectElement).value),
                  )
                "
              >
                <option v-for="size in PAGE_SIZES" :key="size" :value="size">
                  {{ size }}
                </option>
              </select></label
            >
          </div>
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
