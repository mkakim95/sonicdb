<script setup lang="ts">
import OverflowActions from "./OverflowActions.vue";
import ToolIcon from "./ToolIcon.vue";
import { stageFilter, tableView } from "../queries/tableViewState";
import {
  keys,
  runningHint,
  shortcutLabel,
  sqlEntryHint,
} from "../platform/shortcutLabels";
import { writeClipboardText } from "../platform/clipboard";
import {
  computed,
  defineAsyncComponent,
  onBeforeUnmount,
  ref,
  toRaw,
  useTemplateRef,
  watch,
} from "vue";
import type {
  QueryMessage,
  QueryOutcome,
  ResultTab,
} from "../queries/sessions";
import { resultTabPresentation } from "../queries/resultTabPresentation";
import { readGridCopy } from "../queries/gridCopyRead";
import { formatColumns, formatCount, formatRows } from "../formatCount";
import { orderSort, type PageState } from "../queries/paging";
import ClauseBar from "./ClauseBar.vue";
import EditBar from "./EditBar.vue";
import type { GridEdits } from "../queries/useTableEdits";
import type { RowTarget } from "../queries/references";
import ResultGrid from "./ResultGrid.vue";
import type { GridBounds } from "../queries/gridCopy";
import type { CsvImportTarget } from "../queries/csvImport";
import { useCsvResultImport } from "../queries/useCsvResultImport";
import { useLoadedResultExport } from "./useLoadedResultExport";
import ResultPager from "./ResultPager.vue";
import CsvImportDialog from "./CsvImportDialog.vue";
import {
  numericSummaryType,
  summarizeSelection,
  type SelectionSummary,
} from "../queries/selectionSummary";
import {
  useQueryAnalysis,
  type QueryOutputPanel,
} from "../queries/useQueryAnalysis";
import { useResultSearch } from "../queries/useResultSearch";
import { resultSortPending } from "../queries/localResultSort";
import QueryAnalysisPanel from "./QueryAnalysisPanel.vue";
import type { QueryExportSource } from "../queries/fullExport";

const ResultChartPanel = defineAsyncComponent(
  () => import("./ResultChartPanel.vue"),
);
const props = defineProps<{
  compact: boolean;
  tabId: string;
  expanded?: boolean;
  outcome: QueryOutcome | null;
  latestExecution: QueryOutcome | null;
  tabs: ResultTab[];
  selectedSetIndex: number;
  busy: boolean;
  orderError?: string;
  canNavigate: (message: QueryMessage) => boolean;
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
  navigate: [message: QueryMessage];
  toggleExpand: [];
  /** Draw the page starting at this row offset. */
  goto: [offset: number];
  resize: [size: number];
  /** Ask the server for the exact row count; `last` also jumps to the end. */
  count: [last: boolean];
  /** Cycle the sort on this column: ascending, descending, none. */
  sort: [column: string];
  /** Run the relation again with this `WHERE`, or this `ORDER BY`. */
  clauses: [{ filter: string; order: string }];
  filter: [clause: string];
  order: [clause: string];
  stabilizeOrder: [];
  openRow: [target: RowTarget];
  selectTab: [resultId: string, setIndex: number];
  closeTab: [resultId: string, setIndex: number];
  pinTab: [resultId: string, setIndex: number];
  selectionSummary: [summary: SelectionSummary | null];
  load: [];
  imported: [];
  exportQuery: [source: QueryExportSource];
}>();
// Keep drafts through the temporary absence of a result while a query runs.
// Only a changed applied clause replaces its own draft; a new owner replaces both.
const clauseDraft = ref({ filter: "", order: "" });
watch(
  () => [props.page, props.page?.filter, props.page?.order],
  () => {
    if (props.page) clauseDraft.value = tableView(props.page).draft;
  },
  { immediate: true },
);
const filterOpen = ref(false);
const pending = computed(
  () =>
    !!props.page &&
    (clauseDraft.value.filter !== props.page.filter ||
      clauseDraft.value.order !== props.page.order),
);
watch(
  pending,
  (dirty) => {
    if (dirty) filterOpen.value = true;
  },
  { immediate: true },
);
const applied = computed(() =>
  [
    props.page?.filter && "WHERE " + props.page.filter,
    props.page?.order && "ORDER BY " + props.page.order,
  ]
    .filter(Boolean)
    .join("  "),
);
function openFullExport() {
  if (props.outcome?.exportSource)
    emit("exportQuery", props.outcome.exportSource);
}
/** The arrow a header may draw, which is the `ORDER BY` in effect whenever
 *  that clause is one plain column. */
