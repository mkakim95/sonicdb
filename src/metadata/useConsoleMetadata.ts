import {
  computed,
  getCurrentScope,
  onScopeDispose,
  reactive,
  ref,
  shallowRef,
  type Ref,
} from "vue";
import type { ConnectionProfile } from "../connections/types";
import { listDatabases } from "../connections/api";
import { draftFromProfile } from "../connections/form";
import { metadataApi, metadataAvailable, onMetadataInvalidated } from "./api";
import {
  CATALOG_TTL_MS,
  CompletionCatalog,
  MAX_COMPLETION_CONTEXTS,
  MAX_REFERENCED_RELATIONS,
  MAX_COMPLETION_NAMESPACES,
  type CompletionConfig,
  type PartialReason,
} from "./completionCatalog";
import { SEPARATOR } from "./tree";
import type { MetadataApi } from "./types";

export type { CompletionConfig } from "./completionCatalog";

const TTL_MS = CATALOG_TTL_MS;

interface Entry<T> {
  value: T | null;
  loadedAtMs: number;
  pending: Promise<void> | null;
}

/**
 * Hints for one database, read the first time the editor asks for them. The
 * same function for as long as the tab stays on that database, route, path
 * and catalog generation, so the editor reconfigures only when one changes —
 * and never keeps completing from a retired one.
 */
export type CompletionLoader = () => Promise<CompletionConfig | null>;

/** A short line for the status bar, and its longer explanation. */
export interface CompletionStatus {
  label: string;
  title: string;
}

const REASONS: Record<PartialReason, string> = {
  truncated: "a catalog listing was cut at the server's limit",
  namespaces: `only the first ${MAX_COMPLETION_NAMESPACES} search_path schemas are read without being named`,
  matches: "type more of the relation name to narrow the matches",
  relations: `columns are read for at most ${MAX_REFERENCED_RELATIONS} tables at a time`,
  timeout: "the catalog did not answer within 2 seconds",
  offline: "the catalog could not be read; Ctrl+Space tries again",
  stale: "names read over 15 minutes ago are shown while they are read again",
  statement: "the statement is too large or deeply nested to analyse",
  path: "the session's search path changed; only qualified names are completed until the next query confirms it",
  database:
    "the session's current database could not be confirmed after USE, so only qualified names are completed",
};

/** The status bar's words for what one completion attempt found missing. */
export function completionStatusFor(
  reasons: readonly PartialReason[],
): CompletionStatus | null {
  if (!reasons.length) return null;
  const title = reasons.map((reason) => REASONS[reason]).join("; ");
  if (reasons.length === 1 && reasons[0] === "stale")
    return { label: "Completion may be out of date", title };
  return { label: "Completion is partial", title };
}

/**
 * What the toolbar and the editor need to know about the database the tab in
 * front runs in: which databases of its server it could switch to, and the
 * tables and views it can complete. Both are read over the metadata
 * connection, never the tab's own session, so looking something up can
 * neither wait behind a running query nor land inside its transaction.
 *
 * Nothing is read until it is asked for — the list when the database menu
 * opens, the hints when the editor first completes — so choosing a connection
 * costs the catalog nothing, as opening a tree node is the only thing that
 * reads the tree.
 *
 * An entry is keyed by the profile's route as well as its id, so a profile
 * pointed at another server cannot keep offering the old one's tables.
 */
