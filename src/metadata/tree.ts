import { reactive } from "vue";
import { errorText } from "../connections/errors";
import {
  MAX_CHILDREN,
  MIN_SEARCH_CHARS,
  type MetadataApi,
  type MetadataChildren,
  type MetadataNode,
  type MetadataSearchHit,
  type MetadataSource,
} from "./types";

/** U+001F, matching `SEPARATOR` in src-tauri/src/metadata/model.rs. */
export const SEPARATOR = String.fromCharCode(0x1f);
/** The profile itself. The backend addresses its children as a null parent. */
export const ROOT = "";

export const namespaceId = (namespace: string) => `n${SEPARATOR}${namespace}`;
export const relationId = (namespace: string, relation: string) =>
  `t${SEPARATOR}${namespace}${SEPARATOR}${relation}`;
export const columnId = (namespace: string, relation: string, column: string) =>
  `c${SEPARATOR}${namespace}${SEPARATOR}${relation}${SEPARATOR}${column}`;

/** The ancestors of a search hit, outermost first, ending at the hit itself. */
export function hitPath(hit: MetadataSearchHit): string[] {
  const path = [
    namespaceId(hit.namespace),
    relationId(hit.namespace, hit.object),
  ];
  return hit.column === null
    ? path
    : [...path, columnId(hit.namespace, hit.object, hit.column)];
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
    searching: false,
    searchError: "",
    searchToken: 0,
    selectedId: "",
  };
}

/**
 * Expansion state and node storage for the schema explorer, kept out of the
 * component so both can be tested without a DOM. State is held per profile, so
 * switching the active tab's connection and back does not reload a tree the
 * user already opened.
 *
 * Every request carries a token and the profile's generation. A reply applies
 * only if its node still wants it and no refresh happened meanwhile, which is
 * how the result viewport rejects stale reads.
 */
export class SchemaTree {
  readonly profiles = reactive<Record<string, ProfileTree>>({});
  private seq = 0;

  constructor(private api: MetadataApi) {}

  profile(profileId: string): ProfileTree {
    return (this.profiles[profileId] ??= emptyTree());
  }

  /** The visible nodes, flattened depth-first, with markers for the tail. */
  rows(profileId: string): TreeRow[] {
    const profile = this.profiles[profileId];
    if (!profile) return [];
    const out: TreeRow[] = [];
    const walk = (id: string, depth: number) => {
      const state = profile.nodes[id];
      if (!state || !state.children) return;
      for (const childId of state.children) {
        const child = profile.nodes[childId];
        if (!child || !child.node) continue;
        out.push({
          kind: "node",
          id: childId,
          depth,
          node: child.node,
          state: child,
        });
        if (child.expanded) walk(childId, depth + 1);
      }
      if (state.truncated)
        out.push({
          kind: "truncated",
          id: `${id}${SEPARATOR}#truncated`,
          depth,
          parentId: id,
        });
      else if (!state.children.length)
        out.push({
          kind: "empty",
          id: `${id}${SEPARATOR}#empty`,
          depth,
          parentId: id,
        });
    };
    walk(ROOT, 0);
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

  /** Keeps loaded children, so reopening a node costs nothing. */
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
    if (state.children && !refresh) return;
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
      if (state.pending !== token || profile.generation !== generation) return;
      this.apply(profile, state, reply);
      profile.warning = reply.warning ?? "";
    } catch (error) {
      if (state.pending !== token || profile.generation !== generation) return;
      state.error = errorText(error);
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
   * Discard the profile's cached tree and load every open node again. The
   * generation is raised first, so a read that began under the old tree can no
   * longer write into it even if the discard itself fails.
   */
  async refresh(profileId: string): Promise<void> {
    const profile = this.profile(profileId);
    profile.generation++;
    const order = this.openOrder(profile);
    // Everything below the root goes, rather than being emptied in place: a
    // node the reload no longer reports would otherwise be left behind with
    // nothing to prune it, and every refresh would add more of them.
    const root = profile.nodes[ROOT];
    if (!root) return;
    profile.nodes = { [ROOT]: root };
    root.children = null;
    root.truncated = false;
    root.error = "";
    root.loading = false;
    root.pending = 0;
    try {
      await this.api.refresh(profileId);
    } catch (error) {
      const root = profile.nodes[ROOT];
      if (root) root.error = errorText(error);
      return;
    }
    for (const id of order) {
      // An ancestor's reload prunes what it no longer reports, so a node that
      // disappeared is skipped rather than resurrected as a ghost.
      if (!profile.nodes[id]) continue;
      await this.expand(profileId, id, true);
    }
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
      profile.searching = false;
      return;
    }
    const generation = profile.generation;
    profile.searching = true;
    try {
      const reply = await this.api.search(profileId, trimmed);
      if (profile.searchToken !== token || profile.generation !== generation)
        return;
      profile.hits = reply.hits;
      profile.hitsTruncated = reply.truncated;
    } catch (error) {
      if (profile.searchToken !== token || profile.generation !== generation)
        return;
      profile.hits = [];
      profile.hitsTruncated = false;
      profile.searchError = errorText(error);
    } finally {
      if (profile.searchToken === token) profile.searching = false;
    }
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
        // Listings stop at the cap, which is the case search exists for, and
        // the one case where a hit has no node to reveal.
        profile.searchError = state.truncated
          ? `Only the first ${MAX_CHILDREN} are listed here, so ${hit.object} cannot be shown in the tree.`
          : `${hit.object} is no longer in the tree. Refresh to reload it.`;
        return "";
      }
      parent = id;
    }
    profile.selectedId = parent;
    return parent;
  }

  /** Drop a profile's tree: it was deleted, or its target changed. */
  forget(profileId: string) {
    const profile = this.profiles[profileId];
    if (!profile) return;
    profile.generation++;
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

  /** Loaded, open nodes, parents before children, so a reload can replay them. */
  private openOrder(profile: ProfileTree): string[] {
    const order: string[] = [];
    const walk = (id: string) => {
      const state = profile.nodes[id];
      if (!state || !state.expanded || !state.children) return;
      order.push(id);
      for (const child of state.children) walk(child);
    };
    walk(ROOT);
    return order;
  }
}
