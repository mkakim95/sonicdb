<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import type { QueryOutcome, ResultTab } from "../queries/sessions";
import { resultTabPresentation } from "../queries/resultTabPresentation";
import { resultApi } from "../queries/results";
import { copyErrorText, resultErrorText } from "../queries/resultError";
import { formatColumns, formatCount, formatRows } from "../formatCount";
import { formatGridCopy } from "../queries/gridCopy";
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
import EditBar from "./EditBar.vue";
import type { GridEdits } from "../queries/useTableEdits";
import type { RowTarget } from "../queries/references";
import ResultGrid from "./ResultGrid.vue";
import type { GridBounds } from "../queries/gridCopy";
import {
  csvImportApi,
  type CsvImportTarget,
  type CsvPreview,
} from "../queries/csvImport";
import { errorText } from "../connections/errors";
import CsvImportDialog from "./CsvImportDialog.vue";
import {
  summarizeSelection,
  type SelectionSummary,
} from "../queries/selectionSummary";
import { useMenu } from "./useMenu";
import {
  analysisApi,
  formatByteCount,
  type ClickHouseAnalysis,
} from "../queries/analysis";
import {
  buildPostgresPlan,
  postgresAnalysisApi,
  type PostgresPlan,
} from "../queries/postgresAnalysis";
import type { QueryExportSource } from "../queries/fullExport";
const props = defineProps<{
  tabId: string;
  outcome: QueryOutcome | null;
  latestExecution: QueryOutcome | null;
  tabs: ResultTab[];
  selectedSetIndex: number;
  busy: boolean;
  canNavigate: boolean;
  canLoad: boolean;
  /**
   * The relation this tab is paging through, or null for a statement the user
   * wrote — nothing may rewrite SQL a user typed, so nothing pages it.
   */
  page: PageState | null;
  edits?: GridEdits | null;
  importTarget?: CsvImportTarget | null;
  importDisabledReason?: string;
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
  openRow: [target: RowTarget];
  selectTab: [resultId: string, setIndex: number];
  pinTab: [resultId: string, setIndex: number];
  selectionSummary: [summary: SelectionSummary | null];
  load: [];
  imported: [];
  exportQuery: [source: QueryExportSource];
}>();
const total = computed(() => (props.page ? knownTotal(props.page) : null));
function openFullExport() {
  if (props.outcome?.exportSource)
    emit("exportQuery", props.outcome.exportSource);
}
/** The arrow a header may draw, which is the `ORDER BY` in effect whenever
 *  that clause is one plain column. */
