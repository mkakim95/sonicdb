import type { TableStructure } from "../ipc/generated/TableStructure";
import { reactive } from "vue";
import { errorText } from "../connections/errors";
import { formatCount } from "../formatCount";
import { isDataRelation } from "./objectActions";
import {
  MAX_CHILDREN,
  MIN_SEARCH_CHARS,
  type MetadataApi,
  type MetadataChildren,
  type MetadataNode,
  type MetadataSearchFailure,
  type MetadataSearchHit,
  type MetadataSource,
  type ObjectAction,
  type ObjectSql,
  type MetadataKind,
} from "./types";

/** U+001F, matching `SEPARATOR` in src-tauri/src/metadata/model.rs. */
export const SEPARATOR = String.fromCharCode(0x1f);
/** The profile itself. The backend addresses its children as a null parent. */
export const ROOT = "";
const TTL_MS = 15 * 60 * 1000;
const UNEXPECTED_LOAD_ERROR = "Could not load database objects. Try again.";

function metadataErrorText(error: unknown, fallback = UNEXPECTED_LOAD_ERROR) {
  return error instanceof TypeError ||
    error instanceof ReferenceError ||
    error instanceof RangeError
    ? fallback
    : errorText(error);
}

/**
 * The id encoding, mirroring `NodeId` in src-tauri/src/metadata/model.rs. Node
 * ids arrive from the backend; these exist so the encoding is pinned on both
 * sides by a test. A level names its database except on an engine whose whole
 * server is one connection, where the databases are the namespace level.
 */
const id = (tag: string, ...parts: (string | null)[]) =>
  [tag, ...parts.filter((part): part is string => part !== null)].join(
    SEPARATOR,
  );
export const databaseId = (database: string) => id("d", database);
export const namespaceId = (database: string | null, namespace: string) =>
  id("n", database, namespace);
export const relationId = (
  database: string | null,
  namespace: string,
  relation: string,
) => id("t", database, namespace, relation);
export const columnId = (
  database: string | null,
  namespace: string,
  relation: string,
  column: string,
) => id("c", database, namespace, relation, column);
export type KeyGroupSlug = "keys" | "foreign-keys" | "indexes";
export const groupId = (
  database: string | null,
  namespace: string,
  relation: string,
  group: KeyGroupSlug,
) => id("g", database, namespace, relation, group);
export const entryId = (
  database: string | null,
  namespace: string,
  relation: string,
  group: KeyGroupSlug,
  name: string,
) => id("e", database, namespace, relation, group, name);

/**
 * The ancestors of a search hit, outermost first, ending at the hit itself.
 * The backend builds it: how many levels lie between a database and a column
 * is a property of the engine, which only the backend knows.
 */
export function hitPath(hit: MetadataSearchHit): string[] {
  return hit.path;
}

export interface TreeNode {
  /** Null only for the root, which the server never describes. */
  node: MetadataNode | null;
  expanded: boolean;
  loading: boolean;
  error: string;
  /** Null until this node's children have been loaded at least once. */
  children: string[] | null;
  truncated: boolean;
  source: MetadataSource | "";
  loadedAtMs: number;
  /** Token of the in-flight request, or 0. Replies from any other are stale. */
  pending: number;
}

export interface ProfileTree {
  nodes: Record<string, TreeNode>;
  generation: number;
  /** The cache was unusable on the last load; the tree still works. */
  warning: string;
  term: string;
  hits: MetadataSearchHit[];
  hitsTruncated: boolean;
  /** Groups the last search could not read; the hits beside them are real. */
  searchFailures: MetadataSearchFailure[];
  /**
   * The databases the last search covered. Empty when it covered the whole
   * server, which is also the state before anything has been searched.
   */
  searchScope: string[];
  searching: boolean;
  searchError: string;
  searchToken: number;
  selectedId: string;
}

export type TreeRow =
  | {
      kind: "node";
      id: string;
      depth: number;
      node: MetadataNode;
      state: TreeNode;
    }
  | { kind: "truncated"; id: string; depth: number; parentId: string }
  | { kind: "empty"; id: string; depth: number; parentId: string };

function emptyNode(node: MetadataNode | null): TreeNode {
  return {
    node,
    expanded: false,
    loading: false,
    error: "",
    children: null,
    truncated: false,
    source: "",
    loadedAtMs: 0,
    pending: 0,
  };
}

function emptyTree(): ProfileTree {
  const root = emptyNode(null);
  root.expanded = true;
  return {
    nodes: { [ROOT]: root },
    generation: 0,
    warning: "",
    term: "",
    hits: [],
    hitsTruncated: false,
    searchFailures: [],
    searchScope: [],
    searching: false,
    searchError: "",
    searchToken: 0,
    selectedId: "",
  };
}