const sort = computed(() => (props.page ? orderSort(props.page.order) : null));
const panel = ref<QueryOutputPanel>("results");
const {
  analysisOutcome,
  analysis,
  analysisBusy,
  analysisError,
  postgresPlan,
  postgresBusy,
  postgresError,
  redshiftPlan,
  redshiftBusy,
  redshiftError,
  runRedshiftAnalysis,
  openAnalysis,
  refreshAnalysis,
  runPostgresAnalysis,
  resetAnalysis,
} = useQueryAnalysis({
  tabId: () => props.tabId,
  outcome: () => props.outcome,
  latestExecution: () => props.latestExecution,
  busy: () => props.busy,
  panel,
});
const analysisDisabled = computed(() => props.busy || !analysisOutcome.value);
const panelTabStop = computed(() =>
  (panel.value === "analysis" && analysisDisabled.value) ||
  (panel.value === "chart" && !chartSet.value)
    ? "results"
    : panel.value,
);

function navigateTabList(event: KeyboardEvent) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (
    !(event.currentTarget instanceof HTMLElement) ||
    !(event.target instanceof HTMLButtonElement)
  )
    return;

  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(
      'button[role="tab"]:enabled',
    ),
  );
  const index = buttons.indexOf(event.target);
  if (index === -1) return;

  event.preventDefault();
  const step = event.key === "ArrowLeft" ? -1 : 1;
  const next = buttons[(index + step + buttons.length) % buttons.length];
  if (next && next !== event.target) {
    next.click();
    next.focus();
  }
}

const setIndex = ref(0);
const inspectorOpen = defineModel<boolean>("inspectorOpen", { required: true });
const inspectorWidth = defineModel<number>("inspectorWidth", {
  required: true,
});
const result = computed(() => props.outcome?.result);
const previewing = computed(() => props.outcome?.status === "running");

const {
  csvImport,
  importBusy,
  importMessage,
  importable,
  chooseCsv,
  csvImported,
} = useCsvResultImport(props, setIndex, () => emit("imported"));
const { busyAction, exportMessage, chooseExport, resetLoadedExport } =
  useLoadedResultExport({
    edits: () => (setIndex.value === 0 ? props.edits : null),
    result,
    outcome: computed(() => props.outcome),
    previewing,
    setIndex,
  });