const sort = computed(() => (props.page ? orderSort(props.page.order) : null));
const panel = ref<"results" | "messages" | "analysis">("results");
const analysis = ref<ClickHouseAnalysis | null>(null);
const analysisBusy = ref(false);
const analysisError = ref("");
const postgresPlan = ref<PostgresPlan | null>(null);
const postgresBusy = ref(false);
const postgresError = ref("");
let analysisRetry: ReturnType<typeof setTimeout> | undefined;
let analysisRetryCount = 0;
function stopAnalysisRetry() {
  clearTimeout(analysisRetry);
  analysisRetry = undefined;
}
const analysisOutcome = computed(() => {
  const selected = props.outcome ?? props.latestExecution;
  return selected &&
    (selected.session.engine === "clickhouse" ||
      (selected.session.engine === "postgresql" &&
        selected.analysisAvailable)) &&
    selected.session.connected &&
    (selected.status === "completed" || selected.status === "truncated")
    ? selected
    : null;
});
async function openAnalysis() {
  panel.value = "analysis";
  if (analysisOutcome.value?.session.engine !== "clickhouse") return;
  analysisRetryCount = 0;
  await loadAnalysis();
}
async function runPostgresAnalysis() {
  const selected = analysisOutcome.value;
  if (
    selected?.session.engine !== "postgresql" ||
    postgresBusy.value ||
    props.busy
  )
    return;
  const token = generation;
  postgresBusy.value = true;
  postgresError.value = "";
  postgresPlan.value = null;
  try {
    const raw = await postgresAnalysisApi.run(props.tabId, selected.queryId);
    if (token === generation) postgresPlan.value = buildPostgresPlan(raw);
  } catch (error) {
    if (token === generation) postgresError.value = errorText(error);
  } finally {
    if (token === generation) postgresBusy.value = false;
  }
}
function formatMillis(value: number): string {
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 2 })} ms`;
}
function refreshAnalysis() {
  analysisRetryCount = 0;
  void loadAnalysis();
}
async function loadAnalysis() {
  stopAnalysisRetry();
  const selected = analysisOutcome.value;
  if (
    !selected ||
    analysisBusy.value ||
    props.busy ||
    panel.value !== "analysis"
  )
    return;
  const token = generation;
  analysisBusy.value = true;
  analysisError.value = "";
  try {
    const received = await analysisApi.load(props.tabId, selected.queryId);
    if (token === generation) {
      analysis.value = received;
      if (
        received.metricsPending &&
        panel.value === "analysis" &&
        analysisRetryCount < 4
      ) {
        analysisRetryCount++;
        analysisRetry = setTimeout(() => void loadAnalysis(), 2_000);
      }
    }
  } catch (error) {
    if (token === generation) analysisError.value = errorText(error);
  } finally {
    if (token === generation) analysisBusy.value = false;
  }
}
watch(panel, (value) => {
  if (value !== "analysis") stopAnalysisRetry();
});
onBeforeUnmount(stopAnalysisRetry);
const importPreview = ref<CsvPreview | null>(null);
const importBusy = ref(false);
const importMessage = ref("");
const importable = computed(
  () =>
    !props.busy &&
    !!props.page &&
    !!props.importTarget &&
    !!props.edits?.info &&
    !props.edits.info.view &&
    setIndex.value === 0 &&
    props.outcome?.session.engine === "postgresql",
);
async function chooseCsv() {
  if (!importable.value || importBusy.value || props.importDisabledReason)
    return;
  importBusy.value = true;
  importMessage.value = "";
  try {
    importPreview.value = await csvImportApi.prepare();
  } catch (cause) {
    importMessage.value = errorText(cause);
  } finally {
    importBusy.value = false;
  }
}
function csvImported(rows: number) {
  importMessage.value = `${formatCount(rows)} rows imported.`;
  emit("imported");
}
const setIndex = ref(0),
  busyAction = ref<"csv" | "json" | "copy" | null>(null),
  exportMessage = ref("");
const exportTrigger = ref<HTMLButtonElement | null>(null);
const {
  root: exportRoot,
  menu: exportMenu,
  open: exportMenuOpen,
  move: moveExportMenu,
  openMenu: openExportMenu,
  closeMenu: closeExportMenu,
  onEscape: escapeExportMenu,
  onFocusOut: exportFocusOut,
} = useMenu(() => exportTrigger.value);
void exportRoot;
void exportMenu;
let generation = 0;
/**
 * ⌘F in the results, as in DataGrip's grid: the term is looked for in every
 * retained cell of the set on screen, by the Rust side that holds them, and
 * the match is selected in the grid.
 */
const grid = useTemplateRef<InstanceType<typeof ResultGrid>>("grid");
const findInput = useTemplateRef<HTMLInputElement>("findInput");
const findOpen = ref(false);
const findTerm = ref("");
const findStatus = ref("");
const found = ref<{ row: number; column: number } | null>(null);
let findToken = 0;
let findDebounce: ReturnType<typeof setTimeout> | undefined;
let selectionToken = 0;
let selectionDebounce: ReturnType<typeof setTimeout> | undefined;
function selectedRange(bounds: GridBounds | null) {
  clearTimeout(selectionDebounce);
  const token = ++selectionToken;
  if (!bounds || !result.value) return emit("selectionSummary", null);
  const count =
    (bounds.rowEnd - bounds.rowStart) * (bounds.columnEnd - bounds.columnStart);
  emit("selectionSummary", { count, sum: null, average: null });
  if (count > 10_000) return;
  const id = result.value.resultId;
  const set = setIndex.value;
  const types =
    result.value.sets[set]?.columns
      .slice(bounds.columnStart, bounds.columnEnd)
      .map((column) => column.nativeType) ?? [];
  selectionDebounce = setTimeout(async () => {
    try {
      const rows = await resultApi.copyRange(
        id,
        set,
        bounds.rowStart,
        bounds.rowEnd,
        bounds.columnStart,
        bounds.columnEnd,
      );
      if (token === selectionToken)
        emit("selectionSummary", summarizeSelection(rows, types));
    } catch {
      /* A large exact value can exceed the copy limit; count remains useful. */
    }
  }, 120);
}
async function openFind(): Promise<boolean> {
  if (!hasData.value || previewing.value || panel.value !== "results")
    return false;
  findOpen.value = true;
  await nextTick();
  findInput.value?.focus();
  findInput.value?.select();
  return true;
}
function closeFind() {
  findOpen.value = false;
  findStatus.value = "";
  findToken++;
  clearTimeout(findDebounce);
  grid.value?.focus();
}
/**
 * Look from the cell the grid has in focus: onward and past it for Enter,
 * back for ⇧Enter, and from that cell itself while the term is typed, so a
 * longer term that still matches the same cell stays on it.
 */
async function findNext(step: -1 | 0 | 1) {
  clearTimeout(findDebounce);
  const set = result.value?.sets[setIndex.value];
  const term = findTerm.value;
  if (!result.value || previewing.value || !set || !term) {
    findStatus.value = "";
    return;
  }
  const width = set.columns.length;
  const from = grid.value?.focusedCell() ?? found.value;
  const at = from ? from.row * width + from.column : step < 0 ? 0 : -1;
  const start = step === 0 ? Math.max(0, at) : at + step;
  const token = ++findToken;
  try {
    const hit = await resultApi.find(
      result.value.resultId,
      setIndex.value,
      term,
      start,
      step < 0,
    );
    if (token !== findToken) return;
    if (!hit) {
      found.value = null;
      findStatus.value = "No matches";
      return;
    }
    found.value = { row: hit.row, column: hit.column };
    findStatus.value = `${formatCount(hit.index)} of ${formatCount(hit.matches)}`;
    grid.value?.reveal(hit.row, hit.column);
  } catch (error) {
    if (token === findToken)
      findStatus.value = resultErrorText(
        error,
        "Could not search this result.",
      );
  }
}
function onFindInput(event: Event) {
  findTerm.value = (event.target as HTMLInputElement).value;
  clearTimeout(findDebounce);
  findDebounce = setTimeout(() => void findNext(0), 200);
}
defineExpose({ openFind });
watch(
  [
    () => props.outcome?.queryId,
    () => props.selectedSetIndex,
    () => props.latestExecution?.queryId,
  ],
  ([queryId, selectedIndex, finishedId], previous) => {
    if (
      previous &&
      queryId === previous[0] &&
      selectedIndex === previous[1] &&
      finishedId === queryId &&
      previous[2] === undefined
    )
      return;
    generation++;
    selectedRange(null);
    found.value = null;
    findStatus.value = "";
    setIndex.value = props.selectedSetIndex;
    exportMessage.value = "";
    busyAction.value = null;
    analysis.value = null;
    analysisBusy.value = false;
    analysisError.value = "";
    postgresPlan.value = null;
    postgresBusy.value = false;
    postgresError.value = "";
    analysisRetryCount = 0;
    stopAnalysisRetry();
    closeExportMenu(false);
    panel.value =
      props.latestExecution?.status === "failed" ? "messages" : "results";
  },
  { immediate: true },
);
const result = computed(() => props.outcome?.result);
const previewing = computed(() => props.outcome?.status === "running");
const messageOutcome = computed(() => props.latestExecution ?? props.outcome);
const selectedTab = computed(() =>
  props.tabs.find(
    (tab) =>
      tab.outcome.queryId === props.outcome?.queryId &&
      tab.setIndex === setIndex.value,
  ),
);
const tabItems = computed(() =>
  props.tabs.map((tab) => ({ tab, view: resultTabPresentation(tab) })),
);
const hasData = computed(
  () =>
    !!result.value &&
    result.value.status !== "evicted" &&
    result.value.sets.length > 0,
);
const incomplete = computed(
  () =>
    !!props.outcome &&
    props.outcome.status !== "completed" &&
    props.outcome.status !== "running",
);
const outputStatus = computed(() => {
  const outcome =
    panel.value === "messages" ? messageOutcome.value : props.outcome;
  if (!outcome)
    return props.busy
      ? "Running query…"
      : props.page?.rows === -1
        ? "Data not loaded"
        : "No query executed";
  const rows = formatRows(outcome.rowsSeen);
  const summary = `${rows} · ${formatCount(outcome.elapsedMs)} ms`;
  if (outcome.status === "completed") return summary;
  if (outcome.status === "running") return `Running · ${rows}`;
  const state = {
    cancelled: "Cancelled",
    timedOut: "Timed out",
    truncated: "Incomplete",
    failed: "Failed",
  }[outcome.status];
  return `${state} · ${summary}`;
});
function toggleExportMenu() {
  if (previewing.value) return;
  if (exportMenuOpen.value) closeExportMenu();
  else void openExportMenu();
}
function chooseExport(action: "csv" | "json" | "copy") {
  closeExportMenu();
  if (action === "copy") void copyResult();
  else void exportResult(action);
}
async function exportResult(format: "csv" | "json") {
  if (!result.value || previewing.value || busyAction.value) return;
  const token = generation;
  const id = result.value.resultId;
  const set = setIndex.value;
  busyAction.value = format;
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
          : `Exported ${formatRows(outcome.rowsExported)}${outcome.incomplete ? " (incomplete result)" : ""}.${
              outcome.renamedKeys
                ? ` ${formatCount(outcome.renamedKeys)} duplicate or empty column names were renamed.`
                : ""
            }`;
  } catch (e) {
    if (token === generation)
      exportMessage.value = resultErrorText(e, "Could not export this result.");
  } finally {
    if (token === generation) busyAction.value = null;
  }
}
async function copyResult() {
  const selected = result.value?.sets[setIndex.value];
  if (
    !result.value ||
    previewing.value ||
    !selected ||
    busyAction.value ||
    !props.outcome
  )
    return;
  const token = generation;
  const engine = props.outcome.session.engine;
  busyAction.value = "copy";
  exportMessage.value = "";
  let exact: ReturnType<typeof resultApi.copyRange> | undefined;
  try {
    exact = resultApi.copyRange(
      result.value.resultId,
      setIndex.value,
      0,
      selected.rowCount,
      0,
      selected.columns.length,
    );
    const content = exact.then((rows) =>
      formatGridCopy(
        "tsv",
        selected.columns.map((column) => column.name),
        rows,
        engine,
      ),
    );
    if (typeof ClipboardItem !== "undefined")
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": content.then(
            (value) => new Blob([value], { type: "text/plain" }),
          ),
        }),
      ]);
    else await navigator.clipboard.writeText(await content);
    if (token === generation)
      exportMessage.value = `Copied ${formatRows(selected.rowCount)}.`;
  } catch (error) {
    if (exact) {
      try {
        await exact;
      } catch (readError) {
        error = readError;
      }
    }
    if (token === generation)
      exportMessage.value = copyErrorText(error, "result");
  } finally {
    if (token === generation) busyAction.value = null;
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
          Messages<span v-if="messageOutcome?.messages?.length">
            ({{ messageOutcome.messages.length }})</span
          >
        </button>
        <button
          v-if="analysisOutcome"
          role="tab"
          :aria-selected="panel === 'analysis'"
          :disabled="busy"
          @click="openAnalysis"
        >
          Analysis
        </button>
      </div>
      <div v-if="tabs.length" class="result-tabs-row">
        <div class="result-tabs" role="tablist" aria-label="Query result tabs">
          <button
            v-for="item in tabItems"
            :key="`${item.tab.outcome.queryId}:${item.tab.setIndex}`"
            role="tab"
            class="result-tab"
            :title="item.view.title"
            :aria-selected="
              item.tab.outcome.queryId === outcome?.queryId &&
              item.tab.setIndex === setIndex
            "
            @click="
              panel = 'results';
              emit(
                'selectTab',
                item.tab.outcome.result.resultId,
                item.tab.setIndex,
              );
            "
          >
            <span class="result-tab-heading">
              <span v-if="item.tab.pinned" aria-label="Pinned">📌</span>
              <span class="result-tab-name">{{ item.view.name }}</span>
              <span class="result-tab-time">{{ item.view.time }}</span>
            </span>
            <span class="result-tab-detail">
              {{ item.view.rows }} · {{ item.view.duration }}
              <span v-if="item.view.partial" class="result-tab-partial"
                >Partial</span
              >
              <span v-else-if="item.view.running">Running</span>
              <span v-else-if="item.view.cleared">Cleared</span>
            </span>
          </button>
        </div>
        <button
          v-if="selectedTab"
          class="secondary-button result-pin"
          :aria-label="selectedTab.pinned ? 'Unpin result' : 'Pin result'"
          :aria-pressed="selectedTab.pinned"
          @click="
            emit(
              'pinTab',
              selectedTab.outcome.result.resultId,
              selectedTab.setIndex,
            )
          "
        >
          {{ selectedTab.pinned ? "Unpin" : "Pin" }}
        </button>
      </div>
      <span class="output-status">{{ outputStatus }}</span>
    </div>
    <div
      v-if="outcome && incomplete"
      class="result-summary"
      :class="{ 'result-incomplete': incomplete }"
    >
      <span>{{ outcome.message }}</span>
      <span v-if="incomplete && result?.rowsRetained"
        >Only {{ formatRows(result.rowsRetained) }} are available. Export loaded
        rows saves only these rows.</span
      >
      <a
        v-if="
          outcome.exportSource &&
          (outcome.status === 'truncated' || result?.limitReason)
        "
        href="#query-export"
        @click.prevent="openFullExport"
        >Execute query and export all rows</a
      >
      <span v-if="result?.limitReason">Try a narrower query to see more.</span>
    </div>
    <template v-if="panel === 'results'">
      <div
        v-if="result?.status === 'evicted'"
        class="output-empty"
        role="tabpanel"
        aria-label="Results"
      >
        <p>Results were cleared. Run the query again.</p>
      </div>
      <div
        v-else-if="page && page.rows < 0 && !hasData"
        class="unloaded-table"
        role="tabpanel"
        aria-label="Results"
      >
        <ClauseBar
          :filter="page.filter"
          :order="page.order"
          :busy="busy"
          @filter="emit('filter', $event)"
          @order="emit('order', $event)"
        />
        <div class="output-empty">
          <h2>Data not loaded</h2>
          <p>
            Rows {{ formatCount(page.offset + 1) }}–{{
              formatCount(page.offset + page.size)
            }}
            · {{ formatCount(page.size) }} rows per page
          </p>
          <button :disabled="busy || !canLoad" @click="emit('load')">
            Load data
          </button>
        </div>
        <div class="pager" role="group" aria-label="Result pages">
          <button
            aria-label="First page"
            :disabled="busy || page.offset === 0"
            @click="emit('goto', 0)"
          >
            |‹
          </button>
          <button
            aria-label="Previous page"
            :disabled="busy || page.offset === 0"
            @click="emit('goto', Math.max(0, page.offset - page.size))"
          >
            ‹
          </button>
          <span class="pager-range"
            >{{ formatCount(page.offset + 1) }}–{{
              formatCount(page.offset + page.size)
            }}</span
          >
          <button
            aria-label="Next page"
            :disabled="busy"
            @click="emit('goto', page.offset + page.size)"
          >
            ›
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
                {{ formatCount(size) }}
              </option>
            </select>
          </label>
        </div>
      </div>
      <template v-else-if="hasData && result">
        <div class="result-actions">
          <span>{{ formatRows(result.sets[setIndex]?.rowCount ?? 0) }}</span>
          <span>{{
            formatColumns(result.sets[setIndex]?.columns.length ?? 0)
          }}</span>
          <span v-if="exportMessage" role="status">{{ exportMessage }}</span>
          <span v-if="importMessage" role="status">{{ importMessage }}</span>
          <button
            class="secondary-button result-find-toggle"
            title="Find in results (⌘F)"
            :aria-pressed="findOpen"
            :disabled="previewing"
            @click="findOpen ? closeFind() : openFind()"
          >
            Find
          </button>
          <button
            v-if="importable"
            class="secondary-button"
            :disabled="importBusy || !!importDisabledReason"
            :title="
              importDisabledReason || 'Import CSV into this PostgreSQL table'
            "
            @click="chooseCsv"
          >
            {{ importBusy ? "Reading CSV…" : "Import CSV" }}
          </button>
          <button
            v-if="page && edits?.state === 'editable' && setIndex === 0"
            class="secondary-button"
            :disabled="busy || edits.submitting"
            @click="edits.addRow()"
          >
            Add row
          </button>
          <div
            ref="exportRoot"
            class="result-export"
            @keydown.esc.prevent="escapeExportMenu()"
            @keydown.down.prevent="
              exportMenuOpen ? moveExportMenu(1) : openExportMenu()
            "
            @keydown.up.prevent="
              exportMenuOpen ? moveExportMenu(-1) : openExportMenu()
            "
            @focusout="exportFocusOut"
          >
            <button
              ref="exportTrigger"
              class="secondary-button"
              aria-haspopup="menu"
              :aria-expanded="exportMenuOpen"
              :disabled="!!busyAction || previewing"
              @click="toggleExportMenu"
            >
              {{
                busyAction === "copy"
                  ? "Copying…"
                  : busyAction
                    ? "Exporting…"
                    : "Export loaded rows"
              }}
              <span aria-hidden="true">▾</span>
            </button>
            <div
              v-if="exportMenuOpen"
              ref="exportMenu"
              class="menu"
              role="menu"
              aria-label="Export options"
            >
              <button
                class="menu-item"
                role="menuitem"
                @click="chooseExport('csv')"
              >
                CSV
              </button>
              <button
                class="menu-item"
                role="menuitem"
                @click="chooseExport('json')"
              >
                JSON
              </button>
              <button
                class="menu-item"
                role="menuitem"
                @click="chooseExport('copy')"
              >
                Copy to clipboard
              </button>
            </div>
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
        <EditBar v-if="page && edits && !previewing" :edits="edits" />
        <div
          v-if="findOpen"
          class="result-find"
          role="search"
          aria-label="Find in results"
        >
          <input
            ref="findInput"
            type="search"
            aria-label="Find in results"
            placeholder="Find in results"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            :value="findTerm"
            @input="onFindInput"
            @keydown.enter.exact.prevent="findNext(1)"
            @keydown.shift.enter.prevent="findNext(-1)"
            @keydown.esc.prevent.stop="closeFind"
          />
          <button
            class="icon-button"
            aria-label="Previous match"
            title="Previous match (⇧Enter)"
            :disabled="!findTerm"
            @click="findNext(-1)"
          >
            ↑</button
          ><button
            class="icon-button"
            aria-label="Next match"
            title="Next match (Enter)"
            :disabled="!findTerm"
            @click="findNext(1)"
          >
            ↓
          </button>
          <span class="result-find-status" role="status">{{ findStatus }}</span>
          <button
            class="icon-button"
            aria-label="Close find"
            title="Close (Esc)"
            @click="closeFind"
          >
            ×
          </button>
        </div>
        <div class="grid-panel" role="tabpanel" aria-label="Results">
          <ResultGrid
            ref="grid"
            :key="`${result.resultId}:${setIndex}`"
            :result="result"
            :set-index="setIndex"
            :row-offset="page && setIndex === 0 ? page.offset : 0"
            :sortable="!!page && setIndex === 0"
            :sort="setIndex === 0 ? sort : null"
            :engine="outcome!.session.engine"
            :table-name="page && setIndex === 0 ? page.source.from : undefined"
            :edits="page && setIndex === 0 ? edits : null"
            :find-term="findOpen ? findTerm : ''"
            @selection="selectedRange"
            @sort="emit('sort', $event)"
            @open-row="emit('openRow', $event)"
          />
          <!-- Floating over the grid, as DataGrip's own pager is. The grid
               scrolls underneath it, so nothing is permanently covered. -->
          <div
            v-if="page && page.rows >= 0"
            class="pager"
            role="group"
            aria-label="Result pages"
          >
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
                  {{ formatCount(size) }}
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
    <div
      v-else-if="panel === 'analysis'"
      class="analysis-panel"
      role="tabpanel"
      :aria-label="
        analysisOutcome?.session.engine === 'postgresql'
          ? 'PostgreSQL analysis'
          : 'ClickHouse analysis'
      "
    >
      <template v-if="analysisOutcome?.session.engine === 'postgresql'">
        <div class="analysis-heading">
          <strong>PostgreSQL execution plan</strong>
          <button
            class="secondary-button"
            :disabled="busy || postgresBusy"
            @click="runPostgresAnalysis"
          >
            {{ postgresBusy ? "Analyzing…" : "Run EXPLAIN ANALYZE" }}
          </button>
        </div>
        <p class="analysis-source">
          This runs the query again in a separate read-only connection. Temp
          tables, uncommitted changes and session settings may differ. Analysis
          is limited to 30 seconds. SELECT functions can still have external
          effects.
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
              ><strong>{{
                formatMillis(postgresPlan.executionMs ?? 0)
              }}</strong>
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
      <template v-else>
        <div v-if="analysisBusy && !analysis" role="status">
          Loading ClickHouse analysis…
        </div>
        <div v-else-if="analysisError && !analysis" role="alert">
          {{ analysisError }}
          <button class="secondary-button" @click="refreshAnalysis">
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
              @click="refreshAnalysis"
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
              ><strong
                >{{ formatCount(analysis.metrics.durationMs) }} ms</strong
              >
            </div>
          </div>
          <p v-else class="analysis-note">{{ analysis.metricsNote }}</p>
          <p class="analysis-source">
            Statistics from this server's system.query_log for the selected
            query.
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
    <div v-else class="messages-panel" role="tabpanel" aria-label="Messages">
      <template v-if="messageOutcome">
        <p v-if="!messageOutcome.messages?.length">
          {{
            messageOutcome.status === "completed"
              ? "No messages."
              : messageOutcome.message
          }}
        </p>
        <article
          v-for="(message, index) in messageOutcome.messages"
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
            messageOutcome.messages?.some(
              (m) => m.kind === 'error' && m.position !== null,
            )
          "
        >
          SQL changed since execution. Error positions are no longer
          highlighted.
        </p>
        <p v-if="messageOutcome.messagesTruncated">
          More messages are unavailable.
        </p>
      </template>
      <div v-else class="output-empty">
        <h2>No messages yet</h2>
        <p>Query status, timing and database messages will appear here.</p>
      </div>
    </div>
  </section>
  <CsvImportDialog
    v-if="importPreview && importTarget && edits?.info"
    :preview="importPreview"
    :target="importTarget"
    :info="edits.info"
    @close="importPreview = null"
    @imported="csvImported"
  />
</template>
