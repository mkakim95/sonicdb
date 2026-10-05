import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";
import type { ClickHouseAnalysis } from "../src/queries/analysis";
import type { QueryOutcome } from "../src/queries/sessions";
import {
  useQueryAnalysis,
  type QueryAnalysisApi,
  type QueryOutputPanel,
} from "../src/queries/useQueryAnalysis";

const scopes: ReturnType<typeof effectScope>[] = [];
afterEach(() => {
  scopes.splice(0).forEach((scope) => scope.stop());
  vi.clearAllTimers();
  vi.useRealTimers();
});

function outcome(
  queryId = "query-1",
  engine: QueryOutcome["session"]["engine"] = "clickhouse",
): QueryOutcome {
  return {
    queryId,
    status: "completed",
    elapsedMs: 8,
    rowsSeen: "1",
    message: "Completed",
    analysisAvailable: true,
    session: {
      profileId: "profile-1",
      engine,
      activity: "idle",
      transaction: "none",
      affinity: "clean",
      connected: true,
      queryId: null,
      transactionStartedAt: null,
      capabilities: [],
    },
    result: {
      resultId: `result-${queryId}`,
      status: "completed",
      sets: [],
      rowsRetained: 1,
      retainedBytes: 4,
      limitReason: null,
    },
    messages: [],
    messagesTruncated: false,
  };
}

function analysis(plan: string, pending = false): ClickHouseAnalysis {
  return {
    metrics: pending
      ? null
      : {
          durationMs: "8",
          readRows: "1",
          readBytes: "4",
          memoryBytes: "1024",
        },
    metricsPending: pending,
    metricsNote: pending ? "Query statistics are not available yet." : null,
    plan,
    planNote: null,
  };
}

