import { computed, onBeforeUnmount, shallowRef, type Ref, watch } from "vue";
import type { EditorState } from "@codemirror/state";
import type { Engine } from "../connections/types";
import {
  captureExecution,
  positionInEditor,
  type EditorError,
  type ExecutionOrigin,
} from "./errors";
import {
  QuerySessions,
  type QueryMessage,
  type TableReadContext,
} from "./sessions";
import { onSessionLost, queryApi, queriesAvailable } from "./api";
import { checkQuerySafety, type QueryWarning } from "./safety";

export function useQueryExecution(options: {
  activeId: Ref<string>;
  activeTab: Ref<{ state: EditorState }>;
  getState: (id: string) => EditorState | undefined;
  engineOf?: (id: string) => Engine | undefined;
  routeFor?: (tabId: string, profileId: string) => string | null;
  revealActiveError?: (error: EditorError) => void;
  /** Reopen a lost session on Run when it provably held no state. */
  autoReconnect?: Ref<boolean>;
  confirmDangerous?: (
    id: string,
    sql: string,
    warnings: QueryWarning[],
  ) => Promise<boolean>;
}) {
  const { activeId, activeTab } = options;
  const sessions = new QuerySessions(
    queryApi,
    undefined,
    async (id, sql) => {
      const tab = sessions.get(id);
      const profileId = tab.profileId;
      const database = tab.database;
      const warnings = await checkQuerySafety(profileId, sql);
      if (
        sessions.states[id] !== tab ||
        tab.closing ||
        tab.profileId !== profileId ||
        tab.database !== database
      )
        return false;
      if (!warnings.length) return "safe";
      return (await options.confirmDangerous?.(id, sql, warnings))
        ? "confirmed"
        : false;
    },
    options.routeFor,
  );
  sessions.autoReconnect = () => options.autoReconnect?.value ?? true;
  let stopLostListener: (() => void) | undefined;
  let unmounted = false;
  void onSessionLost((tabId) => void sessions.markLost(tabId))
    .then((stop) => {
      if (unmounted) stop();
      else stopLostListener = stop;
    })
    .catch(() => {});
  const desktop = queriesAvailable();
  const revealActiveError = options.revealActiveError ?? (() => {});

  watch(
    activeId,
    (id) => {
      void sessions.activate(id);
    },
    { immediate: true },
  );

  const session = computed(() => sessions.get(activeId.value));
  const poller = setInterval(() => {
    for (const [id, state] of Object.entries(sessions.states))
      if (state.busy) void sessions.poll(id);
  }, 250);
  const resultPoller = setInterval(() => {
    if (session.value.busy) void sessions.pollResult(activeId.value);
  }, 100);

  const canNavigate = computed(
    () =>
      !!session.value.latestExecution &&
      sessions.origin(activeId.value)?.document === activeTab.value.state.doc,
  );

  const selectedError = shallowRef<QueryMessage>();
  function editorError(message?: QueryMessage): EditorError | null {
    if (!message || message.kind !== "error") return null;
    const range = positionInEditor(
      sessions.origin(activeId.value),
      activeTab.value.state.doc,
      message.position,
    );
    return range && { ...range, message: message.text };
  }
  const errorPosition = computed(() => {
    const messages = session.value.latestExecution?.messages;
    const selected = selectedError.value;
    return editorError(
      selected && messages?.includes(selected)
        ? selected
        : messages?.find((m) => m.kind === "error" && m.position !== null),
    );
  });

  function navigateError(message: QueryMessage) {
    if (!session.value.latestExecution?.messages.includes(message)) return;
    const error = editorError(message);
    if (!error) return;
    selectedError.value = message;
    revealActiveError(error);
  }

  // Returns the submission so a caller that owns the statement — the pager —
  // can read what came back before deciding what to draw.
  async function runQuery(
    id: string,
    fullDocument = false,
    tableRead?: TableReadContext,
    chosenOrigin?: ExecutionOrigin,
  ) {
    const state = options.getState(id);
    if (!desktop || !state) return;
    const origin =
      chosenOrigin ??
      (fullDocument
        ? { document: state.doc, sql: state.doc.toString(), from: 0 }
        : captureExecution(
            state,
            options.engineOf?.(id) ?? sessions.states[id]?.snapshot?.engine,
          ));
    await sessions.run(
      id,
      origin.parameters?.sql ?? origin.sql,
      origin,
      tableRead && origin.sql === state.doc.toString() ? tableRead : undefined,
    );
    // A refused, superseded or closing submission must not publish another
    // query's result to the pager. Do not recreate a closed session here.
    const session = sessions.states[id];
    if (!session || session.closing || sessions.origin(id) !== origin) return;
    return { sql: origin.sql, outcome: session.latestExecution };
  }

  async function disconnect() {
    const id = activeId.value;
    const profileId = session.value.profileId;
    // The database is part of what this tab connects with, so reconnecting
    // keeps it: a tab opened on another database of the server would
    // otherwise come back pointed at the profile's own.
    const database = session.value.database;
    try {
      await sessions.close(id);
      sessions.select(id, profileId, database);
    } catch {
      /* Error is visible in session controls. */
    }
  }

  function reconnect() {
    return sessions.reconnect(activeId.value);
  }

  /** Lost tabs on the active tab's connection, this one included. */
  const lostTabCount = computed(() =>
    session.value.profileId
      ? sessions.lostTabs(session.value.profileId).length
      : 0,
  );
  function reconnectAll() {
    const profileId = session.value.profileId;
    return profileId ? sessions.reconnectProfile(profileId) : 0;
  }

  /**
   * Point the tab in front at another database of the same connection. A
   * PostgreSQL session cannot leave the database it connected to, so a bound
   * tab closes its session and the next run opens one there; an unbound tab
   * just changes what it will connect to. The toolbar asks first when that
   * would roll back an open transaction.
   */
  async function switchDatabase(database: string, reconnect = false) {
    const id = activeId.value;
    const current = session.value;
    if (
      current.busy ||
      current.checking ||
      current.closing ||
      !current.profileId
    )
      return;
    if (current.database === database && !reconnect) return;
    const profileId = current.profileId;
    try {
      await sessions.rebind(id, profileId, database);
    } catch {
      return; /* Error is visible in session controls. */
    }
  }

  /**
   * Rebind the tab to another connection. Closing a bound session releases
   * its server session; the next query opens one for the newly selected
   * profile. The toolbar asks first only when the session holds a transaction.
   */
  async function switchConnection(profileId: string) {
    const id = activeId.value;
    const current = session.value;
    if (current.closing || current.checking) return false;
    if (current.profileId === profileId && !current.database) return true;
    try {
      await sessions.rebind(id, profileId);
    } catch {
      return false; /* Error is visible in session controls. */
    }
    return sessions.get(id).profileId === profileId;
  }

  onBeforeUnmount(() => {
    unmounted = true;
    stopLostListener?.();
    clearInterval(poller);
    clearInterval(resultPoller);
  });

  return {
    sessions,
    desktop,
    session,
    canNavigate,
    errorPosition,
    navigateError,
    runQuery,
    disconnect,
    reconnect,
    reconnectAll,
    lostTabCount,
    switchDatabase,
    switchConnection,
  };
}
