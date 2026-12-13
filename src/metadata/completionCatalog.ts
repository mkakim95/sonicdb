import { edgesFor, type JoinEdge } from "../queries/joinSql";
import type { ConnectionProfile, Engine } from "../connections/types";
import { databaseId, namespaceId, relationId, SEPARATOR } from "./tree";
import type { MetadataApi, MetadataChildren } from "./types";
import { relationHintKind } from "./objectActions";

/** A table or view the editor can offer, and the schema it lives in. */
export interface RelationHint {
  namespace: string;
  name: string;
  kind: "table" | "view";
}
export interface ColumnHint {
  name: string;
  /** Native type as the server spells it; may be empty. */
  type: string;
}

/** As long as the tree trusts a listing; the backend cache expires alongside. */
export const CATALOG_TTL_MS = 15 * 60 * 1000;
/** Search-path schemas read without being named; a named one is always read. */
export const MAX_COMPLETION_NAMESPACES = 50;
/** Options materialized for one relation-name completion. */
export const MAX_RELATION_OPTIONS = 500;
/** Route/database contexts kept, least recently used dropped first. */
export const MAX_COMPLETION_CONTEXTS = 100;
/** Column listings kept, least recently used dropped first. */
export const MAX_COLUMN_ENTRIES = 500;
/** Relations whose columns one completion attempt may read. */
export const MAX_REFERENCED_RELATIONS = 16;
/** Catalog reads completion keeps in flight per profile. */
export const MAX_PROFILE_READS = 2;
/** How long one completion attempt waits for the catalog. */
export const CONSUMER_DEADLINE_MS = 2000;
/** A failed read is retried by typing only after this; Ctrl+Space retries at once. */
export const RETRY_AFTER_MS = 30_000;

/** Why the names offered may not be all there are. */
export type PartialReason =
  | "truncated"
  | "namespaces"
  | "matches"
  | "relations"
  | "timeout"
  | "offline"
  | "stale"
  | "statement"
  | "path"
  | "database";

/** One completion attempt's view of the catalog, bounded in time and reads. */
export interface CatalogRequest {
  readonly database?: string;
  enumLabels?(relation: RelationHint, column: string): Promise<string[] | null>;
  relationships?(relation: RelationHint): Promise<JoinEdge[] | null>;
  missingIncoming?(relation: RelationHint): boolean;
  current?(): boolean;
  /** Schema names (PostgreSQL) or database names (ClickHouse). */
  namespaces(): Promise<string[]>;
  /** What an unqualified name can mean, each once, first on the path. */
  visibleRelations(
    include?: (name: string) => boolean,
  ): Promise<RelationHint[]>;
  /** The relations of a named schema or database, and nothing merged in. */
  relationsIn(namespace: string): Promise<RelationHint[]>;
  /** The relation a reference's decoded parts name, or null. */
  resolve(parts: string[]): Promise<RelationHint | null>;
  /** Null when not read: over budget, timed out or unreadable. */
  columns(relation: RelationHint): Promise<ColumnHint[] | null>;
  readonly reasons: Set<PartialReason>;
  /** Report what this attempt found incomplete. */
  finish(): void;
}

/** What the editor completes one database's names from. */
export interface CompletionConfig {
  /** The engine these names are read from; the editor refuses another's. */
  engine: Engine;
  request(options: { explicit: boolean }): CatalogRequest;
}

interface Listing<T> {
  missingIncoming?: boolean;
  items: T[];
  truncated: boolean;
}
interface Entry<T> {
  value: Listing<T> | null;
  loadedAtMs: number;
  failedAtMs: number;
  pending: Promise<Listing<T>> | null;
}
type RelationEntry<T> = { profileId: string; entry: Entry<T> };
interface Context {
  key: string;
  profileId: string;
  generation: number;
  namespaces?: Entry<string>;
  defaultPath?: Entry<string>;
  relations: Map<string, Entry<RelationHint>>;
}

type Profile = Pick<ConnectionProfile, "id" | "engine" | "targetKey">;

const TIMED_OUT = Symbol("timed out");

/**
 * The catalog names completion reads, over the metadata connection and its
 * cache, and only when an attempt asks: a database's schema names and its
 * search path, the relations of one schema at a time, the columns of one
 * relation at a time.
 *
 * Every answer is keyed by engine, profile, route and database, so another
 * server's names can never answer. A profile's invalidation bumps its
 * generation, and a read that settles after that is dropped rather than
 * stored. Growth is bounded: at most `MAX_COMPLETION_CONTEXTS` databases and
 * `MAX_COLUMN_ENTRIES` column listings, least recently used first out.
 */