export function useConsoleMetadata(options: {
  profile: Ref<ConnectionProfile | undefined>;
  database: Ref<string>;
  searchPath?: Ref<string[] | null>;
  /** A connected PostgreSQL session has deferred its path read during setup. */
  searchPathUnknown?: Ref<boolean>;
  /**
   * False while the tab's open session still runs on the profile's previous
   * route: completing the new server's names for it would describe another
   * server.
   */
  routeCurrent?: Ref<boolean>;
  /**
   * ClickHouse: where the open session is, as the server confirmed it — a
   * `USE` may have moved it off `database`. Undefined while no session has
   * said; null when the session could not say.
   */
  sessionDatabase?: Ref<string | null | undefined>;
  api?: Pick<MetadataApi, "children" | "searchPath">;
  desktop?: boolean;
  onInvalidated?: typeof onMetadataInvalidated;
}) {
  const api = options.api ?? metadataApi;
  const desktop = options.desktop ?? metadataAvailable();
  const databaseLists = reactive(new Map<string, Entry<string[]>>());

  const routeKey = (profile: ConnectionProfile) =>
    [profile.id, profile.targetKey ?? ""].join(SEPARATOR);
  const schemaKey = (profile: ConnectionProfile, database: string) =>
    [routeKey(profile), database].join(SEPARATOR);

  /**
   * Load into `entries[key]` unless a fresh answer or a read is already
   * there, and settle once it is. A failure leaves what was known before and
   * is retried on the next demand: hints are an aid, and an unreachable
   * catalog must not take the editor with it.
   */
  function ensure<T>(
    entries: Map<string, Entry<T>>,
    key: string,
    load: () => Promise<T>,
  ): Promise<void> {
    const entry = entries.get(key);
    if (entry?.pending) return entry.pending;
    if (entry?.value && Date.now() - entry.loadedAtMs < TTL_MS)
      return Promise.resolve();
    if (!entry) entries.set(key, { value: null, loadedAtMs: 0, pending: null });
    // Read back rather than kept: the map hands out its reactive proxy, and
    // a forgotten entry is recognised by that identity.
    const tracked = entries.get(key)!;
    tracked.pending = load()
      .then((value) => {
        if (entries.get(key) !== tracked) return;
        tracked.value = value;
        tracked.loadedAtMs = Date.now();
      })
      .catch(() => {})
      .finally(() => {
        if (entries.get(key) === tracked) tracked.pending = null;
      });
    return tracked.pending;
  }

  /** Read the server's databases for the database menu, which is opening. */
  function loadDatabases() {
    const profile = options.profile.value;
    if (!desktop || !profile) return;
    void ensure(databaseLists, routeKey(profile), async () => {
      if (profile.redshiftDataApi) {
        const names = await listDatabases(
          draftFromProfile(profile),
          { action: "forget" },
          { action: "forget" },
        );
        return profile.databases.length
          ? names.filter((name) => profile.databases.includes(name))
          : names;
      }
      const listing = await api.children(profile.id, null, false);
      return listing.nodes
        .filter((node) => node.kind === "database")
        .map((node) => node.name);
    });
  }

  /**
   * The databases the menu offers: the ones the explorer shows for this
   * connection, plus the one the tab is on even when the profile narrowed it
   * out of the tree — a menu that cannot show its own value would read as
   * though the tab ran nowhere.
   */
  const databases = computed<string[]>(() => {
    const profile = options.profile.value;
    if (!profile) return [];
    const listed = databaseLists.get(routeKey(profile))?.value ?? [];
    const current = options.database.value;
    return current && !listed.includes(current) ? [current, ...listed] : listed;
  });
  const databasesLoading = computed(() => {
    const profile = options.profile.value;
    return !!profile && !!databaseLists.get(routeKey(profile))?.pending;
  });

  /** Bumped by every invalidation, so a retired loader is never offered again. */
  const generation = ref(0);
  const reported = shallowRef<{ key: string; reasons: PartialReason[] }>({
    key: "",
    reasons: [],
  });
  const catalog = new CompletionCatalog(api, {
    onStatus: (key, reasons) => {
      if (alive) reported.value = { key, reasons };
    },
  });
  const loaders = new Map<string, CompletionLoader>();

  /** Which catalog context the editor completes from, if any. */
  const completionKey = computed(() => {
    const profile = options.profile.value;
    const database = options.database.value;
    if (!desktop || !profile || profile.redshiftDataApi || !database)
      return null;
    if (options.routeCurrent && !options.routeCurrent.value) return null;
    const path = options.searchPath?.value ?? null;
    const confirmed = options.sessionDatabase?.value;
    return [
      profile.engine,
      schemaKey(profile, confirmed ?? database),
      path ? path.join(SEPARATOR) : "\u0000",
      options.searchPathUnknown?.value ? "path?" : "",
      confirmed === null ? "?" : "",
      generation.value,
    ].join(SEPARATOR);
  });
  /** One loader per context, built once so the editor can compare them. */
  const completion = computed<CompletionLoader | null>(() => {
    const key = completionKey.value;
    const profile = options.profile.value;
    if (!key || !profile) return null;
    let loader = loaders.get(key);
    if (loader) loaders.delete(key);
    else {
      const confirmed = options.sessionDatabase?.value;
      const config = catalog.config(
        profile,
        confirmed ?? options.database.value,
        options.searchPath?.value ? [...options.searchPath.value] : null,
        key,
        {
          databaseUnknown: confirmed === null,
          pathUnknown: options.searchPathUnknown?.value,
        },
      );
      loader = async () => config;
    }
    loaders.set(key, loader);
    while (loaders.size > MAX_COMPLETION_CONTEXTS)
      loaders.delete(loaders.keys().next().value!);
    return loader;
  });
  /**
   * What the last completion attempt in this context found missing, or why
   * there is no catalog completion at all.
   */
  const completionStatus = computed<CompletionStatus | null>(() => {
    const profile = options.profile.value;
    if (
      desktop &&
      profile &&
      options.routeCurrent &&
      !options.routeCurrent.value
    )
      return {
        label: "Completion paused",
        title:
          "The connection's settings changed while this tab's session uses the previous ones; only keywords and functions are offered until it reconnects.",
      };
    const key = completionKey.value;
    return key && reported.value.key === key
      ? completionStatusFor(reported.value.reasons)
      : null;
  });

  /**
   * A schema change the backend saw — DDL run in any tab, or a refresh —
   * retires every answer about that profile. The next completion reads the
   * database again, so a table just created is offered without switching
   * tabs; nothing is read before that.
   */
  function forget(profileId: string) {
    const prefix = profileId + SEPARATOR;
    for (const key of [...databaseLists.keys()])
      if (key.startsWith(prefix)) databaseLists.delete(key);
    catalog.forget(profileId);
    for (const key of [...loaders.keys()])
      if (key.includes(SEPARATOR + prefix)) loaders.delete(key);
    generation.value++;
  }
  let stop: (() => void) | undefined;
  let alive = true;
  if (desktop)
    (options.onInvalidated ?? onMetadataInvalidated)(forget)
      .then((unlisten) => {
        if (alive) stop = unlisten;
        else unlisten();
      })
      .catch(() => {});
  // A component's scope ends when it unmounts.
  if (getCurrentScope())
    onScopeDispose(() => {
      alive = false;
      stop?.();
      catalog.dispose();
      loaders.clear();
    });

  return {
    databases,
    databasesLoading,
    loadDatabases,
    completion,
    completionStatus,
    forget,
  };
}