/**
 * Expansion state and node storage for the schema explorer, kept out of the
 * component so both can be tested without a DOM. State is held per profile, so
 * switching the active tab's connection and back can reuse fresh nodes.
 *
 * Every request carries a token and the profile's generation. A reply applies
 * only if its node still wants it and no refresh happened meanwhile, which is
 * how the result viewport rejects stale reads.
 */
export class SchemaTree {
  readonly profiles = reactive<Record<string, ProfileTree>>({});
  private seq = 0;
  private searches = new Map<string, Promise<void>>();
  private refreshing = new Map<string, string[]>();

  constructor(private api: MetadataApi) {}

  profile(profileId: string): ProfileTree {
    if (!this.profiles[profileId]) this.profiles[profileId] = emptyTree();
    // Read back through Vue so the first asynchronous load mutates the same
    // reactive proxy as subsequent loads, rather than the raw assigned object.
    return this.profiles[profileId]!;
  }

  /**
   * One profile's open rows. Every one of them: the explorer draws only the
   * rows in view, so nothing has to be left out to keep the DOM small.
   */
  rows(profileId: string): TreeRow[] {
    return this.openRows(profileId);
  }

  /**
   * Every open row of one profile, flattened depth-first, with
   * markers for a listing that stopped at the cap or holds nothing. `depth`
   * offsets the whole tree, so a profile drawn under its connection row in the
   * sidebar starts one level in.
   */
  openRows(profileId: string, depth = 0): TreeRow[] {
    const profile = this.profiles[profileId];
    if (!profile) return [];
    const out: TreeRow[] = [];
    const walk = (id: string, level: number) => {
      const state = profile.nodes[id];
      if (!state || !state.children) return;
      for (const childId of state.children) {
        const child = profile.nodes[childId];
        if (!child || !child.node) continue;
        out.push({
          kind: "node",
          id: childId,
          depth: level,
          node: child.node,
          state: child,
        });
        if (child.expanded) walk(childId, level + 1);
      }
      if (state.truncated)
        out.push({
          kind: "truncated",
          id: `${id}${SEPARATOR}#truncated`,
          depth: level,
          parentId: id,
        });
      else if (!state.children.length)
        out.push({
          kind: "empty",
          id: `${id}${SEPARATOR}#empty`,
          depth: level,
          parentId: id,
        });
    };
    walk(ROOT, depth);
    return out;
  }

  toggle(profileId: string, id: string): Promise<void> {
    const state = this.profile(profileId).nodes[id];
    if (state && state.expanded) {
      this.collapse(profileId, id);
      return Promise.resolve();
    }
    return this.expand(profileId, id);
  }

  /** Keeps loaded children, so reopening a fresh node costs nothing. */
  collapse(profileId: string, id: string) {
    const state = this.profiles[profileId]?.nodes[id];
    if (state) state.expanded = false;
  }

  select(profileId: string, id: string) {
    this.profile(profileId).selectedId = id;
  }

  async expand(profileId: string, id: string, refresh = false): Promise<void> {
    const profile = this.profile(profileId);
    const state = profile.nodes[id];
    if (!state) return;
    state.expanded = true;
    if (state.children && !refresh && Date.now() - state.loadedAtMs <= TTL_MS)
      return;
    const token = ++this.seq;
    const generation = profile.generation;
    state.pending = token;
    state.loading = true;
    state.error = "";
    try {
      const reply = await this.api.children(
        profileId,
        id === ROOT ? null : id,
        refresh,
      );
      if (
        state.pending !== token ||
        profile.generation !== generation ||
        profile.nodes[id] !== state
      )
        return;
      this.apply(profile, state, reply);
      profile.warning = reply.warning ?? "";
    } catch (error) {
      if (state.pending !== token || profile.generation !== generation) return;
      state.error = metadataErrorText(error);
    } finally {
      if (state.pending === token) {
        state.pending = 0;
        state.loading = false;
      }
    }
  }

  /** Reload one node from the server, bypassing the cache for it alone. */
  reload(profileId: string, id: string): Promise<void> {
    return this.expand(profileId, id, true);
  }

