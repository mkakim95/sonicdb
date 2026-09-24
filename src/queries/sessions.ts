import type { ExecutionOrigin } from "./errors";
import { reactive } from "vue";
import type { ResultDescriptor } from "./results";
import type { EditorState } from "@codemirror/state";
import { statementAt } from "./statement";
export interface SessionSnapshot {
  profileId: string;
  engine: "postgresql" | "clickhouse";
  activity: "idle" | "connecting" | "running" | "cancelling" | "draining";
  transaction: "none" | "active" | "failed";
  affinity: "clean" | "dirty" | "unknown";
  connected: boolean;
  queryId: string | null;
  transactionStartedAt: number | null;
  capabilities: readonly string[];
}
export interface QueryMessage {
  kind: "notice" | "error" | "command";
  text: string;
  sqlState: string | null;
  position: number | null;
  truncated: boolean;
}
export interface QueryOutcome {
  queryId: string;
  status: "completed" | "cancelled" | "timedOut" | "truncated" | "failed";
  elapsedMs: number;
  rowsSeen: string;
  message: string;
  session: SessionSnapshot;
  result: ResultDescriptor;
  messages: QueryMessage[];
  messagesTruncated: boolean;
}
export interface QueryApi {
  execute(
    tabId: string,
    profileId: string,
    queryId: string,
    sql: string,
    /** The database to run in, empty for the one the profile names. */
    database: string,
  ): Promise<QueryOutcome>;
  cancel(tabId: string, queryId: string): Promise<void>;
  snapshot(tabId: string): Promise<SessionSnapshot | null>;
  close(tabId: string): Promise<void>;
  closeAll(): Promise<void>;
  resultDescriptor(resultId: string): Promise<ResultDescriptor>;
  setResultActive(resultId: string, active: boolean): Promise<void>;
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
  closing: boolean;
  cancelling: boolean;
  queryId: string | null;
  snapshot: SessionSnapshot | null;
  outcome: QueryOutcome | null;
  error: string;
  /** Why this tab has no connection chosen for it, when something chose not
   *  to choose one. Cleared as soon as the user picks one. */
  notice: string;
}
export function selectedSql(state: EditorState): string {
  return statementAt(state).sql;
}
export class QuerySessions {
  readonly states = reactive<Record<string, QueryTab>>({});
  private closing = new Map<string, Promise<void>>();
  private pending = new Map<string, Promise<void>>();
  private shuttingDown = false;
  private activeId = "";
  private origins = new Map<string, ExecutionOrigin>();
  origin(id: string) {
    return this.origins.get(id);
  }
  private visibility = Promise.resolve();
  private pinnedResult: string | null = null;
  constructor(
    private api: QueryApi,
    private uuid = () => crypto.randomUUID(),
  ) {}
  activate(id: string): Promise<void> {
    this.activeId = id;
    return this.syncVisibility();
  }
  private syncVisibility(): Promise<void> {
    this.visibility = this.visibility.then(async () => {
      const tab = this.states[this.activeId];
      const next = tab?.outcome?.result?.resultId ?? null;
      if (next === this.pinnedResult) return;
      const previous = this.pinnedResult;
      // Protect the new visible result before releasing the previous pin.
      if (next) {
        try {
          await this.api.setResultActive(next, true);
        } catch {
          // An inactive result may already have been evicted or replaced.
        }
      }
      if (next) {
        try {
          const descriptor = await this.api.resultDescriptor(next);
          if (
            descriptor?.resultId === next &&
            tab?.outcome?.result?.resultId === next
          )
            tab.outcome.result = descriptor;
        } catch {
          // The result may have been released while switching tabs.
        }
      }
      this.pinnedResult = next;
      if (previous) {
        try {
          await this.api.setResultActive(previous, false);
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
        closing: false,
        cancelling: false,
        queryId: null,
        snapshot: null,
        outcome: null,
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
  run(id: string, sql: string, origin?: ExecutionOrigin): Promise<void> {
    const s = this.get(id);
    if (this.shuttingDown || s.busy || s.closing || !s.profileId || !sql.trim())
      return Promise.resolve();
    if (origin) this.origins.set(id, origin);
    else this.origins.delete(id);
    s.busy = true;
    s.bound = true;
    s.cancelling = false;
    s.error = "";
    s.outcome = null;
    const queryId = this.uuid();
    s.queryId = queryId;
    const work = this.api
      .execute(id, s.profileId, queryId, sql, s.database)
      .then((outcome) => {
        if (
          this.states[id] === s &&
          s.queryId === queryId &&
          !s.closing &&
          outcome.queryId === queryId
        ) {
          s.outcome = outcome;
          s.snapshot = outcome.session;
          void this.syncVisibility();
        }
      })
      .catch(() => {
        if (!s.closing)
          s.error =
            "Query execution failed. Disconnect before retrying if session state was lost.";
      })
      .finally(() => {
        if (this.states[id] === s && s.queryId === queryId) {
          s.busy = false;
          s.queryId = null;
          s.cancelling = false;
        }
        this.pending.delete(id);
      });
    this.pending.set(id, work);
    return work;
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
  close(id: string): Promise<void> {
    const existing = this.closing.get(id);
    if (existing) return existing;
    const work = this.finishClose(id).finally(() => this.closing.delete(id));
    this.closing.set(id, work);
    return work;
  }
  private async finishClose(id: string) {
    const s = this.get(id);
    s.closing = true;
    try {
      if (s.busy) await this.cancel(id);
      await this.pending.get(id);
      await this.api.close(id);
      delete this.states[id];
      this.origins.delete(id);
      await this.syncVisibility();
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