export class CompletionCatalog {
  private readonly contexts = new Map<string, Context>();
  private readonly columnEntries = new Map<string, RelationEntry<ColumnHint>>();
  private readonly enumEntries = new Map<string, RelationEntry<string>>();
  private readonly edgeEntries = new Map<string, RelationEntry<JoinEdge>>();
  private readonly generations = new Map<string, number>();
  private readonly running = new Map<string, number>();
  private readonly waiting = new Map<string, (() => void)[]>();
  private disposed = false;

  constructor(
    private readonly api: Pick<MetadataApi, "children" | "searchPath"> &
      Partial<Pick<MetadataApi, "relation" | "enumLabels">>,
    private readonly options: {
      now?: () => number;
      onStatus?: (key: string, reasons: PartialReason[]) => void;
    } = {},
  ) {}

  private now() {
    return (this.options.now ?? Date.now)();
  }
  private generation(profileId: string) {
    return this.generations.get(profileId) ?? 0;
  }

  /** How many databases and column listings are held; for tests. */
  get size() {
    return { contexts: this.contexts.size, columns: this.columnEntries.size };
  }

  /** Retire every answer about a profile; reads in flight land nowhere. */
  forget(profileId: string) {
    this.generations.set(profileId, this.generation(profileId) + 1);
    for (const [key, context] of this.contexts)
      if (context.profileId === profileId) this.contexts.delete(key);
    for (const [key, held] of this.enumEntries)
      if (held.profileId === profileId) this.enumEntries.delete(key);
    for (const [key, held] of this.edgeEntries)
      if (held.profileId === profileId) this.edgeEntries.delete(key);
    for (const [key, held] of this.columnEntries)
      if (held.profileId === profileId) this.columnEntries.delete(key);
  }

  dispose() {
    this.disposed = true;
    this.contexts.clear();
    this.columnEntries.clear();
    this.edgeEntries.clear();
    this.enumEntries.clear();
    for (const queue of this.waiting.values())
      queue.splice(0).forEach((go) => go());
  }

  /** Run a read once one of the profile's `MAX_PROFILE_READS` slots is free. */
  private async limited<T>(profileId: string, read: () => Promise<T>) {
    while ((this.running.get(profileId) ?? 0) >= MAX_PROFILE_READS) {
      await new Promise<void>((resolve) => {
        const queue = this.waiting.get(profileId) ?? [];
        queue.push(resolve);
        this.waiting.set(profileId, queue);
      });
      if (this.disposed) throw new Error("Completion catalog closed.");
    }
    this.running.set(profileId, (this.running.get(profileId) ?? 0) + 1);
    try {
      return await read();
    } finally {
      this.running.set(profileId, (this.running.get(profileId) ?? 1) - 1);
      this.waiting.get(profileId)?.shift()?.();
    }
  }

  private context(profile: Profile, database: string): Context {
    const key = [
      profile.engine,
      profile.id,
      profile.targetKey ?? "",
      database,
    ].join(SEPARATOR);
    let context = this.contexts.get(key);
    const generation = this.generation(profile.id);
    if (context && context.generation !== generation) context = undefined;
    if (context) this.contexts.delete(key);
    else
      context = {
        key,
        profileId: profile.id,
        generation,
        relations: new Map(),
      };
    // Re-inserted, so iteration order is least recently used first.
    this.contexts.set(key, context);
    while (this.contexts.size > MAX_COMPLETION_CONTEXTS)
      this.contexts.delete(this.contexts.keys().next().value!);
    return context;
  }

  /**
   * An entry's answer: fresh from the cache, the read already in flight,
   * or a new read. An expired answer is returned at once, marked stale,
   * while it is read again. A failed read is not retried by typing for
   * `RETRY_AFTER_MS`, only by an explicit request.
   */
  private async ensure<T>(
    entry: Entry<T>,
    stillHeld: () => boolean,
    profileId: string,
    read: () => Promise<Listing<T>>,
    explicit: boolean,
    reasons: Set<PartialReason>,
  ): Promise<Listing<T>> {
    const now = this.now();
    if (entry.value && now - entry.loadedAtMs < CATALOG_TTL_MS)
      return entry.value;
    if (
      !entry.pending &&
      entry.failedAtMs &&
      !explicit &&
      now - entry.failedAtMs < RETRY_AFTER_MS
    ) {
      if (entry.value) {
        reasons.add("stale");
        return entry.value;
      }
      throw new Error("The catalog could not be read.");
    }
    if (!entry.pending) {
      const pending = this.limited(profileId, read);
      entry.pending = pending;
      pending.then(
        (value) => {
          if (!stillHeld()) return;
          entry.value = value;
          entry.loadedAtMs = this.now();
          entry.failedAtMs = 0;
        },
        () => {
          if (stillHeld()) entry.failedAtMs = this.now();
        },
      );
      void pending
        .catch(() => {})
        .finally(() => {
          if (entry.pending === pending) entry.pending = null;
        });
    }
    if (entry.value) {
      reasons.add("stale");
      return entry.value;
    }
    return entry.pending;
  }

