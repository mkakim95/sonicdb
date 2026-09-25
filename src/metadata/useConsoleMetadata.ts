import { computed, onBeforeUnmount, reactive, type Ref } from "vue";
import type { SQLConfig } from "@codemirror/lang-sql";
import type { Completion } from "@codemirror/autocomplete";
import type { ConnectionProfile, Engine } from "../connections/types";
import { metadataApi, metadataAvailable, onMetadataInvalidated } from "./api";
import {
  loadCompletionSchema,
  loadRelationColumns,
  completionForSearchPath,
  sqlNamespace,
  type CompletionSchema,
  type RelationHint,
} from "./completion";
import { SEPARATOR } from "./tree";
import type { MetadataApi } from "./types";

/** As long as the tree trusts a listing; the backend cache expires alongside. */
const TTL_MS = 15 * 60 * 1000;

interface Entry<T> {
  value: T | null;
  loadedAtMs: number;
  pending: Promise<void> | null;
}

/** The editor's language settings for one database's hints. */
export type CompletionConfig = Pick<SQLConfig, "schema" | "defaultSchema"> & {
  /** The engine these names were read from; the editor refuses another's. */
  engine: Engine;
  schemaInfo: CompletionSchema;
  columns: (relation: RelationHint) => Promise<Completion[]>;
};
/**
 * Hints for one database, read the first time the editor asks for them. The
 * same function for as long as the tab stays on that database, so the editor
 * reconfigures only when the database behind it changes.
 */
export type CompletionLoader = () => Promise<CompletionConfig | null>;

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
  api?: Pick<MetadataApi, "children" | "searchPath">;
  desktop?: boolean;
  onInvalidated?: typeof onMetadataInvalidated;
}) {
  const api = options.api ?? metadataApi;
  const desktop = options.desktop ?? metadataAvailable();
  const databaseLists = reactive(new Map<string, Entry<string[]>>());
  const schemas = reactive(new Map<string, Entry<CompletionSchema>>());
  const columns = reactive(new Map<string, Entry<Completion[]>>());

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

  const configs = new WeakMap<object, Map<string, CompletionConfig>>();
  const completionTruncated = computed(() => {
    const profile = options.profile.value;
    const database = options.database.value;
    return (
      !!profile &&
      !!database &&
      !!schemas.get(schemaKey(profile, database))?.value?.truncated
    );
  });
  const loaders = new Map<string, CompletionLoader>();
  /** One loader per database, built once so the editor can compare them. */
  const completion = computed<CompletionLoader | null>(() => {
    const profile = options.profile.value;
    const database = options.database.value;
    if (!desktop || !profile || !database) return null;
    const key = schemaKey(profile, database);
    const sessionPath = options.searchPath?.value
      ? [...options.searchPath.value]
      : null;
    const pathKey = sessionPath?.join(SEPARATOR) ?? "";
    const loaderKey = [key, pathKey].join(SEPARATOR);
    let loader = loaders.get(loaderKey);
    if (!loader) {
      loader = async () => {
        await ensure(schemas, key, () =>
          loadCompletionSchema(api, profile, database),
        );
        const schema = schemas.get(key)?.value;
        if (!schema) return null;
        let variants = configs.get(schema);
        if (!variants) {
          variants = new Map();
          configs.set(schema, variants);
        }
        let config = variants.get(pathKey);
        if (!config) {
          const effective = sessionPath
            ? completionForSearchPath(schema, sessionPath)
            : schema;
          config = {
            engine: profile.engine,
            schema: sqlNamespace(effective),
            defaultSchema: effective.defaultSchema,
            schemaInfo: effective,
            columns: async (relation) => {
              const columnKey = [key, relation.namespace, relation.name].join(
                SEPARATOR,
              );
              await ensure(columns, columnKey, () =>
                loadRelationColumns(
                  api,
                  profile.id,
                  database,
                  relation,
                  profile.engine,
                ),
              );
              return columns.get(columnKey)?.value ?? [];
            },
          };
          variants.set(pathKey, config);
        }
        return config;
      };
      loaders.set(loaderKey, loader);
    }
    return loader;
  });

  /**
   * A schema change the backend saw — DDL run in any tab, or a refresh —
   * retires every answer about that profile. The next completion reads the
   * database again, so a table just created is offered without switching
   * tabs; nothing is read before that.
   */
  function forget(profileId: string) {
    const prefix = profileId + SEPARATOR;
    for (const entries of [databaseLists, schemas, columns] as Map<
      string,
      Entry<unknown>
    >[])
      for (const key of [...entries.keys()])
        if (key.startsWith(prefix)) entries.delete(key);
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
  onBeforeUnmount(() => {
    alive = false;
    stop?.();
  });

  return {
    databases,
    databasesLoading,
    loadDatabases,
    completion,
    completionTruncated,
    forget,
  };
}