const grid = useTemplateRef<InstanceType<typeof ResultGrid>>("grid");
const hiddenColumnCount = computed(() => grid.value?.hiddenColumnCount ?? 0);
const limitedLocalSort = computed(
  () =>
    !!grid.value?.locallySorted &&
    (result.value?.status === "truncated" ||
      !!result.value?.limitReason ||
      props.outcome?.status === "truncated"),
);
const findInput = useTemplateRef<HTMLInputElement>("findInput");
const {
  findOpen,
  findTerm,
  findStatus,
  openFind,
  closeFind,
  findNext,
  onFindInput,
  resetSearch,
} = useResultSearch({
  result: () => result.value,
  setIndex: () => setIndex.value,
  hasData: () => hasData.value,
  previewing: () => previewing.value,
  panel: () => panel.value,
  grid: () => grid.value,
  input: () => findInput.value,
});
function onLocalSorted() {
  resetSearch();
  if (findOpen.value && findTerm.value) void findNext(0);
}
let selectionToken = 0;
let selectionDebounce: ReturnType<typeof setTimeout> | undefined;
function cancelSelectionSummary() {
  clearTimeout(selectionDebounce);
  selectionDebounce = undefined;
  selectionToken++;
}
onBeforeUnmount(cancelSelectionSummary);
watch(
  [() => props.tabId, () => result.value?.resultId, setIndex, panel],
  () => {
    selectedRange(null);
  },
  { flush: "sync" },
);
function selectedRange(bounds: GridBounds | null) {
  cancelSelectionSummary();
  if (!bounds || !result.value) return emit("selectionSummary", null);
  const count = (bounds.rowEnd - bounds.rowStart) * bounds.columns.length;
  emit("selectionSummary", { count, sum: null, average: null });
  const set = setIndex.value;
  const schema = result.value.sets[set];
  if (!count || count > 10_000 || !schema || bounds.rowEnd > schema.rowCount)
    return;
  const columns = bounds.columns.filter((column) =>
    numericSummaryType(schema.columns[column]?.nativeType ?? ""),
  );
  if (!columns.length) return;
  const types = columns.map((column) => schema.columns[column]!.nativeType);
  const id = result.value.resultId;
  const token = selectionToken;
  selectionDebounce = setTimeout(async () => {
    selectionDebounce = undefined;
    try {
      const rows = await readGridCopy(
        id,
        set,
        schema.rowCount,
        schema.columns,
        { ...bounds, columns },
      );
      if (token === selectionToken) {
        const summary = summarizeSelection(rows, types);
        emit("selectionSummary", { ...summary, count });
      }
    } catch {
      /* A large exact value can exceed the copy limit; count remains useful. */
    }
  }, 120);
}
defineExpose({
  openFind,
  commitCellEdit: () => grid.value?.commitCellEdit(),
  deferInspectorDiscard: (action: () => void) =>
    grid.value?.deferInspectorDiscard(action) ?? false,
  exportLoaded: chooseExport,
  get canExportLoaded() {
    return hasData.value && !previewing.value && !busyAction.value;
  },
});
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
    selectedRange(null);
    resetSearch();
    setIndex.value = props.selectedSetIndex;
    resetAnalysis();
    resetLoadedExport();
    // A new failure opens Messages; selecting a retained result opens its grid.
    const newExecution = !previous || finishedId !== previous[2];
    panel.value =
      newExecution && props.latestExecution?.status === "failed"
        ? "messages"
        : "results";
  },
  { immediate: true },
);
// The result descriptor is refreshed on activation. The outcome itself
// stays with its retained result tabs and identifies which reads were pages.
const openDataResults = new WeakSet<QueryOutcome>();
watch(
  [() => props.outcome, () => props.page, previewing],
  ([outcome, page, running]) => {
    if (outcome && page && !running) openDataResults.add(toRaw(outcome));
  },
  { immediate: true },
);
const copyMessageStatus = ref("");
async function copyMessage(text: string) {
  try {
    await writeClipboardText(Promise.resolve(text));
    copyMessageStatus.value = "Message copied.";
  } catch {
    copyMessageStatus.value = "Could not copy message.";
  }
}
const messageOutcome = computed(() => props.latestExecution ?? props.outcome);
const selectedTab = computed(() =>
  props.tabs.find(
    (tab) =>
      tab.outcome.queryId === props.outcome?.queryId &&
      tab.setIndex === setIndex.value,
  ),
);
const resultTabStop = computed(() => selectedTab.value ?? props.tabs[0]);
const tabItems = computed(() =>
  props.tabs.map((tab) => {
    const view = computed(() => resultTabPresentation(tab));
    return {
      tab,
      get view() {
        return view.value;
      },
    };
  }),
);
const hasData = computed(
  () =>
    !!result.value &&
    result.value.status !== "evicted" &&
    result.value.sets.length > 0,
);
const chartSet = computed(() => {
  const set =
    hasData.value && !previewing.value && result.value?.sets[setIndex.value];
  return set && set.columns.length ? set : null;
});
const chartKey = computed(() => `${result.value?.resultId}:${setIndex.value}`);
const openedChart = ref("");
function openChart() {
  openedChart.value = chartKey.value;
  panel.value = "chart";
}
const chartPartial = computed(() => {
  if (
    result.value?.limitReason ||
    result.value?.status === "truncated" ||
    props.outcome?.status === "truncated"
  )
    return "truncated";
  return props.outcome?.status === "completed" &&
    result.value?.status === "completed"
    ? null
    : "incomplete";
});
watch(chartSet, (set) => {
  if (!set && panel.value === "chart") panel.value = "results";
});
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
        : props.latestExecution
          ? "No result selected"
          : "No query executed";
  const rows = formatRows(outcome.rowsSeen);
  const summary = `${rows} · ${formatCount(outcome.elapsedMs)} ms`;
  if (outcome.status === "completed") return summary;
  if (outcome.status === "running") return `Running · ${rows}`;
  const state = {
    cancelled: "Canceled",
    timedOut: "Timed out",
    truncated: "Incomplete",
    failed: "Failed",
  }[outcome.status];
  return `${state} · ${summary}`;
});
</script>
<template>
  <section class="result-region" aria-label="Query output">
    <div
      class="output-header"
      :class="{
        'many-results': tabs.length > 1,
        'single-result': tabs.length === 1,
      }"
    >
      <div role="tablist" aria-label="Output panels" @keydown="navigateTabList">
        <button
          role="tab"
          :aria-selected="panel === 'results'"
          :tabindex="panelTabStop === 'results' ? 0 : -1"
          @click="panel = 'results'"
        >
          Results
        </button>
        <button
          role="tab"
          :aria-selected="panel === 'chart'"
          :tabindex="panelTabStop === 'chart' ? 0 : -1"
          :disabled="!chartSet"
          @click="openChart"
        >
          Chart
        </button>
        <button
          role="tab"
          :aria-selected="panel === 'messages'"
          :tabindex="panelTabStop === 'messages' ? 0 : -1"
          @click="panel = 'messages'"
        >
          Messages<span
            v-if="messageOutcome?.messages?.some((m) => m.kind === 'error')"
            class="message-error-dot"
            aria-label="Errors present"
          ></span
          ><span v-if="messageOutcome?.messages?.length">
            ({{ messageOutcome.messages.length }})</span
          >
        </button>
        <button
          role="tab"
          :title="
            !analysisOutcome
              ? 'Analysis is unavailable for this result'
              : undefined
          "
          :aria-selected="panel === 'analysis'"
          :tabindex="panelTabStop === 'analysis' ? 0 : -1"
          :disabled="analysisDisabled"
          @click="openAnalysis"
        >
          Analysis
        </button>
      </div>
      <div v-if="tabs.length" class="result-tabs-row">
        <div
          class="result-tabs"
          role="tablist"
          aria-label="Query result tabs"
          @keydown="navigateTabList"
        >
          <div
            v-for="item in tabItems"
            :key="`${item.tab.outcome.queryId}:${item.tab.setIndex}`"
            v-memo="[
              item.view,
              item.tab.pinned,
              item.tab === selectedTab,
              item.tab === resultTabStop,
              edits?.submitting,
            ]"
            class="result-tab-item"
          >
            <button
              role="tab"
              class="result-tab"
              :title="item.view.title"
              :aria-selected="item.tab === selectedTab"
              :tabindex="item.tab === resultTabStop ? 0 : -1"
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
                <svg
                  v-if="item.tab.pinned"
                  width="12"
                  height="12"
                  viewBox="0 0 16 16"
                  role="img"
                  aria-label="Pinned"
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path d="m9 2 5 5-2 1-2 3-5-5 3-2z M7.5 8.5 3 13" />
                </svg>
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
            <button
              class="result-tab-close"
              :aria-label="`Close result ${item.view.name}`"
              :title="
                item.view.running
                  ? 'This result is still running'
                  : `Close result ${item.view.name}`
              "
              :disabled="item.view.running || edits?.submitting"
              @click="
                emit(
                  'closeTab',
                  item.tab.outcome.result.resultId,
                  item.tab.setIndex,
                )
              "
            >
              ×
            </button>
          </div>
        </div>
        <button
          v-if="selectedTab"
          :title="selectedTab.pinned ? 'Unpin result' : 'Pin result'"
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
          <ToolIcon name="pin" />
        </button>
      </div>
      <span
        class="output-status"
        :class="{ 'sr-only': outcome?.status === 'completed' && !!tabs.length }"
        >{{ outputStatus }}</span
      >
      <div
        v-if="
          panel === 'results' &&
          hasData &&
          result &&
          result.status !== 'evicted'
        "
        class="result-tools"
      >
        <button
          class="secondary-button result-find-toggle"
          aria-label="Find"
          :title="shortcutLabel('find', 'Find in loaded rows')"
          :aria-pressed="findOpen"
          :disabled="previewing"
          @click="findOpen ? closeFind() : openFind()"
        >
          <ToolIcon name="find" /><span class="tool-label">Find</span>
        </button>
        <button
          v-if="page"
          class="secondary-button"
          :aria-expanded="filterOpen"
          :aria-pressed="filterOpen || !!applied || pending"
          title="Filter and order"
          aria-label="Filter"
          @click="filterOpen = !filterOpen"
        >
          <ToolIcon name="filter" /><span class="tool-label">Filter</span>
        </button>
        <OverflowActions :compact="compact" label="More result actions">
          <button
            class="secondary-button"
            :disabled="previewing"
            @click="grid?.openColumns()"
            :aria-label="
              hiddenColumnCount
                ? 'Columns · ' + formatCount(hiddenColumnCount) + ' hidden'
                : 'Columns'
            "
            :title="
              formatColumns(result.sets[setIndex]?.columns.length ?? 0) +
              (hiddenColumnCount
                ? ' · ' + formatCount(hiddenColumnCount) + ' hidden'
                : '')
            "
            :class="{ 'has-hidden-columns': hiddenColumnCount }"
          >
            <ToolIcon name="columns" /><span class="tool-label">
              Columns<template v-if="hiddenColumnCount">
                · {{ formatCount(hiddenColumnCount) }} hidden</template
              >
            </span>
          </button>
          <button
            class="secondary-button"
            :disabled="
              previewing ||
              (!result.sets[setIndex]?.rowCount && !edits?.inserts.length)
            "
            @click="grid?.openRowView()"
            title="Row view"
            aria-label="Row view"
          >
            <ToolIcon name="row" /><span class="tool-label"> Row view </span>
          </button>
          <button
            class="secondary-button"
            :aria-pressed="inspectorOpen"
            :disabled="
              !inspectorOpen &&
              (previewing ||
                (!result.sets[setIndex]?.rowCount && !edits?.inserts.length))
            "
            @click="grid?.toggleInspector()"
            title="Inspector"
            aria-label="Inspector"
          >
            <ToolIcon name="inspector" /><span class="tool-label">
              Inspector
            </span>
          </button>
          <button
            v-if="importable"
            class="secondary-button"
            :disabled="importBusy || !!importDisabledReason"
            :title="importDisabledReason || 'Import CSV into this table'"
            @click="chooseCsv"
            aria-label="Import CSV"
          >
            <ToolIcon name="upload" /><span class="tool-label">
              {{ importBusy ? "Reading CSV…" : "Import CSV" }}
            </span>
          </button>
          <button
            v-if="page && edits?.state === 'editable' && setIndex === 0"
            class="secondary-button"
            :disabled="busy || edits.submitting"
            @click="grid?.addNewRow()"
            title="Add row"
            aria-label="Add row"
          >
            <ToolIcon name="add" /><span class="tool-label"> Add row </span>
          </button>
        </OverflowActions>
      </div>
      <button
        class="panel-action"
        :aria-pressed="expanded"
        :title="expanded ? 'Restore results' : 'Expand results'"
        :aria-label="expanded ? 'Restore results' : 'Expand results'"
        @click="emit('toggleExpand')"
      >
        <ToolIcon :name="expanded ? 'restore' : 'expand'" />
      </button>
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
        <template v-if="busy">
          <h2>Running query…</h2>
          <p>{{ runningHint() }}</p>
        </template>
        <p v-else>Results were cleared. Run the query again.</p>
      </div>
      <div
        v-else-if="page && (page.rows < 0 || !outcome) && !hasData"
        class="unloaded-table"
        role="tabpanel"
        aria-label="Results"
      >
        <ClauseBar
          :key="`${tabId}:${page.source.nodeId}`"
          v-model:draft="clauseDraft"
          :view="tableView(page)"
          :columns="result?.sets[setIndex]?.columns ?? edits?.info?.columns"
          :engine="page.source.engine"
          @clauses="emit('clauses', $event)"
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
        <ResultPager
          unloaded
          :page="page"
          :busy="busy"
          @goto="emit('goto', $event)"
          @resize="emit('resize', $event)"
        />
      </div>
      <template v-else-if="hasData && result">
        <div
          v-if="
            limitedLocalSort || exportMessage || importMessage || busyAction
          "
          class="result-actions"
          role="group"
        >
          <span v-if="limitedLocalSort" class="result-sort-scope" role="status"
            >Local sort · Loaded rows only</span
          >
          <span v-if="exportMessage" role="status">{{ exportMessage }}</span>
          <span v-if="importMessage" role="status">{{ importMessage }}</span>

          <span v-if="busyAction" role="status">{{
            busyAction === "copy" ? "Copying…" : "Exporting…"
          }}</span>
        </div>
        <button
          v-if="page && !filterOpen && (applied || pending)"
          class="applied-filter"
          :title="applied"
          @click="filterOpen = true"
        >
          <span>{{ applied || "Filters" }}</span
          ><strong v-if="pending">Not applied</strong>
        </button>
        <!-- Filtering and ordering belong to a tab whose statement the pager
             owns; a statement the user typed is read, never rewritten. -->
        <ClauseBar
          v-if="page && filterOpen"
          :key="`${tabId}:${page.source.nodeId}`"
          v-model:draft="clauseDraft"
          :view="tableView(page)"
          :columns="result?.sets[setIndex]?.columns ?? edits?.info?.columns"
          :engine="page.source.engine"
          @clauses="emit('clauses', $event)"
          :filter="page.filter"
          :order="page.order"
          :busy="busy"
          @filter="emit('filter', $event)"
          @order="emit('order', $event)"
        />
        <EditBar v-if="edits && setIndex === 0 && !previewing" :edits="edits" />
        <p v-if="orderError" class="query-error" role="alert">
          {{ orderError }}
        </p>
        <div
          v-if="findOpen"
          class="result-find"
          role="search"
          aria-label="Find in loaded rows"
        >
          <input
            ref="findInput"
            type="search"
            aria-label="Find in loaded rows"
            placeholder="Find in loaded rows"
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
            :title="keys('Previous match (Shift+Enter)')"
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
            v-model:inspector-open="inspectorOpen"
            v-model:inspector-width="inspectorWidth"
            :result="result"
            :outcome-key="outcome!"
            :pin-key="page && setIndex === 0 ? page.source : outcome!"
            :from-open-data="openDataResults.has(toRaw(outcome!))"
            :set-index="setIndex"
            :row-offset="page && setIndex === 0 ? page.offset : 0"
            :previewing="previewing"
            :sortable="!!page && setIndex === 0"
            :sort="setIndex === 0 ? sort : null"
            :engine="outcome!.session.engine"
            :table-name="page && setIndex === 0 ? page.source.from : undefined"
            :edits="setIndex === 0 ? edits : null"
            :find-term="findOpen ? findTerm : ''"
            :filter-page="page"
            :draft="clauseDraft"
            @filter-value="
              page &&
              ($event.action === 'replace'
                ? emit('filter', $event.term)
                : stageFilter(tableView(page), $event.term))
            "
            @selection="selectedRange"
            @sort="emit('sort', $event)"
            @local-sorted="onLocalSorted"
            @open-row="emit('openRow', $event)"
          />
          <ResultPager
            v-if="page && page.rows >= 0"
            :page="page"
            :busy="busy"
            @goto="emit('goto', $event)"
            @resize="emit('resize', $event)"
            @count="emit('count', $event)"
            @stabilize-order="emit('stabilizeOrder')"
          />
        </div>
      </template>
      <div v-else class="output-empty" role="tabpanel" aria-label="Results">
        <h2>
          {{
            outcome
              ? "No tabular result"
              : busy
                ? "Running query…"
                : latestExecution
                  ? "No result open"
                  : "Your results will appear here"
          }}
        </h2>
        <p>
          {{
            outcome
              ? "See Messages for command details."
              : busy
                ? runningHint()
                : latestExecution
                  ? "Run a query to open a new result."
                  : sqlEntryHint()
          }}
        </p>
      </div>
    </template>
    <QueryAnalysisPanel
      v-else-if="panel === 'analysis'"
      :analysis-outcome="analysisOutcome"
      :busy="busy"
      :analysis="analysis"
      :analysis-busy="analysisBusy"
      :analysis-error="analysisError"
      :postgres-plan="postgresPlan"
      :postgres-busy="postgresBusy"
      :postgres-error="postgresError"
      :redshift-plan="redshiftPlan"
      :redshift-busy="redshiftBusy"
      :redshift-error="redshiftError"
      @run-redshift-analysis="runRedshiftAnalysis"
      @run-postgres-analysis="runPostgresAnalysis"
      @refresh-analysis="refreshAnalysis"
    />
    <div
      v-else-if="panel === 'messages'"
      class="messages-panel"
      role="tabpanel"
      aria-label="Messages"
    >
      <p v-if="copyMessageStatus" role="status">{{ copyMessageStatus }}</p>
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
              :disabled="!canNavigate(message)"
              @click="emit('navigate', message)"
            >
              Go to error
            </button>
          </div>
          <button class="secondary-button" @click="copyMessage(message.text)">
            Copy message
          </button>
          <pre>{{ message.text }}</pre>
          <small v-if="message.truncated">Message shortened.</small>
        </article>
        <p
          v-if="
            messageOutcome.messages?.some(
              (m) =>
                m.kind === 'error' && m.position !== null && !canNavigate(m),
            )
          "
        >
          Some error positions are no longer available in the editor.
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
    <ResultChartPanel
      v-if="chartSet && result && outcome && openedChart === chartKey"
      v-show="panel === 'chart'"
      :key="chartKey"
      :active="panel === 'chart'"
      :result-id="result.resultId"
      :set-index="setIndex"
      :set="chartSet"
      :page-offset="setIndex === 0 ? outcome.pageOffset : undefined"
      :sorting="resultSortPending(outcome, setIndex)"
      :partial="chartPartial"
    />
  </section>
  <CsvImportDialog
    v-if="csvImport"
    :key="csvImport.source.id"
    :source="csvImport.source"
    :target="csvImport.target"
    :info="csvImport.info"
    @close="csvImport = null"
    @imported="csvImported"
  />
</template>
