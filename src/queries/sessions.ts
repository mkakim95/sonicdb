import { carryGridPositions } from "./resultViewState";
import type { Engine } from "../connections/types";
import { EXPLAIN_PREFIX, type ExecutionOrigin } from "./errors";
import { reactive } from "vue";
import type { ResultDescriptor, ResultProgress } from "./results";
import type { EditorState } from "@codemirror/state";
import { splitSqlStatements, statementAt } from "./statement";
import type { QueryExportSource } from "./fullExport";
export interface SessionSnapshot {
  profileId: string;
  engine: Engine;
  activity: "idle" | "connecting" | "running" | "cancelling" | "draining";
  transaction: "none" | "active" | "failed";
  affinity: "clean" | "dirty" | "unknown";
  connected: boolean;
  queryId: string | null;
  transactionStartedAt: number | null;
  capabilities: readonly string[];
  searchPath?: string[] | null;
  /**
   * ClickHouse: the session's current database as the server confirmed it
   * after the last statement — moved by `USE`, or null when that could not be
   * read back. Absent on PostgreSQL.
   */
  currentDatabase?: string | null;
  /** The PostgreSQL server this session reached. Absent on other engines. */
  server?: ServerIdentity | null;
  /**
   * Set when this session reached a different server than the same
   * connection reached earlier in this run of the app.
   */
  serverWarning?: string | null;
}
export interface ServerIdentity {
  systemIdentifier: string | null;
  standby: boolean | null;
  address: string | null;
  database: string;
}

