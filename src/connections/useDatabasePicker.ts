import { computed, type Ref, ref, watch } from "vue";
import { errorText } from "./errors";
import { chosenDatabases } from "./form";
import type { ConnectionDraft } from "./types";

export function useDatabasePicker(options: {
  draft: Ref<ConnectionDraft>;
  desktop: Ref<boolean>;
  busy: Ref<boolean>;
  listDatabases: () => Promise<string[] | undefined>;
}) {
  const { draft } = options;
  const choosingDatabases = ref(false);
  // A new profile can start choosing databases before the session database is typed.
  const followSession = ref(false);
  const offeredDatabases = ref<string[]>([]);
  const loadingDatabases = ref(false);
  const databasesError = ref("");
  const databaseFilter = ref("");
  let requestGeneration = 0;
  const allDatabases = computed(
    () => !choosingDatabases.value && draft.value.databases.length === 0,
  );
  watch(
    () => draft.value.database.trim(),
    (session) => {
      if (followSession.value) draft.value.databases = session ? [session] : [];
    },
    { flush: "sync" },
  );
  /**
   * The rows the picker draws: what the server offered, plus anything already
   * chosen that it did not — a database that was renamed or dropped must be
   * visible to be unticked, not silently kept in a profile nobody can see.
   */
  const databaseChoices = computed(() => {
    const offered = offeredDatabases.value;
    const chosen = new Set(chosenDatabases(draft.value));
    const session = draft.value.database.trim();
    const term = databaseFilter.value.trim().toLowerCase();
    const known = new Set([...offered, ...chosen]);
    if (choosingDatabases.value && !known.size && session) known.add(session);
    return [...known]
      .sort((a, b) => a.localeCompare(b))
      .filter((name) => !term || name.toLowerCase().includes(term))
      .map((name) => ({
        name,
        chosen: chosen.has(name),
        // Only once a listing has actually been read: before that, nothing is
        // known to be missing.
        missing: offered.length > 0 && !offered.includes(name),
        session: name === session,
      }));
  });
  // The list belongs to the server it was read from, so a route change takes
  // it away rather than offering another server's databases. What the user
  // chose is their decision and stays.
  watch(
    () => [
      draft.value.engine,
      draft.value.host,
      draft.value.port,
      draft.value.endpointHostname?.trim() || null,
      draft.value.iamEndpointPort ?? null,
      draft.value.username,
      draft.value.tlsMode,
      draft.value.ssh?.host,
      draft.value.ssh?.port,
      draft.value.ssh?.username,
    ],
    () => {
      requestGeneration++;
      offeredDatabases.value = [];
      databasesError.value = "";
      loadingDatabases.value = false;
    },
  );

  /**
   * Ask the server which databases it has. It connects, so it takes the same
   * secret decisions a test does — a stored password is used as it stands, and
   * one typed here is used before it is saved.
   */
  async function loadDatabases() {
    if (options.busy.value || !options.desktop.value || loadingDatabases.value)
      return;
    databasesError.value = "";
    loadingDatabases.value = true;
    const generation = ++requestGeneration;
    try {
      const offered = await options.listDatabases();
      if (offered && generation === requestGeneration)
        offeredDatabases.value = offered;
    } catch (error) {
      // Reported next to the list rather than in the form's own error line:
      // the profile still saves without ever loading it.
      if (generation === requestGeneration)
        databasesError.value = errorText(error);
    } finally {
      if (generation === requestGeneration) loadingDatabases.value = false;
    }
  }

  /**
   * Show every database, or start from the one queries run in. Keep the
   * picker open while the user moves between selections, including none.
   */
  function chooseAllDatabases(all: boolean) {
    choosingDatabases.value = !all;
    followSession.value = !all && !draft.value.database.trim();
    if (all) {
      draft.value.databases = [];
      return;
    }
    const session = draft.value.database.trim();
    draft.value.databases = session ? [session] : [];
  }

  function chooseDatabase(name: string, chosen: boolean) {
    choosingDatabases.value = true;
    followSession.value = false;
    const kept = chosenDatabases(draft.value).filter(
      (database) => database !== name,
    );
    draft.value.databases = chosen ? [...kept, name].sort() : kept;
  }

  function resetDatabases({ resetLoading = false } = {}) {
    choosingDatabases.value = false;
    followSession.value = false;
    requestGeneration++;
    offeredDatabases.value = [];
    databasesError.value = "";
    databaseFilter.value = "";
    // Opening a form starts with an idle picker; closing it leaves an active
    // request to finish and clear its own loading state.
    if (resetLoading) loadingDatabases.value = false;
  }

  return {
    allDatabases,
    databaseChoices,
    databaseFilter,
    databasesError,
    loadingDatabases,
    chooseAllDatabases,
    chooseDatabase,
    loadDatabases,
    resetDatabases,
  };
}
