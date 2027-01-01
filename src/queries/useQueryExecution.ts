import { computed, onBeforeUnmount, shallowRef, type Ref, watch } from "vue";
import type {
  ChangeDesc,
  EditorState,
  Text,
  Transaction,
} from "@codemirror/state";
import type { Engine } from "../connections/types";
import {
  captureExecution,
  EXPLAIN_PREFIX,
  mapErrorRange,
  positionInEditor,
  type EditorError,
  type ExecutionOrigin,
} from "./errors";
import {
  QuerySessions,
  type QueryMessage,
  type TableReadContext,
} from "./sessions";
import { onSessionLost, createQueryApi, queriesAvailable } from "./api";
import { checkQuerySafety, type QueryWarning } from "./safety";

interface ExecutionMapping {
  document: Text;
  changes: ChangeDesc;
}

export function useQueryExecution(options: {
  activeId: Ref<string>;
  isPrivate?: (tabId: string) => boolean;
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
    createQueryApi(options.isPrivate),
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

  const mappings = new WeakMap<ExecutionOrigin, ExecutionMapping>();
  const pendingOrigins = new Map<string, Set<ExecutionOrigin>>();
  function mapEditorChanges(id: string, transactions: readonly Transaction[]) {
    if (!transactions.some((transaction) => transaction.docChanged)) return;
    const origins = new Set(pendingOrigins.get(id));
    const latest = sessions.origin(id);
    if (latest) origins.add(latest);
    for (const transaction of transactions) {
      if (!transaction.docChanged) continue;
      for (const origin of origins) {
        const prior = mappings.get(origin);
        if ((prior?.document ?? origin.document) !== transaction.startState.doc)
          continue;
        mappings.set(origin, {
          document: transaction.newDoc,
          changes: prior
            ? prior.changes.composeDesc(transaction.changes)
            : transaction.changes.desc,
        });
      }
    }
  }

  const selectedError = shallowRef<QueryMessage>();
  const originErrors = computed(() => {
    const origin = sessions.origin(activeId.value);
    const messages = session.value.latestExecution?.messages;
    const errors = new Map<QueryMessage, EditorError>();
    for (const message of messages ?? []) {
      if (!origin) break;
      if (message.kind !== "error") continue;
      const range = positionInEditor(origin, origin.document, message.position);
      if (range) errors.set(message, { ...range, message: message.text });
    }
    return { origin, errors };
  });
  const editorErrors = computed(() => {
    const { origin, errors } = originErrors.value;
    const doc = activeTab.value.state.doc;
    if (!origin || origin.document === doc) return errors;
    const result = new Map<QueryMessage, EditorError>();
    const mapping = mappings.get(origin);
    if (mapping?.document !== doc) return result;
    for (const [message, error] of errors) {
      const mapped = mapErrorRange(
        error,
        mapping.changes,
        origin.document,
        doc,
      );
      if (mapped) result.set(message, mapped);
    }
    return result;
  });
  const canNavigate = (message: QueryMessage) =>
    editorErrors.value.has(message);
  const errorPosition = computed(() => {
    const selected = selectedError.value;
    const errors = editorErrors.value;
    return (
      (selected && errors.get(selected)) ?? errors.values().next().value ?? null
    );
  });

  function navigateError(message: QueryMessage) {
    const error = editorErrors.value.get(message);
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
    const engine =
      options.engineOf?.(id) ?? sessions.states[id]?.snapshot?.engine;
    const origin =
      chosenOrigin ??
      (fullDocument
        ? { document: state.doc, sql: state.doc.toString(), from: 0, engine }
        : captureExecution(state, engine));
    const pending = pendingOrigins.get(id) ?? new Set<ExecutionOrigin>();
    pending.add(origin);
    pendingOrigins.set(id, pending);
    try {
      await sessions.run(
        id,
        origin.parameters?.sql ?? origin.sql,
        origin,
        tableRead && !origin.explain && origin.sql === state.doc.toString()
          ? tableRead
          : undefined,
      );
    } finally {
      pending.delete(origin);
      if (!pending.size) pendingOrigins.delete(id);
    }
    // A refused, superseded or closing submission must not publish another
    // query's result to the pager. Do not recreate a closed session here.
    const session = sessions.states[id];
    if (!session || session.closing || sessions.origin(id) !== origin) return;
    return {
      sql: origin.explain ? EXPLAIN_PREFIX + origin.sql : origin.sql,
      outcome: session.latestExecution,
    };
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
    mapEditorChanges,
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
