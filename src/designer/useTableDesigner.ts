import { suggestedIndexName } from "./indexes";
import { removalObjects } from "./dependencies";
import { recoverDraft } from "./recover";
import { computed, ref, shallowRef } from "vue";
import type { ConnectionProfile } from "../connections/types";
import { errorText } from "../connections/errors";
import {
  objectProfileTarget,
  type StaleGuard,
} from "../metadata/objectActions";
import type { MetadataNode } from "../metadata/types";
import { designScript } from "./generate";
import {
  addColumn,
  addIndex,
  removeColumn,
  blankDraft,
  draftFromStructure,
  fallbackTypes,
  type TableDraft,
  type TableStructure,
} from "./model";
import { validateDraft } from "./validate";

export interface DesignerApi {
  tableStructure(profileId: string, nodeId: string): Promise<TableStructure>;
  columnTypes(profileId: string, database: string): Promise<string[]>;
  listing(profileId: string, parentId: string): Promise<MetadataNode[]>;
}
export type DesignerMode =
  | { kind: "create"; database: string; namespace: string }
  | ({
      database: string;
      namespace: string;
      name: string;
      nodeId: string;
    } & (
      | { kind: "modify" | "addColumn" | "addIndex" }
      | { kind: "editColumn" | "dropColumn"; column: string }
    ));
/** What the dialog gives the console: the script, its tab, and whether to run it. */
export interface DesignerHandoff {
  sql: string;
  title: string;
  database: string;
  run: boolean;
  /** Return to the retained form when its console cannot finish the script. */
  onExecuted?: (error: string | null) => void;
  dropContext?: import("../queries/safety").ColumnDropContext;
}

export const STALE_TABLE =
  "The table changed after this dialog read it. Reload to start again from its current structure; your edits will be discarded.";
export const STALE_ROUTE =
  "This connection's settings changed while the dialog was open. Close it and open the table again.";

/**
 * The dialog's state. It produces text only: `prepare` re-reads the table and
 * checks the route the dialog opened on, and returns a script for a console
 * to run, or null with the reason in `applyError`.
 */