/** `10.0.0.5:5432 · primary · cluster …4821`, for status and tooltips. */
export function serverLabel(server: ServerIdentity): string {
  return [
    server.address,
    server.standby === null ? null : server.standby ? "standby" : "primary",
    server.systemIdentifier && `cluster …${server.systemIdentifier.slice(-6)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * A lost session that held nothing a new connection would lack: no
 * transaction, and only statements the backend proved left no setting,
 * temporary object or session lock behind. Reopening it loses nothing.
 */
export function revivable(snapshot: SessionSnapshot | null): boolean {
  return (
    snapshot?.connected === false &&
    snapshot.affinity === "clean" &&
    snapshot.transaction === "none"
  );
}

export const REVIVED_NOTICE =
  "The connection had dropped and was reopened automatically. This session held no transaction or session settings, so nothing was lost.";
export interface QueryMessage {
  kind: "notice" | "error" | "command";
  text: string;
  sqlState: string | null;
  position: number | null;
  truncated: boolean;
}
export interface QueryOutcome {
  queryId: string;
  status:
    "running" | "completed" | "cancelled" | "timedOut" | "truncated" | "failed";
  elapsedMs: number;
  rowsSeen: string;
  message: string;
  session: SessionSnapshot;
  result: ResultDescriptor;
  analysisAvailable?: boolean;
  messages: QueryMessage[];
  messagesTruncated: boolean;
  /** Local provenance for rerunning a retained result as a full export. */
  exportSource?: QueryExportSource;
  /** Original zero-based offset when this result came from Open Data. */
  pageOffset?: number;
}
export interface TableReadContext {
  nodeId: string;
  filter: string;
  order: string;
  size: number;
  offset: number;
}
export interface ResultTab {
  outcome: QueryOutcome;
  setIndex: number;
  ordinal: number;
  pinned: boolean;
  sql: string;
  startedAt: number;
}
export interface QueryApi {
  execute(
    tabId: string,
    profileId: string,
    queryId: string,
    sql: string,
    /** The database to run in, empty for the one the profile names. */
    database: string,
    tableRead?: TableReadContext,
    dangerousConfirmed?: boolean,
    historySql?: string,
  ): Promise<QueryOutcome>;
  explain?(
    tabId: string,
    profileId: string,
    queryId: string,
    sql: string,
    database: string,
    historySql?: string,
  ): Promise<QueryOutcome>;
  cancel(tabId: string, queryId: string): Promise<void>;
  snapshot(tabId: string): Promise<SessionSnapshot | null>;
  reconnect(
    tabId: string,
    profileId: string,
    database: string,
  ): Promise<SessionSnapshot>;
  close(tabId: string): Promise<void>;
  closeKeepingResults?(tabId: string): Promise<void>;
  closeAll(): Promise<void>;
  resultDescriptor(resultId: string): Promise<ResultDescriptor>;
  resultProgress?(resultId: string): Promise<ResultProgress>;
  setResultActive(resultId: string, active: boolean): Promise<void>;
  releaseResult?(resultId: string): Promise<void>;
}
export interface QueryTab {
  profileId: string;
  /**
   * The database this tab runs in, empty for the one the profile names. The
   * tree browses a whole server, so a table opened from it may live in
   * another database; the tab that opens it connects there instead.
   */
  database: string;
  bound: boolean;
  busy: boolean;
  checking: boolean;
  closing: boolean;
  cancelling: boolean;
  queryId: string | null;
  snapshot: SessionSnapshot | null;
  outcome: QueryOutcome | null;
  /** Most recent user statement, even when an older result stays visible. */
  latestExecution: QueryOutcome | null;
  results: ResultTab[];
  nextResultOrdinal: number;
  selectedSetIndex: number;
  latestResultId: string | null;
  transactionMode: "auto" | "manual";
  error: string;
  /** Why this tab has no connection chosen for it, when something chose not
   *  to choose one. Cleared as soon as the user picks one. */
  notice: string;
}
export function selectedSql(state: EditorState): string {
  return statementAt(state).sql;
}
/** Refusals the frontend has always shown even when they arrive as an Error. */
const SHOWN_REFUSALS = [
  "This connection is read-only.",
  "Dangerous SQL requires confirmation.",
  "The connection mode changed.",
];
const EXECUTION_FAILED =
  "Query execution failed. Use Reconnect if session state was lost.";
/**
 * What the toolbar says when `execute_query` itself rejects. The backend
 * rejects with a sentence written for the user — a Rust `Err(String)` arrives
 * here as a plain string — so it is shown as it is. Anything else is a failure
 * of the bridge rather than a refusal, and gets the generic advice.
 */
export function executionFailureMessage(error: unknown): string {
  if (typeof error === "string") return error.trim() || EXECUTION_FAILED;
  const message = error instanceof Error ? error.message : "";
  return SHOWN_REFUSALS.some((prefix) => message.startsWith(prefix))
    ? message
    : EXECUTION_FAILED;
}

function sqlForResultSet(
  sql: string,
  statements: string[],
  engine: Engine,
  count: number,
  setIndex: number,
) {
  return statements.length === count ||
    (engine === "clickhouse" && statements.length >= count)
    ? statements[setIndex]!
    : sql;
}

export class QuerySessions {
  readonly states = reactive<Record<string, QueryTab>>({});
  private closing = new Map<string, Promise<void>>();
  private pending = new Map<string, Promise<unknown>>();
  private shuttingDown = false;
  private activeId = "";
  private origins = new Map<string, ExecutionOrigin>();
  origin(id: string) {
    return this.origins.get(id);
  }
  private visibility = Promise.resolve();
  private activeResults = new Set<string>();
  private previews = new Map<
    string,
    {
      queryId: string;
      startedAt: number;
      sql: string;
      statementsFor(engine: Engine): string[];
      published: boolean;
      selectedElsewhere: boolean;
    }
  >();
  private previewPolls = new Set<string>();
  private retirePreview(s: QueryTab, queryId: string) {
    if (!s.results.some((tab) => tab.outcome.queryId === queryId)) return;
    s.results = s.results.filter((tab) => tab.outcome.queryId !== queryId);
    if (s.outcome?.queryId === queryId) {
      const selected = s.results[s.results.length - 1];
      s.outcome = selected?.outcome ?? null;
      s.selectedSetIndex = selected?.setIndex ?? 0;
    }
    if (s.latestResultId === queryId) s.latestResultId = null;
    void this.syncVisibility()
      .then(() => this.api.releaseResult?.(queryId))
      .catch(() => {});
  }
  constructor(
    private api: QueryApi,
    private uuid: () => string = () => crypto.randomUUID(),
    private authorize?: (
      id: string,
      sql: string,
    ) => Promise<"safe" | "confirmed" | false>,
    private routeFor?: (tabId: string, profileId: string) => string | null,
  ) {}
  /** Reopen a lost session on Run when nothing would be lost by it. */
  autoReconnect: () => boolean = () => true;
  activate(id: string): Promise<void> {
    this.activeId = id;
    return this.syncVisibility();
  }
  private syncVisibility(): Promise<void> {
    this.visibility = this.visibility.then(async () => {
      const tab = this.states[this.activeId];
      const selected = tab?.results.some(
        (entry) =>
          entry.outcome.result.resultId === tab.outcome?.result?.resultId,
      )
        ? (tab.outcome?.result?.resultId ?? null)
        : null;
      const next = new Set<string>();
      for (const state of Object.values(this.states))
        for (const result of state.results)
          if (result.pinned) next.add(result.outcome.result.resultId);
      if (selected) next.add(selected);
      // Protect new results before releasing any old visible handle.
      for (const id of next) {
        if (this.activeResults.has(id)) continue;
        try {
          await this.api.setResultActive(id, true);
        } catch {
          // An inactive result may already have been evicted or replaced.
        }
      }
      if (selected && tab?.outcome?.status !== "running") {
        try {
          const descriptor = await this.api.resultDescriptor(selected);
          if (
            descriptor?.resultId === selected &&
            tab?.outcome?.result?.resultId === selected &&
            descriptor.status !== "running"
          )
            tab.outcome.result = descriptor;
        } catch {
          // The result may have been released while switching tabs.
        }
      }
      const previous = this.activeResults;
      this.activeResults = next;
      for (const id of previous) {
        if (next.has(id)) continue;
        try {
          await this.api.setResultActive(id, false);
        } catch {
          // Backend replacement/close may already have released this handle.
        }
      }
    });
    return this.visibility;
  }
  get(id: string): QueryTab {
    return (
      this.states[id] ??
      (this.states[id] = {
        profileId: "",
        database: "",
        bound: false,
        busy: false,
        checking: false,
        closing: false,
        cancelling: false,
        queryId: null,
        snapshot: null,
        outcome: null,
        latestExecution: null,
        results: [],
        nextResultOrdinal: 1,
        selectedSetIndex: 0,
        latestResultId: null,
        transactionMode: "auto",
        error: "",
        notice: "",
      })
    );
  }
  /**
   * Bind a tab to a connection, and optionally to one database of its server.
   * Both are part of what the session connects with, so both are fixed once
   * the tab is bound and both are chosen together here.
   */
  select(id: string, profileId: string, database = "") {
    const s = this.get(id);
    if (s.bound || s.closing) return;
    s.profileId = profileId;
    s.database = database;
    // Choosing answers whatever the tab was left unbound for.
    s.notice = "";
  }
  /** Leave a tab unbound and say why, for the toolbar to show. */
  note(id: string, text: string) {
    this.get(id).notice = text;
  }
  selectResult(id: string, resultId: string, setIndex: number) {
    const s = this.get(id);
    const tab = s.results.find(
      (entry) =>
        entry.outcome.result.resultId === resultId &&
        entry.setIndex === setIndex,
    );
    if (!tab) return;
    const preview = this.previews.get(id);
    if (preview)
      preview.selectedElsewhere = tab.outcome.queryId !== preview.queryId;
    s.outcome = tab.outcome;
    s.selectedSetIndex = setIndex;
    void this.syncVisibility();
  }
  async closeResult(
    id: string,
    resultId: string,
    setIndex: number,
  ): Promise<void> {
    const s = this.states[id];
    if (!s || s.closing) return;
    const index = s.results.findIndex(
      (entry) =>
        entry.outcome.result.resultId === resultId &&
        entry.setIndex === setIndex,
    );
    if (index < 0 || s.results[index]!.outcome.status === "running") return;
    s.results.splice(index, 1);
    if (
      s.outcome?.result.resultId === resultId &&
      s.selectedSetIndex === setIndex
    ) {
      const next = s.results[index] ?? s.results[index - 1];
      s.outcome = next?.outcome ?? null;
      s.selectedSetIndex = next?.setIndex ?? 0;
      const preview = this.previews.get(id);
      if (preview)
        preview.selectedElsewhere =
          !!next && next.outcome.queryId !== preview.queryId;
    }
    const release = !s.results.some(
      (entry) => entry.outcome.result.resultId === resultId,
    );
    if (release && s.latestResultId === resultId) s.latestResultId = null;
    await this.syncVisibility();
    if (release) await this.api.releaseResult?.(resultId).catch(() => {});
  }
  toggleResultPin(id: string, resultId: string, setIndex: number) {
    const tab = this.get(id).results.find(
      (entry) =>
        entry.outcome.result.resultId === resultId &&
        entry.setIndex === setIndex,
    );
    if (!tab) return;
    tab.pinned = !tab.pinned;
    void this.syncVisibility();
  }
  needsProtection(id: string) {
    const s = this.states[id];
    return (
      !!s &&
      (s.busy ||
        s.closing ||
        (!!s.snapshot &&
          s.snapshot.connected !== false &&
          s.snapshot.transaction !== "none"))
    );
  }
  setTransactionMode(id: string, mode: "auto" | "manual"): boolean {
    const s = this.get(id);
    if (s.busy || s.closing) return false;
    if (
      mode === "auto" &&
      s.snapshot?.transaction !== "none" &&
      s.snapshot?.connected
    ) {
      s.error =
        "Commit or roll back the open transaction before selecting Auto.";
      return false;
    }
    s.transactionMode = mode;
    s.error = "";
    return true;
  }
  async transaction(
    id: string,
    action: "commit" | "rollback",
  ): Promise<boolean> {
    const s = this.get(id);
    if (
      !s.profileId ||
      s.checking ||
      !s.snapshot?.connected ||
      s.snapshot.transaction === "none"
    )
      return false;
    return this.submit(
      id,
      action === "commit" ? "COMMIT" : "ROLLBACK",
      undefined,
      false,
    );
  }
  async run(
    id: string,
    sql: string,
    origin?: ExecutionOrigin,
    tableRead?: TableReadContext,
  ): Promise<QueryOutcome | undefined> {
    const s = this.get(id);
    if (
      this.shuttingDown ||
      s.checking ||
      s.busy ||
      s.closing ||
      !s.profileId ||
      !sql.trim()
    )
      return;
    const profileId = s.profileId;
    const database = s.database;
    const stillCurrent = () =>
      this.states[id] === s &&
      !s.closing &&
      !this.shuttingDown &&
      s.profileId === profileId &&
      s.database === database;
    let confirmed = false;
    if (origin?.explain && !this.api.explain) return;
    if (this.authorize && !origin?.explain) {
      s.checking = true;
      try {
        const decision = await this.authorize(id, sql);
        if (!decision || !stillCurrent()) return;
        confirmed = decision === "confirmed";
      } catch {
        if (stillCurrent())
          s.error = "Could not check query safety. Nothing was run. Try again.";
        return;
      } finally {
        s.checking = false;
      }
    }
    let revived = false;
    if (s.bound && revivable(s.snapshot) && this.autoReconnect()) {
      if (!(await this.reconnect(id, true)) || !stillCurrent()) return;
      // The forward may now reach another server; the statement waits.
      if (s.snapshot?.serverWarning) {
        s.error = `${s.snapshot.serverWarning} Nothing was run. Check that this is the server you expect, then run the statement again.`;
        return;
      }
      revived = true;
    }
    if (
      !origin?.explain &&
      s.transactionMode === "manual" &&
      (!s.snapshot || s.snapshot.transaction === "none")
    ) {
      if (!(await this.submit(id, "BEGIN", undefined, false))) return;
    }
    if (!stillCurrent() || s.busy) return;
    await this.submit(id, sql, origin, true, tableRead, confirmed);
    if (revived && stillCurrent() && !s.notice) s.notice = REVIVED_NOTICE;
    if (stillCurrent()) return s.latestExecution ?? undefined;
  }
  private submit(
    id: string,
    sql: string,
    origin: ExecutionOrigin | undefined,
    display: boolean,
    tableRead?: TableReadContext,
    dangerousConfirmed = false,
  ): Promise<boolean> {
    const s = this.get(id);
    if (this.shuttingDown || s.busy || s.closing || !s.profileId || !sql.trim())
      return Promise.resolve(false);
    if (display) {
      if (origin) this.origins.set(id, origin);
      else this.origins.delete(id);
      s.latestExecution = null;
      s.notice = "";
    }
    s.busy = true;
    s.bound = true;
    s.cancelling = false;
    s.error = "";
    const queryId = this.uuid();
    const startedAt = Date.now();
    const displaySql =
      (origin?.explain ? EXPLAIN_PREFIX : "") + (origin?.sql ?? sql);
    const splits = new Map<Engine, string[]>();
    const statementsFor = (engine: Engine) => {
      let statements = splits.get(engine);
      if (!statements) {
        statements = splitSqlStatements(displaySql, engine);
        splits.set(engine, statements);
      }
      return statements;
    };
    s.queryId = queryId;
    if (display)
      this.previews.set(id, {
        queryId,
        startedAt,
        sql: displaySql,
        statementsFor,
        published: false,
        selectedElsewhere: false,
      });
    let accepted = false;
    const targetKey = this.routeFor?.(id, s.profileId) ?? null;
    const execution = origin?.explain
      ? this.api.explain!(
          id,
          s.profileId,
          queryId,
          sql,
          s.database,
          origin.parameters ? origin.sql : undefined,
        )
      : origin?.parameters
        ? this.api.execute(
            id,
            s.profileId,
            queryId,
            sql,
            s.database,
            tableRead,
            dangerousConfirmed || undefined,
            origin.sql,
          )
        : dangerousConfirmed
          ? this.api.execute(
              id,
              s.profileId,
              queryId,
              sql,
              s.database,
              tableRead,
              true,
            )
          : tableRead === undefined
            ? this.api.execute(id, s.profileId, queryId, sql, s.database)
            : this.api.execute(
                id,
                s.profileId,
                queryId,
                sql,
                s.database,
                tableRead,
              );
    const work = execution
      .then(async (outcome) => {
        if (
          this.states[id] === s &&
          s.queryId === queryId &&
          !s.closing &&
          outcome.queryId === queryId
        ) {
          accepted =
            outcome.status === "completed" || outcome.status === "truncated";
          if (display) {
            if (!origin?.explain)
              outcome.exportSource = {
                targetKey,
                profileId: s.profileId,
                database:
                  outcome.session.engine === "clickhouse"
                    ? (outcome.session.currentDatabase ?? null)
                    : s.database,
                sql,
              };
            s.latestExecution = outcome;
            const count =
              outcome.result?.sets?.length ??
              (outcome.result?.resultId ? 1 : 0);
            if (count) {
              const engine = outcome.session.engine;
              const statements = statementsFor(engine);
              if (engine === "clickhouse" && statements.length > 1)
                delete outcome.exportSource;
              const previous = new Set(
                s.results.map((tab) => tab.outcome.result.resultId),
              );
              const selectedPreview = s.outcome?.queryId === queryId;
              const selectedIndex = s.selectedSetIndex;
              const preview = this.previews.get(id);
              const existing = new Map(
                s.results
                  .filter((tab) => tab.outcome.queryId === queryId)
                  .map((tab) => [tab.setIndex, tab]),
              );
              carryGridPositions(existing.get(0)?.outcome, outcome);
              s.results = [
                ...s.results.filter(
                  (tab) => tab.pinned && tab.outcome.queryId !== queryId,
                ),
                ...Array.from({ length: count }, (_, setIndex) => {
                  const prior = existing.get(setIndex);
                  return {
                    outcome,
                    setIndex,
                    ordinal: prior?.ordinal ?? s.nextResultOrdinal++,
                    pinned: prior?.pinned ?? false,
                    sql: sqlForResultSet(
                      displaySql,
                      statements,
                      engine,
                      count,
                      setIndex,
                    ),
                    startedAt: prior?.startedAt ?? startedAt,
                  };
                }),
              ];
              if (!preview?.selectedElsewhere || !preview.published) {
                s.outcome = outcome;
                s.selectedSetIndex = selectedPreview
                  ? Math.min(selectedIndex, count - 1)
                  : 0;
              }
              s.latestResultId = outcome.result.resultId;
              await this.syncVisibility();
              const retained = new Set(
                s.results.map((tab) => tab.outcome.result.resultId),
              );
              for (const id of previous)
                if (!retained.has(id))
                  await this.api.releaseResult?.(id).catch(() => {});
            } else {
              this.retirePreview(s, queryId);
              if (!s.results.length) {
                s.outcome = outcome;
                void this.syncVisibility();
              }
              if (!accepted) s.error = outcome.message || "Query failed.";
            }
            if (
              !count &&
              outcome.result?.resultId &&
              !this.previews.get(id)?.published
            )
              await this.api
                .releaseResult?.(outcome.result.resultId)
                .catch(() => {});
          } else if (!accepted) s.error = outcome.message || `${sql} failed.`;
          s.snapshot = outcome.session;
          if (!display && outcome.result?.resultId)
            await this.api
              .releaseResult?.(outcome.result.resultId)
              .catch(() => {});
        }
      })
      .catch((error) => {
        if (!s.closing) {
          if (display) this.retirePreview(s, queryId);
          s.error = executionFailureMessage(error);
        }
      })
      .finally(() => {
        if (this.previews.get(id)?.queryId === queryId)
          this.previews.delete(id);
        if (this.states[id] === s && s.queryId === queryId) {
          s.busy = false;
          s.queryId = null;
          s.cancelling = false;
        }
        this.pending.delete(id);
      })
      .then(() => accepted);
    this.pending.set(id, work);
    return work;
  }
  /** Publish only the active tab's metadata; cell values remain viewport-only. */
  async pollResult(id: string): Promise<void> {
    const s = this.states[id];
    const preview = this.previews.get(id);
    if (
      id !== this.activeId ||
      !s?.busy ||
      s.closing ||
      this.shuttingDown ||
      !preview ||
      s.queryId !== preview.queryId ||
      s.latestExecution ||
      this.previewPolls.has(id)
    )
      return;
    this.previewPolls.add(id);
    const queryId = preview.queryId;
    const current = () =>
      this.states[id] === s &&
      id === this.activeId &&
      s.busy &&
      !s.closing &&
      !this.shuttingDown &&
      s.queryId === queryId &&
      this.previews.get(id) === preview &&
      !s.latestExecution;
    try {
      const progress = await this.api.resultProgress?.(queryId);
      if (
        !current() ||
        (progress &&
          (progress.resultId !== queryId || progress.status === "evicted"))
      )
        return;
      if (progress && !progress.rowCounts.length) return;
      const prior = s.results.find((tab) => tab.outcome.queryId === queryId);
      if (
        progress &&
        prior &&
        prior.outcome.result.status === progress.status &&
        prior.outcome.result.rowsRetained === progress.rowsRetained &&
        prior.outcome.result.retainedBytes === progress.retainedBytes &&
        prior.outcome.result.limitReason === progress.limitReason &&
        prior.outcome.result.sets.length === progress.rowCounts.length &&
        prior.outcome.result.sets.every(
          (set, index) => set.rowCount === progress.rowCounts[index],
        )
      )
        return;
      const snapshot =
        prior?.outcome.session ??
        (s.snapshot?.queryId === queryId
          ? s.snapshot
          : await this.api.snapshot(id));
      if (
        !current() ||
        !snapshot ||
        snapshot.profileId !== s.profileId ||
        (snapshot.queryId !== queryId && snapshot.queryId !== null)
      )
        return;
      const descriptor =
        progress &&
        prior &&
        prior.outcome.result.sets.length === progress.rowCounts.length
          ? {
              ...prior.outcome.result,
              status: progress.status,
              sets: prior.outcome.result.sets.map((set, index) => ({
                ...set,
                rowCount: progress.rowCounts[index]!,
              })),
              rowsRetained: progress.rowsRetained,
              retainedBytes: progress.retainedBytes,
              limitReason: progress.limitReason,
            }
          : await this.api.resultDescriptor(queryId);
      if (
        !current() ||
        descriptor.resultId !== queryId ||
        !descriptor.sets.length ||
        descriptor.status === "evicted"
      )
        return;
      const outcome: QueryOutcome = {
        queryId,
        status: "running",
        elapsedMs: Date.now() - preview.startedAt,
        rowsSeen: String(descriptor.rowsRetained),
        message: "Query is still running.",
        session: snapshot,
        result: descriptor,
        analysisAvailable: false,
        messages: [],
        messagesTruncated: false,
      };
      const resultSql = (setIndex: number) =>
        sqlForResultSet(
          preview.sql,
          preview.statementsFor(snapshot.engine),
          snapshot.engine,
          descriptor.sets.length,
          setIndex,
        );
      if (!prior) {
        const previous = new Set(
          s.results.map((tab) => tab.outcome.result.resultId),
        );
        s.results = [
          ...s.results.filter((tab) => tab.pinned),
          ...descriptor.sets.map((_, setIndex) => ({
            outcome,
            setIndex,
            ordinal: s.nextResultOrdinal++,
            pinned: false,
            sql: resultSql(setIndex),
            startedAt: preview.startedAt,
          })),
        ];
        preview.published = true;
        s.latestResultId = queryId;
        if (!preview.selectedElsewhere) {
          s.outcome = outcome;
          s.selectedSetIndex = 0;
        }
        void this.syncVisibility()
          .then(async () => {
            const retained = new Set(
              s.results.map((tab) => tab.outcome.result.resultId),
            );
            for (const resultId of previous)
              if (!retained.has(resultId))
                await this.api.releaseResult?.(resultId).catch(() => {});
          })
          .catch(() => {});
      } else {
        carryGridPositions(prior.outcome, outcome);
        const priorCount = prior.outcome.result.sets.length;
        for (const tab of s.results) {
          if (tab.outcome.queryId !== queryId) continue;
          tab.outcome = outcome;
          if (priorCount !== descriptor.sets.length)
            tab.sql = resultSql(tab.setIndex);
        }
        for (
          let setIndex = priorCount;
          setIndex < descriptor.sets.length;
          setIndex++
        )
          s.results.push({
            outcome,
            setIndex,
            ordinal: s.nextResultOrdinal++,
            pinned: false,
            sql: resultSql(setIndex),
            startedAt: preview.startedAt,
          });
        if (s.outcome?.queryId === queryId) s.outcome = outcome;
      }
    } catch {
      // Before reservation or after close, a descriptor can be unavailable.
    } finally {
      this.previewPolls.delete(id);
    }
  }
  async cancel(id: string) {
    const s = this.states[id];
    if (!s?.queryId) return;
    s.cancelling = true;
    const queryId = s.queryId;
    try {
      await this.api.cancel(id, queryId);
    } catch {
      if (this.states[id] === s && s.queryId === queryId && !s.closing)
        s.error =
          "Cancellation could not be confirmed. Waiting for query cleanup.";
    }
  }
  async poll(id: string) {
    const s = this.states[id];
    if (!s?.busy) return;
    const queryId = s.queryId;
    try {
      const snapshot = await this.api.snapshot(id);
      if (this.states[id] !== s || !s.busy || s.queryId !== queryId) return;
      if (snapshot && snapshot.queryId === queryId) s.snapshot = snapshot;
      if (s.cancelling) await this.cancel(id);
    } catch {
      /* Execution outcome is authoritative; transient polling errors never replace it. */
    }
  }
  async rebind(id: string, profileId: string, database = "") {
    const s = this.get(id);
    const saved = {
      results: s.results,
      nextResultOrdinal: s.nextResultOrdinal,
      outcome: s.outcome,
      latestExecution: s.latestExecution,
      selectedSetIndex: s.selectedSetIndex,
      latestResultId: s.latestResultId,
      transactionMode:
        s.profileId === profileId ? s.transactionMode : ("auto" as const),
    };
    if (s.bound) await this.close(id, true);
    this.select(id, profileId, database);
    Object.assign(this.get(id), saved);
    await this.syncVisibility();
  }
  /** Bound tabs on this connection whose session was lost. */
  lostTabs(profileId: string): string[] {
    return Object.entries(this.states)
      .filter(
        ([, s]) =>
          s.profileId === profileId &&
          s.bound &&
          s.snapshot?.connected === false &&
          !s.busy &&
          !s.checking &&
          !s.closing,
      )
      .map(([id]) => id);
  }
  /**
   * Reconnect every lost tab of one connection, one at a time: the first
   * reopens the shared tunnel or forward and the rest reuse it.
   */
  async reconnectProfile(profileId: string): Promise<number> {
    let reconnected = 0;
    for (const id of this.lostTabs(profileId))
      if (await this.reconnect(id)) reconnected++;
    return reconnected;
  }
  /**
   * The backend found an idle session dead (its heartbeat failed). Read the
   * snapshot it left so the tab says so now, not on the next run.
   */
  async markLost(id: string) {
    const s = this.states[id];
    if (!s?.bound || s.busy || s.checking || s.closing) return;
    try {
      const snapshot = await this.api.snapshot(id);
      if (this.states[id] === s && !s.busy && snapshot?.connected === false)
        s.snapshot = snapshot;
    } catch {
      /* The next run reports the loss instead. */
    }
  }
  async reconnect(id: string, automatic = false): Promise<boolean> {
    const s = this.get(id);
    if (
      !s.bound ||
      s.snapshot?.connected !== false ||
      s.busy ||
      s.checking ||
      s.closing ||
      !s.profileId
    )
      return false;
    s.checking = true;
    s.error = "";
    const work = this.api.reconnect(id, s.profileId, s.database);
    const settled = work.then(
      () => {},
      () => {},
    );
    this.pending.set(id, settled);
    try {
      const snapshot = await work;
      if (this.states[id] !== s || s.closing) return false;
      if (!snapshot.connected || snapshot.profileId !== s.profileId)
        throw new Error("The new session could not be confirmed.");
      s.snapshot = snapshot;
      if (!automatic)
        s.notice =
          "Reconnected. Previous session state is gone. Review your SQL, then run it manually.";
      return true;
    } catch (error) {
      if (this.states[id] === s && !s.closing)
        s.error = `Reconnect failed. ${error instanceof Error ? error.message : String(error)}`;
      return false;
    } finally {
      s.checking = false;
      if (this.pending.get(id) === settled) this.pending.delete(id);
    }
  }
  close(id: string, keepResults = false): Promise<void> {
    const existing = this.closing.get(id);
    if (existing) return existing;
    const work = this.finishClose(id, keepResults).finally(() =>
      this.closing.delete(id),
    );
    this.closing.set(id, work);
    return work;
  }
  private async finishClose(id: string, keepResults: boolean) {
    const s = this.get(id);
    s.closing = true;
    try {
      if (s.busy) await this.cancel(id);
      await this.pending.get(id);
      if (keepResults && this.api.closeKeepingResults)
        await this.api.closeKeepingResults(id);
      else await this.api.close(id);
      delete this.states[id];
      this.origins.delete(id);
      if (!keepResults) await this.syncVisibility();
    } catch {
      s.closing = false;
      s.error = "Could not disconnect. Try again before closing.";
      throw new Error(s.error);
    }
  }
  async closeAll() {
    this.shuttingDown = true;
    try {
      await Promise.all(Object.keys(this.states).map((id) => this.close(id)));
      await this.api.closeAll();
    } finally {
      this.shuttingDown = false;
    }
  }
}