  /**
   * Discard the profile's cached tree and load every open node again. A DDL
   * event has already discarded the backend cache and passes discard=false. The
   * generation is raised first, so a read that began under the old tree can no
   * longer write into it even if the discard itself fails.
   */
  async refresh(profileId: string, discard = true): Promise<void> {
    const profile = this.profile(profileId);
    const generation = ++profile.generation;
    // Another invalidation may arrive while only the new root exists. Keep
    // the original expansion intent until the newest refresh has replayed it.
    const order = [
      ...new Set([
        ...(this.refreshing.get(profileId) ?? []),
        ...this.openOrder(profile),
      ]),
    ];
    // Everything below the root goes, rather than being emptied in place: a
    // node the reload no longer reports would otherwise be left behind with
    // nothing to prune it, and every refresh would add more of them.
    const root = profile.nodes[ROOT];
    if (!root) return;
    this.refreshing.set(profileId, order);
    const searchToken = profile.searchToken;
    profile.nodes = { [ROOT]: root };
    root.children = null;
    root.truncated = false;
    root.error = "";
    root.loading = false;
    root.pending = 0;
    profile.hits = [];
    profile.hitsTruncated = false;
    profile.searchScope = [];
    profile.searchError = "";
    try {
      if (discard) await this.api.refresh(profileId);
      for (const id of order) {
        if (profile.generation !== generation) return;
        // An ancestor's reload prunes what it no longer reports, so a node that
        // disappeared is skipped rather than resurrected as a ghost.
        if (!profile.nodes[id]) continue;
        await this.expand(profileId, id, true);
      }
      if (
        profile.generation === generation &&
        profile.searchToken === searchToken &&
        profile.term.length >= MIN_SEARCH_CHARS
      ) {
        await this.search(profileId, profile.term);
      }
    } catch (error) {
      if (profile.generation !== generation) return;
      const root = profile.nodes[ROOT];
      if (root) root.error = metadataErrorText(error);
    } finally {
      if (profile.generation === generation) this.refreshing.delete(profileId);
    }
  }

  /** Revalidate only visible, expanded nodes; collapsed subtrees stay lazy. */
  async revalidate(profileId: string): Promise<void> {
    const profile = this.profile(profileId);
    const generation = profile.generation;
    for (const id of this.openOrder(profile)) {
      if (profile.generation !== generation) return;
      const node = profile.nodes[id];
      if (!node || node.loading || node.error) continue;
      await this.expand(profileId, id);
    }
  }

  /**
   * The databases open in this profile's tree, in the order it draws them:
   * what a search covers. PostgreSQL reads each one's catalog on its own
   * connection, so a database no one has opened is not read for a search
   * either; none open is the database the profile connects to.
   */
  openDatabases(profileId: string): string[] {
    const profile = this.profiles[profileId];
    const root = profile?.nodes[ROOT];
    if (!profile || !root?.children) return [];
    return root.children.flatMap((id) => {
      const state = profile.nodes[id];
      return state?.expanded && state.node?.kind === "database"
        ? [state.node.name]
        : [];
    });
  }