  /**
   * Completion for one database, resolving unqualified names by `path` when
   * the session confirmed one, and by the role's default otherwise.
   */
  config(
    profile: Profile,
    database: string,
    sessionPath: string[] | null,
    statusKey = "",
    options: { databaseUnknown?: boolean; pathUnknown?: boolean } = {},
  ): CompletionConfig {
    return {
      engine: profile.engine,
      request: ({ explicit }) =>
        this.request(
          profile,
          database,
          sessionPath,
          explicit,
          statusKey,
          !!options.databaseUnknown,
          !!options.pathUnknown,
        ),
    };
  }

  private request(
    profile: Profile,
    database: string,
    sessionPath: string[] | null,
    explicit: boolean,
    statusKey: string,
    databaseUnknown: boolean,
    pathUnknown: boolean,
  ): CatalogRequest {
    const catalog = this;
    const clickhouse = profile.engine === "clickhouse";
    const reasons = new Set<PartialReason>();
    const read = (parent: string | null) => async () =>
      this.api.children(profile.id, parent, false);
    const context = () => this.context(profile, database);
    const held = (owner: Context) => () =>
      !this.disposed &&
      this.contexts.get(owner.key) === owner &&
      owner.generation === this.generation(profile.id);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), CONSUMER_DEADLINE_MS);
    });
    /** The answer if it comes in time; `fallback` if not, or on failure. */
    async function within<T>(work: Promise<T>, fallback: T): Promise<T> {
      try {
        const settled = await Promise.race([work, deadline]);
        if (settled === TIMED_OUT) {
          reasons.add("timeout");
          return fallback;
        }
        return settled as T;
      } catch {
        reasons.add("offline");
        return fallback;
      }
    }
    const listing = <T>(
      entry: Entry<T>,
      owner: Context,
      load: () => Promise<Listing<T>>,
    ) =>
      within(
        this.ensure(entry, held(owner), profile.id, load, explicit, reasons),
        null,
      ).then((found) => {
        if (found?.truncated) reasons.add("truncated");
        return found;
      });
    const blank = <T>(): Entry<T> => ({
      value: null,
      loadedAtMs: 0,
      failedAtMs: 0,
      pending: null,
    });

    const namespaces = async (): Promise<Listing<string> | null> => {
      const owner = context();
      owner.namespaces ??= blank();
      return listing(owner.namespaces, owner, async () => {
        const found: MetadataChildren = await read(
          clickhouse ? null : databaseId(database),
        )();
        return {
          items: found.nodes
            .filter(
              (node) => node.kind === (clickhouse ? "database" : "namespace"),
            )
            .map((node) => node.name),
          truncated: found.truncated,
        };
      });
    };
    const defaultPath = async (): Promise<string[]> => {
      if (clickhouse) return [database];
      const owner = context();
      owner.defaultPath ??= blank();
      const found = await listing(owner.defaultPath, owner, async () => ({
        items: await this.api.searchPath(profile.id, database),
        truncated: false,
      }));
      return found?.items ?? [];
    };
    const relationsOf = async (namespace: string) => {
      const owner = context();
      let entry = owner.relations.get(namespace);
      if (!entry) {
        entry = blank();
        owner.relations.set(namespace, entry);
      }
      const found = await listing(entry, owner, async () => {
        const children = await read(
          clickhouse ? databaseId(namespace) : namespaceId(database, namespace),
        )();
        return {
          items: children.nodes.flatMap((node) => {
            const kind = relationHintKind(node.kind);
            return kind ? [{ namespace, name: node.name, kind }] : [];
          }),
          truncated: children.truncated,
        };
      });
      return found;
    };
    /**
     * The path unqualified names resolve by: the session's own after SET,
     * the role's default before — each schema only if the database has it,
     * which is unknowable when its schema list was cut short.
     */
    const lookupPath = async () => {
      if (!clickhouse && pathUnknown) {
        reasons.add("path");
        return [];
      }
      // Where a moved session now is could not be read back: an unqualified
      // name would be resolved in a database it may no longer be in.
      if (databaseUnknown) {
        reasons.add("database");
        return [];
      }
      const [path, known] = await Promise.all([
        sessionPath ? Promise.resolve(sessionPath) : defaultPath(),
        clickhouse ? Promise.resolve(null) : namespaces(),
      ]);
      const existing =
        known && !known.truncated
          ? path.filter((name) => known.items.includes(name))
          : path;
      if (existing.length > MAX_COMPLETION_NAMESPACES)
        reasons.add("namespaces");
      return existing.slice(0, MAX_COMPLETION_NAMESPACES);
    };
    const budget = new Set<string>();

    const generation = this.generation(profile.id);
    const current = () =>
      !catalog.disposed && generation === catalog.generation(profile.id);
    const relationListing = async <T>(
      relation: RelationHint,
      entries: Map<string, RelationEntry<T>>,
      load: (id: string) => Promise<Listing<T>>,
      column?: string,
    ) => {
      if (!current()) return null;
      const relationKey = [
        profile.engine,
        profile.id,
        profile.targetKey ?? "",
        database,
        relation.namespace,
        relation.name,
      ].join(SEPARATOR);
      if (!budget.has(relationKey) && budget.size >= MAX_REFERENCED_RELATIONS) {
        reasons.add("relations");
        return null;
      }
      budget.add(relationKey);
      const key =
        column === undefined ? relationKey : relationKey + SEPARATOR + column;
      const owner = entries.get(key) ?? {
        profileId: profile.id,
        entry: blank<T>(),
      };
      entries.delete(key);
      entries.set(key, owner);
      if (entries.size > MAX_COLUMN_ENTRIES)
        entries.delete(entries.keys().next().value!);
      const active = () => current() && entries.get(key) === owner;
      const found = await within(
        catalog.ensure(
          owner.entry,
          active,
          profile.id,
          () =>
            load(
              relationId(
                clickhouse ? null : database,
                relation.namespace,
                relation.name,
              ),
            ),
          explicit,
          reasons,
        ),
        null,
      );
      if (!active()) {
        reasons.add("stale");
        return null;
      }
      if (found?.truncated) reasons.add("truncated");
      return found;
    };
    const missingIncoming = new Set<RelationHint>();
    return {
      reasons,
      database,
      current,
      missingIncoming: (relation) => missingIncoming.has(relation),
      enumLabels:
        profile.engine !== "postgresql" ||
        !this.api.enumLabels ||
        databaseUnknown ||
        pathUnknown
          ? undefined
          : async (relation, column) => {
              const listing = await relationListing(
                relation,
                this.enumEntries,
                async (id) => {
                  const labels = await this.api.enumLabels!(
                    profile.id,
                    id,
                    column,
                  );
                  return {
                    items: labels.slice(0, 100),
                    truncated: labels.length > 100,
                  };
                },
                column,
              );
              return listing?.items ?? null;
            },
      relationships:
        clickhouse || !this.api.relation || databaseUnknown || pathUnknown
          ? undefined
          : async (relation) => {
              const listing = await relationListing(
                relation,
                this.edgeEntries,
                async (id) => {
                  const info = await this.api.relation!(profile.id, id, true);
                  return {
                    items: edgesFor(database, relation, info),
                    truncated: false,
                    // Native PostgreSQL and Redshift reverse queries stop at 200.
                    missingIncoming:
                      !Array.isArray(info.referencedBy) ||
                      info.referencedBy.length >= 200,
                  };
                },
              );
              if (listing?.missingIncoming) missingIncoming.add(relation);
              return listing?.items ?? null;
            },
      async namespaces() {
        return (await namespaces())?.items ?? [];
      },
      async visibleRelations(include) {
        const path = await lookupPath();
        const listings = await Promise.all(path.map(relationsOf));
        const seen = new Map<string, RelationHint>();
        for (const listing of listings) {
          if (!listing) break;
          for (const relation of listing.items)
            if (
              (!include || include(relation.name)) &&
              !seen.has(relation.name)
            )
              seen.set(relation.name, relation);
          // A missing name in this schema may shadow one from a later one.
          if (listing.truncated) break;
        }
        return [...seen.values()];
      },
      async relationsIn(namespace) {
        const known =
          clickhouse || namespace === database ? null : await namespaces();
        // A schema the complete list does not have is not read.
        if (known && !known.truncated && !known.items.includes(namespace))
          return [];
        return (await relationsOf(namespace))?.items ?? [];
      },
      async resolve(parts) {
        if (parts.length === 2)
          return (
            (await this.relationsIn(parts[0])).find(
              ({ name }) => name === parts[1],
            ) ?? null
          );
        if (parts.length !== 1) return null;
        // Schema by schema, in path order, stopping at the first that has it.
        for (const namespace of await lookupPath()) {
          const listing = await relationsOf(namespace);
          const found = listing?.items.find(({ name }) => name === parts[0]);
          if (found) return found;
          // An incomplete earlier schema could hold this same relation.
          if (!listing || listing.truncated) return null;
        }
        return null;
      },
      async columns(relation) {
        const found = await relationListing(
          relation,
          catalog.columnEntries,
          async (id) => {
            const children = await read(id)();
            return {
              items: children.nodes
                .filter((node) => node.kind === "column")
                .map((node) => ({ name: node.name, type: node.detail })),
              truncated: children.truncated,
            };
          },
        );
        return found?.items ?? null;
      },
      finish() {
        clearTimeout(timer);
        catalog.options.onStatus?.(statusKey, [...reasons]);
      },
    };
  }
}