const postgresPlan = [
  {
    Plan: {
      "Node Type": "Seq Scan",
      "Relation Name": "orders",
      "Actual Total Time": 6,
      "Actual Loops": 1,
      "Actual Rows": 20,
    },
    "Planning Time": 1,
    "Execution Time": 8,
  },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function mount(api: QueryAnalysisApi, selected = outcome()) {
  const scope = effectScope();
  scopes.push(scope);
  const current = ref<QueryOutcome | null>(selected);
  const latest = ref<QueryOutcome | null>(selected);
  const busy = ref(false);
  const panel = ref<QueryOutputPanel>("results");
  const controller = scope.run(() =>
    useQueryAnalysis({
      tabId: () => "sql-1",
      outcome: () => current.value,
      latestExecution: () => latest.value,
      busy: () => busy.value,
      panel,
      api,
    }),
  )!;
  return { ...controller, current, latest, busy, panel, scope };
}

describe("query analysis controller", () => {
  it("does not offer single-query ClickHouse analysis for a script", () => {
    const script = { ...outcome(), analysisAvailable: false };
    const view = mount({ load: vi.fn(), run: vi.fn() }, script);
    expect(view.analysisOutcome.value).toBeNull();
  });
  it("checks pending ClickHouse statistics at two-second intervals and stops after four retries", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const reads: { tabId: string; queryId: string; at: number }[] = [];
    const view = mount({
      load: async (tabId, queryId) => {
        reads.push({ tabId, queryId, at: Date.now() });
        return analysis(`Plan ${reads.length}`, true);
      },
      run: async () => postgresPlan,
    });
    await view.openAnalysis();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(reads).toEqual([{ tabId: "sql-1", queryId: "query-1", at: 0 }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(view.analysis.value?.plan).toBe("Plan 2");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads.map((read) => read.at)).toEqual([
      0, 2_000, 4_000, 6_000, 8_000,
    ]);
    expect(view.analysis.value?.plan).toBe("Plan 5");
    expect(view.analysisBusy.value).toBe(false);
  });

  it("keeps loaded analysis when hiding the panel and starts a new retry budget when reopened", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const view = mount({
      load: async () => analysis(`Plan ${++reads}`, true),
      run: async () => postgresPlan,
    });
    await view.openAnalysis();
    await vi.advanceTimersByTimeAsync(8_000);
    view.panel.value = "messages";
    await nextTick();
    expect(view.analysis.value?.plan).toBe("Plan 5");
    await view.openAnalysis();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(view.analysis.value?.plan).toBe("Plan 10");
    view.panel.value = "results";
    await nextTick();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reads).toBe(10);
  });

  it("stops queued retries outside Analysis and renews the retry budget on Refresh", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const view = mount({
      load: async () => analysis(`Plan ${++reads}`, true),
      run: async () => postgresPlan,
    });
    await view.openAnalysis();
    view.panel.value = "results";
    await nextTick();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads).toBe(1);
    expect(view.analysis.value?.plan).toBe("Plan 1");
    await view.openAnalysis();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(reads).toBe(6);
    view.refreshAnalysis();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(reads).toBe(11);
    expect(view.analysis.value?.plan).toBe("Plan 11");
  });

  it("cancels scheduled statistics checks on reset and scope disposal", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const view = mount({
      load: async () => analysis(`Plan ${++reads}`, true),
      run: async () => postgresPlan,
    });
    await view.openAnalysis();
    view.resetAnalysis();
    expect(view.analysis.value).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads).toBe(1);
    await view.openAnalysis();
    view.scope.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads).toBe(2);
  });

  it("does not let a retired ClickHouse response replace the next request or clear its busy state", async () => {
    const old = deferred<ClickHouseAnalysis>();
    const current = deferred<ClickHouseAnalysis>();
    const view = mount({
      load: (_tabId, queryId) =>
        queryId === "query-1" ? old.promise : current.promise,
      run: async () => postgresPlan,
    });
    const first = view.openAnalysis();
    view.current.value = outcome("query-2");
    view.resetAnalysis();
    const second = view.openAnalysis();
    old.resolve(analysis("Retired plan", true));
    await first;
    expect(view.analysis.value).toBeNull();
    expect(view.analysisBusy.value).toBe(true);
    current.resolve(analysis("Current plan"));
    await second;
    expect(view.analysis.value?.plan).toBe("Current plan");
    expect(view.analysisBusy.value).toBe(false);
  });

  it("ignores an analysis failure after its result has been reset", async () => {
    const reply = deferred<ClickHouseAnalysis>();
    const view = mount({
      load: () => reply.promise,
      run: async () => postgresPlan,
    });
    const request = view.openAnalysis();
    view.resetAnalysis();
    reply.reject(new Error("Connection refused"));
    await request;
    expect(view.analysisError.value).toBe("");
    expect(view.analysisBusy.value).toBe(false);
  });

  it("opens PostgreSQL analysis without running SQL and blocks explicit runs while the query is busy", async () => {
    const requests: [string, string][] = [];
    const view = mount(
      {
        load: async () => {
          throw new Error("PostgreSQL must not load ClickHouse analysis");
        },
        run: async (tabId, queryId) => {
          requests.push([tabId, queryId]);
          return postgresPlan;
        },
      },
      outcome("postgres-1", "postgresql"),
    );
    await view.openAnalysis();
    expect(view.panel.value).toBe("analysis");
    expect(requests).toEqual([]);
    view.busy.value = true;
    await view.runPostgresAnalysis();
    expect(requests).toEqual([]);
    view.busy.value = false;
    await view.runPostgresAnalysis();
    expect(requests).toEqual([["sql-1", "postgres-1"]]);
    expect(view.postgresPlan.value).toMatchObject({
      executionMs: 8,
      planningMs: 1,
      slowestPath: "0",
      nodes: [{ label: "Seq Scan on orders", ownMs: 6, rows: 20 }],
    });
    view.panel.value = "results";
    await nextTick();
    await view.openAnalysis();
    expect(requests).toHaveLength(1);
    expect(view.postgresPlan.value?.executionMs).toBe(8);
  });

  it("rejects unavailable PostgreSQL analysis and falls back to the latest execution only without a selected outcome", async () => {
    const requests: string[] = [];
    const view = mount(
      {
        load: async () => analysis("Unused"),
        run: async (_tabId, queryId) => {
          requests.push(queryId);
          return postgresPlan;
        },
      },
      outcome("postgres-1", "postgresql"),
    );
    view.latest.value = outcome("postgres-2", "postgresql");
    view.current.value!.analysisAvailable = false;
    await view.runPostgresAnalysis();
    view.current.value!.analysisAvailable = true;
    view.current.value!.session.connected = false;
    await view.runPostgresAnalysis();
    view.current.value!.session.connected = true;
    view.current.value!.status = "running";
    await view.runPostgresAnalysis();
    expect(requests).toEqual([]);
    view.current.value = null;
    await view.runPostgresAnalysis();
    expect(requests).toEqual(["postgres-2"]);
  });

  it("prevents duplicate PostgreSQL runs and ignores a plan returned after reset", async () => {
    const reply = deferred<unknown>();
    let runs = 0;
    const view = mount(
      {
        load: async () => analysis("Unused"),
        run: () => {
          runs++;
          return reply.promise;
        },
      },
      outcome("postgres-1", "postgresql"),
    );
    const first = view.runPostgresAnalysis();
    await view.runPostgresAnalysis();
    expect(runs).toBe(1);
    expect(view.postgresBusy.value).toBe(true);
    view.resetAnalysis();
    reply.resolve(postgresPlan);
    await first;
    expect(view.postgresPlan.value).toBeNull();
    expect(view.postgresBusy.value).toBe(false);
    expect(view.postgresError.value).toBe("");
  });
});