  async search(profileId: string, term: string): Promise<void> {
    const profile = this.profile(profileId);
    const trimmed = term.trim();
    profile.term = trimmed;
    const token = ++this.seq;
    profile.searchToken = token;
    profile.searchError = "";
    if (trimmed.length < MIN_SEARCH_CHARS) {
      profile.hits = [];
      profile.hitsTruncated = false;
      profile.searchFailures = [];
      profile.searchScope = [];
      profile.searching = false;
      return;
    }
    const generation = profile.generation;
    profile.searching = true;
    try {
      // All waiting terms share the active request's completion. Once it
      // finishes, only the latest token may reach the native catalog queue.
      while (this.searches.has(profileId)) {
        await this.searches.get(profileId);
        if (profile.searchToken !== token || profile.generation !== generation)
          return;
      }
      let finish!: () => void;
      this.searches.set(
        profileId,
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      let reply;
      try {
        reply = await this.api.search(profileId, trimmed, {
          databases: this.openDatabases(profileId),
        });
      } finally {
        this.searches.delete(profileId);
        finish();
      }
      if (profile.searchToken !== token || profile.generation !== generation)
        return;
      profile.hits = reply.hits;
      profile.hitsTruncated = reply.truncated;
      // A reply from a build that predates failure reporting has none.
      profile.searchFailures = reply.failures ?? [];
      profile.searchScope = reply.scope ?? [];
    } catch (error) {
      if (profile.searchToken !== token || profile.generation !== generation)
        return;
      profile.hits = [];
      profile.hitsTruncated = false;
      profile.searchFailures = [];
      profile.searchScope = [];
      profile.searchError = metadataErrorText(
        error,
        "Could not search database objects. Try again.",
      );
    } finally {
      if (profile.searchToken === token) profile.searching = false;
    }
  }

  /** Search carries the native ID even when the tree listing omits the node. */
  nodeForHit(profileId: string, hit: MetadataSearchHit): MetadataNode | null {
    const path = hitPath(hit);
    const id = path[path.length - 1];
    if (!id) return null;
    const listed = this.profiles[profileId]?.nodes[id]?.node;
    if (listed) return listed;
    return {
      id,
      kind: hit.kind,
      name: hit.column ?? hit.object,
      detail: hit.detail ?? "",
      expandable: isDataRelation(hit.kind),
      // The searchable native catalog objects (x IDs) support definitions.
      ...(id.startsWith(`x${SEPARATOR}`) && {
        capabilities: {
          createKinds: [],
          showDdl: true,
          editSql: false,
          dropSql: false,
          designTable: false,
        },
      }),
    };
  }

  /**
   * Open every ancestor of a hit and select it. Returns the revealed node id,
   * or an empty string with the reason recorded in `searchError`.
   */
  async reveal(profileId: string, hit: MetadataSearchHit): Promise<string> {
    const profile = this.profile(profileId);
    profile.searchError = "";
    let parent = ROOT;
    for (const id of hitPath(hit)) {
      await this.expand(profileId, parent);
      const state = profile.nodes[parent];
      if (!state || state.error) return "";
      if (!profile.nodes[id]) {
        const name = hit.column ?? hit.object;
        profile.searchError = state.truncated
          ? `Only the first ${formatCount(MAX_CHILDREN)} are listed here, so ${name} cannot be shown in the tree. Use the search result’s menu for actions.`
          : `${name} is no longer in the tree. Refresh to reload it.`;
        return "";
      }
      parent = id;
    }
    profile.selectedId = parent;
    return parent;
  }

  /**
   * Relations matching `term` in these databases, for Go to Table. It asks the
   * backend for relations only and drops anything else it still receives, so a
   * role or a function can never be sent down the table-data path. It leaves
   * the sidebar's own search, and its hits, alone.
   */
  async searchObjects(profileId: string, term: string, databases: string[]) {
    const reply = await this.api.search(profileId, term.trim(), {
      databases,
      objectsOnly: true,
      relationsOnly: true,
    });
    return {
      ...reply,
      hits: reply.hits.filter((hit) => isDataRelation(hit.kind)),
    };
  }

  /** The `CREATE` statement of a table or view, never cached. */
  ddl(profileId: string, id: string): Promise<string> {
    return this.api.ddl(profileId, id);
  }

  /** A definition for a console, routed to the right database; never cached. */
  definitionSql(profileId: string, id: string): Promise<ObjectSql> {
    return this.api.definitionSql(profileId, id);
  }

  /** A Create, Edit or Drop script. Preparing one never runs it. */
  objectSql(
    profileId: string,
    id: string,
    action: ObjectAction,
    createKind: MetadataKind | null,
  ): Promise<ObjectSql> {
    return this.api.objectSql(profileId, id, action, createKind);
  }

  /** A table's structure for the designer; never cached. */
  tableStructure(profileId: string, id: string): Promise<TableStructure> {
    return this.api.tableStructure(profileId, id);
  }

  columnTypes(profileId: string, database: string): Promise<string[]> {
    return this.api.columnTypes(profileId, database);
  }

  /** One level's nodes without opening it in the tree, for suggestions. */
  async listing(profileId: string, parentId: string): Promise<MetadataNode[]> {
    return (await this.api.children(profileId, parentId, false)).nodes;
  }

  /** Moves on a refresh or a target change, retiring requests in flight. */
  generation(profileId: string): number {
    return this.profiles[profileId]?.generation ?? 0;
  }

  /** Drop a profile's tree: it was deleted, or its target changed. */
  forget(profileId: string) {
    const profile = this.profiles[profileId];
    if (!profile) return;
    profile.generation++;
    this.refreshing.delete(profileId);
    delete this.profiles[profileId];
  }

  private apply(
    profile: ProfileTree,
    state: TreeNode,
    reply: MetadataChildren,
  ) {
    const next: string[] = [];
    const kept = new Set<string>();
    for (const node of reply.nodes) {
      const existing = profile.nodes[node.id];
      if (existing) existing.node = node;
      else profile.nodes[node.id] = emptyNode(node);
      next.push(node.id);
      kept.add(node.id);
    }
    // A child the server no longer reports must take its subtree with it; a
    // dropped table left behind would keep rendering under a stale id.
    for (const old of state.children ?? [])
      if (!kept.has(old)) this.prune(profile, old);
    state.children = next;
    state.truncated = reply.truncated;
    state.source = reply.source;
    state.loadedAtMs = reply.loadedAtMs;
  }

  private prune(profile: ProfileTree, id: string) {
    const state = profile.nodes[id];
    if (!state) return;
    for (const child of state.children ?? []) this.prune(profile, child);
    delete profile.nodes[id];
  }

  /** Open nodes, including an unloaded root, in parent-before-child order. */
  private openOrder(profile: ProfileTree): string[] {
    const order: string[] = [];
    const walk = (id: string) => {
      const state = profile.nodes[id];
      if (!state || !state.expanded) return;
      order.push(id);
      for (const child of state.children ?? []) walk(child);
    };
    walk(ROOT);
    return order;
  }
}
