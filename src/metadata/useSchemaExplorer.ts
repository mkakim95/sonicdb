import {
  computed,
  getCurrentInstance,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import {
  metadataApi,
  metadataAvailable,
  onMetadataDisconnected,
  onMetadataInvalidated,
} from "./api";
import { ROOT, SchemaTree, type TreeRow } from "./tree";
import type { MetadataApi, MetadataSearchHit } from "./types";
import { sidebarRows, type SidebarRow } from "./sidebar";
import { explorerTargetChanged } from "../connections/form";
import { groupProfiles } from "../connections/folders";
import type { ConnectionProfile } from "../connections/types";

/** How often an open connection's visible nodes are revalidated. */
const REVALIDATE_MS = 30_000;
/** Typing settles for this long before the server is asked. */
const SEARCH_DEBOUNCE_MS = 180;

/** What the explorer is shown, and re-reads whenever the workbench changes it. */
export interface ExplorerInput {
  profiles: ConnectionProfile[];
  madeFolders: string[];
  /** The connection the active SQL tab is bound to, or an empty string. */
  sessionProfileId: string;
  sessionActive: boolean;
}

export interface ExplorerDeps {
  /** Put the selected row in view once the tree has drawn it. */
  scrollToSelected?: () => void;
  api?: MetadataApi;
  available?: boolean;
  onInvalidated?: (
    callback: (profileId: string) => void,
  ) => Promise<() => void>;
  onDisconnected?: (
    callback: (profileId: string) => void,
  ) => Promise<() => void>;
}

/**
 * Everything the schema explorer holds that is not a DOM node: which
 * connections and folders are open, which are paused, what was searched, the
 * tree itself, the revalidation timer and the backend's own events. The
 * component keeps the markup and hands the rest here, and `sidebarRows` builds
 * the rows from this state without either.
 *
 * `start`/`stop` are the mounted lifetime. They are wired to the component's
 * own when there is one, and returned so this can be driven without it.
 */
export function useSchemaExplorer(
  input: ExplorerInput,
  deps: ExplorerDeps = {},
) {
  const desktop = deps.available ?? metadataAvailable();
  const tree = new SchemaTree(deps.api ?? metadataApi);
  const onInvalidated = deps.onInvalidated ?? onMetadataInvalidated;
  const onDisconnected = deps.onDisconnected ?? onMetadataDisconnected;
  const scrollToSelected = deps.scrollToSelected ?? (() => {});

  const term = ref("");
  /** Connections whose objects are open. Collapsing keeps the loaded tree. */
  const open = ref(new Set<string>());
  /**
   * Folders the user has closed, rather than the ones they have opened: a
   * folder that has just appeared — because a connection was filed into it —
   * has to show what it now holds, or filing one would look like losing it.
   */
  const closedFolders = ref(new Set<string>());
  const pausedProfiles = ref(new Set<string>());
  /** The connection the search box and the selection belong to. */
  const focused = ref("");
  const listenerError = ref("");
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setInterval> | undefined;
  let stopDisconnection: (() => void) | undefined;
  let stopInvalidation: (() => void) | undefined;
  let alive = true;

  const paused = (id: string) => pausedProfiles.value.has(id);
  const opened = (id: string) => open.value.has(id);
  const folderOpen = (name: string) => !closedFolders.value.has(name);
  const rootOf = (id: string) => tree.profiles[id]?.nodes[ROOT];

  /** Searches, hits and scope belong to one connection: the focused one. */
  const target = computed(() => focused.value || input.sessionProfileId || "");
  const state = computed(() =>
    target.value ? tree.profiles[target.value] : undefined,
  );
  const targetName = computed(
    () => input.profiles.find(({ id }) => id === target.value)?.name ?? "",
  );
  /**
   * What the last search actually covered, when that is less than the tree
   * shows. PostgreSQL reads one database's catalog per connection, so search
   * covers the database the connection is in and an empty result would
   * otherwise read as an empty server.
   */
  const searchScope = computed(() => {
    const scope = state.value?.searchScope ?? [];
    return state.value?.term && scope.length ? scope.join(", ") : "";
  });

  /** The sidebar's top level: folders and unfiled connections in name order. */
  const entries = computed(() =>
    groupProfiles(input.profiles, input.madeFolders),
  );
  const rows = computed<SidebarRow[]>(() =>
    sidebarRows({
      entries: entries.value,
      closedFolders: closedFolders.value,
      opened,
      openRows: (profileId, depth) => tree.openRows(profileId, depth),
    }),
  );

  const selectedFolder = ref("");
  function selected(row: SidebarRow): boolean {
    if (row.kind === "folder") return selectedFolder.value === row.name;
    if (selectedFolder.value || focused.value !== row.profileId) return false;
    const id = tree.profiles[row.profileId]?.selectedId;
    return row.kind === "object"
      ? id === row.row.id
      : focused.value === row.profileId && id === ROOT;
  }

  // Picking a connection for the active tab opens it, as choosing a data
  // source does in DataGrip: the tab's own objects are the ones a user just
  // asked for.
  watch(
    () => input.sessionProfileId,
    (profileId) => {
      if (!profileId) return;
      selectedFolder.value = "";
      focused.value = profileId;
      if (!desktop || paused(profileId)) return;
      const already = opened(profileId);
      open.value.add(profileId);
      if (already) void tree.revalidate(profileId);
      else void tree.expand(profileId, ROOT);
    },
    { immediate: true },
  );

  watch(
    target,
    (profileId) => {
      clearTimeout(debounce);
      if (desktop && profileId && !paused(profileId)) searchFor(term.value);
    },
    { flush: "sync" },
  );

  watch(
    () => input.sessionActive,
    (active) => {
      const profileId = input.sessionProfileId;
      if (active && desktop && profileId && paused(profileId)) {
        pausedProfiles.value.delete(profileId);
        void tree.revalidate(profileId);
      }
    },
  );

  // What a role can see depends on the target, and what the tree shows depends
  // on the databases chosen for it, so a profile that changed either must lose
  // its tree; the backend's cache fingerprint makes the same cut.
  // The form already owns what a target is, the SSH route included, so this
  // asks it rather than restating the field list: a field added there must not
  // have to be remembered here to keep a tree from outliving its server.
  const targets = new Map<string, ConnectionProfile>();
  watch(
    () => input.profiles,
    (profiles) => {
      const present = new Set<string>();
      for (const profile of profiles) {
        present.add(profile.id);
        const previous = targets.get(profile.id);
        if (previous && explorerTargetChanged(profile, previous)) {
          tree.forget(profile.id);
          if (desktop && opened(profile.id) && !paused(profile.id))
            void tree.expand(profile.id, ROOT);
        }
        // A snapshot, because this watcher is deep: an edit applied to the
        // profile in place would otherwise compare against itself.
        targets.set(profile.id, {
          ...profile,
          ssh: profile.ssh ? { ...profile.ssh } : null,
          databases: [...(profile.databases ?? [])],
        });
      }
      for (const id of [...targets.keys()])
        if (!present.has(id)) {
          targets.delete(id);
          open.value.delete(id);
          pausedProfiles.value.delete(id);
          if (focused.value === id) focused.value = "";
          tree.forget(id);
        }
    },
    { immediate: true, deep: true },
  );

  /** Subscribe to the backend's own events and start the revalidation timer. */
  async function start() {
    if (!desktop) return;
    alive = true;
    expiry = setInterval(() => {
      for (const profileId of open.value)
        if (!paused(profileId)) void tree.revalidate(profileId);
    }, REVALIDATE_MS);
    try {
      const disconnected = await onDisconnected((profileId) => {
        pausedProfiles.value.add(profileId);
        tree.forget(profileId);
        if (profileId === target.value) {
          clearTimeout(debounce);
          term.value = "";
        }
      });
      if (!alive) disconnected();
      else stopDisconnection = disconnected;
      const stopped = await onInvalidated((profileId) => {
        if (paused(profileId)) return;
        if (opened(profileId)) void tree.refresh(profileId, false);
        else tree.forget(profileId);
      });
      if (!alive) stopped();
      else stopInvalidation = stopped;
    } catch {
      listenerError.value =
        "Automatic object updates are unavailable. Use Refresh after changing the schema.";
    }
  }

  function stop() {
    alive = false;
    clearTimeout(debounce);
    clearInterval(expiry);
    stopInvalidation?.();
    stopDisconnection?.();
    stopInvalidation = undefined;
    stopDisconnection = undefined;
  }

  if (getCurrentInstance()) {
    onMounted(start);
    onBeforeUnmount(stop);
  }

  function selectFolder(name: string) {
    selectedFolder.value = name;
  }

  /** Open or close a folder. Nothing under it is forgotten by closing it. */
  function toggleFolder(name: string) {
    selectFolder(name);
    if (closedFolders.value.has(name)) closedFolders.value.delete(name);
    else closedFolders.value.add(name);
  }

  function selectConnection(profileId: string) {
    selectedFolder.value = "";
    focused.value = profileId;
    tree.select(profileId, ROOT);
  }

  /** Open or close a connection. Its tree survives a collapse. */
  function toggleConnection(profile: ConnectionProfile) {
    selectConnection(profile.id);
    if (profile.redshiftDataApi) return void open.value.delete(profile.id);
    if (opened(profile.id)) return void open.value.delete(profile.id);
    open.value.add(profile.id);
    if (desktop && !paused(profile.id)) void tree.expand(profile.id, ROOT);
  }

  function activate(
    profileId: string,
    row: Extract<TreeRow, { kind: "node" }>,
    expand = true,
  ) {
    selectedFolder.value = "";
    focused.value = profileId;
    tree.select(profileId, row.id);
    if (expand && row.node.expandable) void tree.toggle(profileId, row.id);
  }

  function retry(profileId: string, id: string) {
    void tree.expand(profileId, id, true);
  }

  function refresh(profile: ConnectionProfile) {
    if (profile.redshiftDataApi) return;
    selectedFolder.value = "";
    focused.value = profile.id;
    pausedProfiles.value.delete(profile.id);
    open.value.add(profile.id);
    void tree.refresh(profile.id);
  }

  /** Type into the search box: the term shows at once, the server waits. */
  function searchFor(text: string) {
    term.value = text;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      const profileId = target.value;
      if (profileId && !paused(profileId)) void tree.search(profileId, text);
    }, SEARCH_DEBOUNCE_MS);
  }

  async function reveal(hit: MetadataSearchHit, requestedProfileId?: string) {
    const profileId = requestedProfileId ?? target.value;
    if (!profileId || paused(profileId)) return;
    selectedFolder.value = "";
    focused.value = profileId;
    const profile = input.profiles.find((p) => p.id === profileId);
    if (profile?.folder) closedFolders.value.delete(profile.folder);
    open.value.add(profileId);
    const id = await tree.reveal(profileId, hit);
    await nextTick();
    if (
      !alive ||
      !id ||
      target.value !== profileId ||
      tree.profiles[profileId]?.selectedId !== id
    )
      return;
    scrollToSelected();
  }

  function collapseAll() {
    for (const [profileId, profile] of Object.entries(tree.profiles)) {
      for (const id of Object.keys(profile.nodes))
        if (id !== ROOT) tree.collapse(profileId, id);
    }
    open.value.clear();
    closedFolders.value = new Set(
      entries.value.flatMap((entry) =>
        entry.kind === "folder" ? [entry.name] : [],
      ),
    );
  }
  return {
    collapseAll,
    desktop,
    tree,
    term,
    listenerError,
    target,
    targetName,
    searchScope,
    state,
    rows,
    paused,
    opened,
    folderOpen,
    rootOf,
    selected,
    selectFolder,
    selectConnection,
    start,
    stop,
    toggleFolder,
    toggleConnection,
    activate,
    retry,
    refresh,
    searchFor,
    reveal,
  };
}
