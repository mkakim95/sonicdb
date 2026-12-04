import { isTauri } from "@tauri-apps/api/core";
import { invokeCommand as invoke } from "../ipc/commands";
import { reactive } from "vue";
import { errorText } from "../connections/errors";

export type HistoryStatus =
  "completed" | "cancelled" | "timedOut" | "truncated" | "failed";

export interface HistoryEntry {
  id: number;
  profileId: string;
  database: string;
  /** Missing for entries recorded before target identity was stored. */
  targetKey?: string | null;
  /** At most 4 KiB of the statement. The full text is fetched on recall. */
  sqlPreview: string;
  sqlTruncated: boolean;
  startedAtMs: number;
  durationMs: number;
  status: HistoryStatus;
  /** Decimal text: a row count must not round on its way through JavaScript. */
  rowsSeen: string;
  errorSummary: string | null;
}

export interface HistoryPage {
  entries: HistoryEntry[];
  /** Pass back as `before`. Null when the end has been reached. */
  nextCursor: number | null;
}

export interface HistoryApi {
  page(
    profileId: string | null,
    filter: string,
    before: number | null,
    status?: HistoryStatus,
  ): Promise<HistoryPage>;
  sql(id: number): Promise<string>;
  clear(profileId: string | null): Promise<number>;
}

export const historyAvailable = () => isTauri();

function desktopOnly(): never {
  throw new Error("Query history is available in the desktop app.");
}

export const historyApi: HistoryApi = {
  page(profileId, filter, before, status) {
    if (!isTauri()) desktopOnly();
    return invoke("query_history_page", {
      profileId,
      filter,
      before,
      ...(status ? { status } : {}),
    }).then((page) => ({
      ...page,
      entries: page.entries.map((entry) => ({
        ...entry,
        status: historyStatus(entry.status),
      })),
    }));
  },
  sql(id) {
    if (!isTauri()) desktopOnly();
    return invoke("query_history_sql", { id });
  },
  clear(profileId) {
    if (!isTauri()) desktopOnly();
    return invoke("query_history_clear", { profileId });
  },
};

// SQLite stores status as text. Narrow it explicitly so a corrupt/unsupported
// stored value cannot silently widen the UI's accepted status domain.
function historyStatus(status: string): HistoryStatus {
  switch (status) {
    case "completed":
    case "cancelled":
    case "timedOut":
    case "truncated":
    case "failed":
      return status;
    default:
      throw new Error("Query history returned an invalid status.");
  }
}

/** Whether one connection has anything recorded, for the form's clear offer. */
export async function profileHasHistory(
  api: HistoryApi,
  profileId: string,
): Promise<boolean> {
  const page = await api.page(profileId, "", null);
  return page.entries.length > 0;
}

export interface HistoryScope {
  profileId: string | null;
  filter: string;
}

/**
 * What the dialog shows: pages of entries for one scope. Entries arrive newest
 * first and are never sorted here — the store hands out what the backend, which
 * owns the order, returned for the cursor it was given.
 */
export class QueryHistory {
  readonly state = reactive({
    entries: [] as HistoryEntry[],
    nextCursor: null as number | null,
    loading: false,
    error: "",
    scope: { profileId: null, filter: "" } as HistoryScope,
  });
  /** Replies from any load but the newest are stale and dropped. */
  private generation = 0;
  private status?: HistoryStatus;

  constructor(private readonly api: HistoryApi) {}

  async load(
    profileId: string | null,
    filter: string,
    status?: HistoryStatus,
  ): Promise<void> {
    this.status = status;
    this.state.scope = { profileId, filter };
    await this.read(profileId, filter, null, false);
  }

  async more(): Promise<void> {
    const cursor = this.state.nextCursor;
    if (cursor === null || this.state.loading) return;
    const { profileId, filter } = this.state.scope;
    await this.read(profileId, filter, cursor, true);
  }

  /** The full statement of one entry, for recall and copy. */
  sql(id: number): Promise<string> {
    return this.api.sql(id);
  }

  async clear(profileId: string | null): Promise<void> {
    try {
      await this.api.clear(profileId);
    } catch (error) {
      this.state.error = errorText(error);
      return;
    }
    // Show what is left rather than assuming: another tab may have recorded
    // something while this dialog was open, and a scope wider than the one
    // cleared still has entries.
    const { profileId: scope, filter } = this.state.scope;
    await this.read(scope, filter, null, false);
  }

  private async read(
    profileId: string | null,
    filter: string,
    before: number | null,
    append: boolean,
  ): Promise<void> {
    const token = ++this.generation;
    this.state.loading = true;
    try {
      const page = await (this.status
        ? this.api.page(profileId, filter, before, this.status)
        : this.api.page(profileId, filter, before));
      if (token !== this.generation) return;
      this.state.entries = append
        ? [...this.state.entries, ...page.entries]
        : page.entries;
      this.state.nextCursor = page.nextCursor;
      this.state.error = "";
    } catch (error) {
      if (token !== this.generation) return;
      if (!append) {
        this.state.entries = [];
        this.state.nextCursor = null;
      }
      this.state.error = errorText(error);
    } finally {
      if (token === this.generation) this.state.loading = false;
    }
  }
}