export function useTableDesigner(
  api: DesignerApi,
  profile: ConnectionProfile,
  mode: DesignerMode,
  guard: Pick<StaleGuard, "profile">,
) {
  const target = objectProfileTarget(profile);
  const status = ref<"loading" | "ready" | "failed">("loading");
  const loadError = ref("");
  const applyError = ref("");
  const stale = ref(false);
  const busy = ref(false);
  const recovery = ref<string[]>([]);
  const recoveryConflicts = ref<string[]>([]);
  const indexTarget = ref<number | null>(null);
  const original = shallowRef<TableStructure | null>(null);
  const draft = ref<TableDraft>(
    blankDraft(profile.engine, mode.database, mode.namespace),
  );
  let initial = JSON.stringify(draft.value);
  const typeNames = ref<string[]>(fallbackTypes(profile.engine));
  const problems = computed(() => validateDraft(draft.value, original.value));
  const invalidFields = computed(
    () => new Set(problems.value.map((problem) => problem.field)),
  );
  const fieldAttrs = (field: string) => ({
    "data-field": field,
    "aria-invalid": invalidFields.value.has(field),
  });
  const script = computed(() =>
    problems.value.length ? null : designScript(original.value, draft.value),
  );
  const changed = computed(() => JSON.stringify(draft.value) !== initial);
  const canApply = computed(
    () =>
      status.value === "ready" &&
      !busy.value &&
      !stale.value &&
      !recoveryConflicts.value.length &&
      !!script.value?.statements.length,
  );

  async function load() {
    recovery.value = [];
    recoveryConflicts.value = [];
    status.value = "loading";
    loadError.value = "";
    applyError.value = "";
    stale.value = false;
    void api.columnTypes(profile.id, mode.database).then(
      (names) => {
        if (names.length) typeNames.value = names;
      },
      () => {},
    );
    try {
      if (mode.kind !== "create") {
        const structure = await api.tableStructure(profile.id, mode.nodeId);
        original.value = structure;
        draft.value = draftFromStructure(structure);
        if (mode.kind === "addColumn") addColumn(draft.value);
        if (mode.kind === "addIndex") {
          const name = suggestedIndexName(draft.value, structure);
          const index = addIndex(draft.value);
          index.name = name;
          indexTarget.value = index.uid;
        }
        if (
          (mode.kind === "editColumn" || mode.kind === "dropColumn") &&
          !draft.value.columns.some((column) => column.original === mode.column)
        )
          throw new Error(
            "The column no longer exists. Refresh the table and try again.",
          );
      } else {
        original.value = null;
        draft.value = blankDraft(profile.engine, mode.database, mode.namespace);
      }
      if (mode.kind === "dropColumn") {
        const column = draft.value.columns.find(
          (c) => c.original === mode.column,
        );
        if (column) removeColumn(draft.value, column.uid);
      }
      initial = JSON.stringify(draft.value);
      status.value = "ready";
    } catch (error) {
      loadError.value = `Could not read ${mode.kind !== "create" ? mode.name : "the schema"}: ${errorText(error)}`;
      status.value = "failed";
    }
  }

  async function prepare(run: boolean): Promise<DesignerHandoff | null> {
    const current = script.value;
    if (!canApply.value || !current) return null;
    busy.value = true;
    applyError.value = "";
    try {
      if (mode.kind !== "create") {
        const fresh = await api.tableStructure(profile.id, mode.nodeId);
        const errors = validateDraft(draft.value, fresh);
        if (errors.length) {
          applyError.value = errors.map((p) => p.message).join(" ");
          return null;
        }
        if (
          JSON.stringify({ ...fresh, relationNames: undefined }) !==
          JSON.stringify({ ...original.value, relationNames: undefined })
        ) {
          stale.value = true;
          applyError.value = STALE_TABLE;
          return null;
        }
      }
      const now = guard.profile();
      if (!now || objectProfileTarget(now) !== target) {
        applyError.value = STALE_ROUTE;
        return null;
      }
      return {
        sql: current.sql,
        title:
          mode.kind === "create"
            ? `Create table ${draft.value.name}`
            : mode.kind === "addIndex"
              ? `Add index to ${mode.name}`
              : mode.kind === "addColumn"
                ? `Add column to ${mode.name}`
                : mode.kind === "dropColumn"
                  ? `Drop column ${mode.column} from ${mode.name}`
                  : mode.kind === "editColumn"
                    ? `Edit column ${mode.column} in ${mode.name}`
                    : `Modify table ${mode.name}`,
        database: mode.database,
        run,
        ...(draft.value.columns.some((c) => c.dropped)
          ? {
              dropContext: {
                column: draft.value.columns
                  .filter((c) => c.dropped)
                  .map((c) => c.original)
                  .join(", "),
                columnCount: draft.value.columns.filter((c) => c.dropped)
                  .length,
                table: `${draft.value.namespace}.${draft.value.originalName ?? draft.value.name}`,
                objects: removalObjects(draft.value),
              },
            }
          : {}),
      };
    } catch (error) {
      applyError.value = `Could not check the table before applying: ${errorText(error)}`;
      return null;
    } finally {
      busy.value = false;
    }
  }

  async function recoverExecution(error: string) {
    applyError.value = `${error} Your changes have been kept. Earlier statements may have succeeded; review the table before retrying.`;
    if (mode.kind === "create" || !original.value) return;
    busy.value = true;
    try {
      // Vue proxies are deliberately stripped at the recovery boundary.
      const wanted = JSON.parse(JSON.stringify(draft.value)) as TableDraft;
      const fresh = await api.tableStructure(profile.id, mode.nodeId);
      const result = recoverDraft(original.value, wanted, fresh);
      if (result.conflicts.length) {
        recoveryConflicts.value = result.conflicts;
        return;
      }
      original.value = fresh;
      const targetName = wanted.indexes.find(
        (i) => i.uid === indexTarget.value,
      )?.name;
      draft.value = result.draft;
      if (targetName)
        indexTarget.value =
          result.draft.indexes.find((i) => i.name === targetName)?.uid ?? null;
      initial = JSON.stringify(draftFromStructure(fresh));
      stale.value = false;
      recoveryConflicts.value = [];
      recovery.value = result.applied.length
        ? result.applied
        : [
            "The current structure was checked. Review the remaining SQL before retrying.",
          ];
    } catch (error) {
      recoveryConflicts.value = [
        `Could not refresh the remaining changes: ${errorText(error)}`,
      ];
    } finally {
      busy.value = false;
    }
  }

  return {
    indexTarget,
    recovery,
    recoveryConflicts,
    recoverExecution,
    status,
    loadError,
    applyError,
    stale,
    busy,
    original,
    draft,
    typeNames,
    problems,
    fieldAttrs,
    script,
    changed,
    canApply,
    load,
    prepare,
  };
}

export type TableDesigner = ReturnType<typeof useTableDesigner>;
