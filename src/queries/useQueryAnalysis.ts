import { computed, onScopeDispose, ref, watch, type Ref } from "vue";
import { invokeCommand } from "../ipc/commands";
import { errorText } from "../connections/errors";
import { analysisApi, type ClickHouseAnalysis } from "./analysis";
import {
  buildPostgresPlan,
  postgresAnalysisApi,
  type PostgresPlan,
} from "./postgresAnalysis";
import type { QueryOutcome } from "./sessions";

export type QueryOutputPanel = "results" | "chart" | "messages" | "analysis";
export interface QueryAnalysisApi {
  load: typeof analysisApi.load;
  run: typeof postgresAnalysisApi.run;
}

export function useQueryAnalysis(options: {
  tabId: () => string;
  outcome: () => QueryOutcome | null;
  latestExecution: () => QueryOutcome | null;
  busy: () => boolean;
  panel: Ref<QueryOutputPanel>;
  api?: QueryAnalysisApi;
}) {
  const api = options.api ?? {
    load: analysisApi.load,
    run: postgresAnalysisApi.run,
  };
  const analysisOutcome = computed(() => {
    const selected = options.outcome() ?? options.latestExecution();
    return selected &&
      selected.analysisAvailable &&
      selected.session.connected &&
      (selected.status === "completed" || selected.status === "truncated")
      ? selected
      : null;
  });
  const analysis = ref<ClickHouseAnalysis | null>(null);
  const analysisBusy = ref(false);
  const analysisError = ref("");
  const postgresPlan = ref<PostgresPlan | null>(null);
  const postgresBusy = ref(false);
  const postgresError = ref("");
  const redshiftPlan = ref<string[] | null>(null);
  const redshiftBusy = ref(false);
  const redshiftError = ref("");
  let generation = 0;
  let analysisRetry: ReturnType<typeof setTimeout> | undefined;
  let analysisRetryCount = 0;

  function stopAnalysisRetry() {
    clearTimeout(analysisRetry);
    analysisRetry = undefined;
  }

  async function openAnalysis() {
    options.panel.value = "analysis";
    if (analysisOutcome.value?.session.engine !== "clickhouse") return;
    analysisRetryCount = 0;
    await loadAnalysis();
  }

  async function runPostgresAnalysis() {
    const selected = analysisOutcome.value;
    if (
      selected?.session.engine !== "postgresql" ||
      postgresBusy.value ||
      options.busy()
    )
      return;
    const token = generation;
    postgresBusy.value = true;
    postgresError.value = "";
    postgresPlan.value = null;
    try {
      const raw = await api.run(options.tabId(), selected.queryId);
      if (token === generation) postgresPlan.value = buildPostgresPlan(raw);
    } catch (error) {
      if (token === generation) postgresError.value = errorText(error);
    } finally {
      if (token === generation) postgresBusy.value = false;
    }
  }

  async function runRedshiftAnalysis() {
    const selected = analysisOutcome.value;
    if (
      selected?.session.engine !== "redshift" ||
      redshiftBusy.value ||
      options.busy()
    )
      return;
    const token = generation;
    redshiftBusy.value = true;
    redshiftError.value = "";
    redshiftPlan.value = null;
    try {
      const lines = await invokeCommand("analyze_redshift_query", {
        tabId: options.tabId(),
        queryId: selected.queryId,
      });
      if (token === generation) redshiftPlan.value = lines;
    } catch (error) {
      if (token === generation) redshiftError.value = errorText(error);
    } finally {
      if (token === generation) redshiftBusy.value = false;
    }
  }

  function refreshAnalysis() {
    analysisRetryCount = 0;
    void loadAnalysis();
  }

  async function loadAnalysis() {
    stopAnalysisRetry();
    const selected = analysisOutcome.value;
    if (
      selected?.session.engine !== "clickhouse" ||
      analysisBusy.value ||
      options.busy() ||
      options.panel.value !== "analysis"
    )
      return;
    const token = generation;
    analysisBusy.value = true;
    analysisError.value = "";
    try {
      const received = await api.load(options.tabId(), selected.queryId);
      if (token === generation) {
        analysis.value = received;
        if (
          received.metricsPending &&
          options.panel.value === "analysis" &&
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

  function resetAnalysis() {
    generation++;
    analysis.value = null;
    analysisBusy.value = false;
    analysisError.value = "";
    postgresPlan.value = null;
    postgresBusy.value = false;
    postgresError.value = "";
    redshiftPlan.value = null;
    redshiftBusy.value = false;
    redshiftError.value = "";
    analysisRetryCount = 0;
    stopAnalysisRetry();
  }

  watch(options.panel, (value) => {
    if (value !== "analysis") stopAnalysisRetry();
  });
  onScopeDispose(stopAnalysisRetry);

  return {
    analysisOutcome,
    analysis,
    analysisBusy,
    analysisError,
    postgresPlan,
    postgresBusy,
    postgresError,
    openAnalysis,
    refreshAnalysis,
    runPostgresAnalysis,
    redshiftPlan,
    redshiftBusy,
    redshiftError,
    runRedshiftAnalysis,
    resetAnalysis,
  };
}
