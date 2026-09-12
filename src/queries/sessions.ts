import { reactive } from "vue";
import type { EditorState } from "@codemirror/state";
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
export interface QueryOutcome {
  queryId: string;
  status: "completed" | "cancelled" | "timedOut" | "truncated" | "failed";
  elapsedMs: number;
  rowsSeen: string;
  message: string;
  session: SessionSnapshot;
}
export interface QueryApi {
  execute(
    tabId: string,
    profileId: string,
    queryId: string,
    sql: string,
  ): Promise<QueryOutcome>;
  cancel(tabId: string, queryId: string): Promise<void>;
  snapshot(tabId: string): Promise<SessionSnapshot | null>;
  close(tabId: string): Promise<void>;
  closeAll(): Promise<void>;
}
export interface QueryTab {
  profileId: string;
  bound: boolean;
  busy: boolean;
  closing: boolean;
  cancelling: boolean;
  queryId: string | null;
  snapshot: SessionSnapshot | null;
  outcome: QueryOutcome | null;
  error: string;
}
export function selectedSql(state: EditorState): string {
  const { from, to } = state.selection.main;
  return from === to ? state.doc.toString() : state.sliceDoc(from, to);
}
export class QuerySessions {
  readonly states = reactive<Record<string, QueryTab>>({});
  private closing = new Map<string, Promise<void>>();
  private pending = new Map<string, Promise<void>>();
  private shuttingDown = false;
  constructor(
    private api: QueryApi,
    private uuid = () => crypto.randomUUID(),
  ) {}
  get(id: string): QueryTab {
    return (
      this.states[id] ??
      (this.states[id] = {
        profileId: "",
        bound: false,
        busy: false,
        closing: false,
        cancelling: false,
        queryId: null,
        snapshot: null,
        outcome: null,
        error: "",
      })
    );
  }
  select(id: string, profileId: string) {
    const s = this.get(id);
    if (!s.bound && !s.closing) s.profileId = profileId;
  }
  needsProtection(id: string) {
    const s = this.states[id];
    return !!s && (s.bound || s.busy || s.closing);
  }
  run(id: string, sql: string): Promise<void> {
    const s = this.get(id);
    if (this.shuttingDown || s.busy || s.closing || !s.profileId || !sql.trim())
      return Promise.resolve();
    s.busy = true;
    s.bound = true;
    s.cancelling = false;
    s.error = "";
    s.outcome = null;
    const queryId = this.uuid();
    s.queryId = queryId;
    const work = this.api
      .execute(id, s.profileId, queryId, sql)
      .then((outcome) => {
        if (
          this.states[id] === s &&
          s.queryId === queryId &&
          !s.closing &&
          outcome.queryId === queryId
        ) {
          s.outcome = outcome;
          s.snapshot = outcome.session;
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
