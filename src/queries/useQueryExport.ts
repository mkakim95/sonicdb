import { computed, ref, type Ref } from "vue";
import type { EditorState } from "@codemirror/state";
import type { Engine } from "../connections/types";
import type { QueryTab } from "./sessions";
import { captureExecution } from "./errors";
import { canRunQuery } from "./status";
import {
  fullExportApi,
  exportFormatLabels,
  type ExportOptions,
  type FullExportProgress,
  type QueryExportSource,
} from "./fullExport";
import { resultErrorText } from "./resultError";
import { formatByteCount } from "./analysis";
import { invokeCommand } from "../ipc/commands";
import { formatRows } from "../formatCount";

/** A full export owns its captured query and progress independently of tab switches. */
export function useQueryExport(options: {
  session: Ref<QueryTab>;
  state: () => EditorState;
  engine: () => Engine | undefined;
  targetKey: () => string | null;
  currentKey: (id: string) => string | null;
  usesDataApi?: (id: string) => boolean;
  desktop: boolean;
}) {
  type QueryExportState = FullExportProgress & {
    id: string;
    formatLabel: string;
    busy: boolean;
    saved: boolean;
    message: string;
  };
  const queryExport = ref<QueryExportState | null>(null);
  const exportDialogOpen = ref(false);
  const resultSource = ref<QueryExportSource | null>(null);
  function editorSource(): QueryExportSource {
    const s = options.session.value;
    return {
      profileId: s.profileId,
      targetKey: options.targetKey(),
      database:
        s.snapshot?.connected && s.snapshot.engine === "clickhouse"
          ? (s.snapshot.currentDatabase ?? null)
          : s.database,
      sql: captureExecution(options.state(), options.engine()).sql,
    };
  }
  const exportPreview = ref<QueryExportSource>({
    profileId: "",
    targetKey: null,
    database: "",
    sql: "",
  });
  const exportProblem = computed(() => {
    const source = exportPreview.value;
    if (options.usesDataApi?.(source.profileId))
      return "For complete results over Redshift Data API, use UNLOAD to S3. You can also export the rows already loaded.";
    if (source.database === null)
      return "The current database is unknown. Reconnect or select a database before exporting.";
    if (
      !source.targetKey ||
      source.targetKey !== options.currentKey(source.profileId)
    )
      return "The connection route changed or is unavailable. Run the query on the intended connection before exporting.";
    return "";
  });
  async function revealExport() {
    const current = queryExport.value;
    if (!current?.saved) return;
    try {
      await invokeCommand("reveal_query_export", { exportId: current.id });
    } catch (error) {
      if (queryExport.value === current)
        current.message = resultErrorText(
          error,
          "Could not reveal the export.",
        );
    }
  }
  function openQueryExport(source?: QueryExportSource) {
    resultSource.value = source ?? null;
    exportPreview.value = source ?? editorSource();
    exportDialogOpen.value = true;
  }
  function closeQueryExport() {
    exportDialogOpen.value = false;
    resultSource.value = null;
  }
  const queryExportLabel = computed(() => {
    const current = queryExport.value;
    if (!current) return "";
    if (!current.busy) return current.message;
    if (current.message) return current.message;
    if (current.cancelling)
      return `Cancelling export… ${formatRows(current.rows)} written.`;
    if (current.stage === "choosing")
      return `Choose a ${current.formatLabel} destination…`;
    if (current.stage === "connecting") return "Connecting for full export…";
    if (current.stage === "finishing")
      return `Finishing ${current.formatLabel}… ${formatRows(current.rows)} written.`;
    return `${formatRows(current.rows)} written · ${formatByteCount(String(current.bytes))}`;
  });
  async function startQueryExport(exportOptions: ExportOptions) {
    if (exportProblem.value) return;
    const retainedSource = resultSource.value;
    closeQueryExport();
    if (queryExport.value?.busy) return;
    const current = options.session.value;
    const { sql, profileId, targetKey, database } = exportPreview.value;
    if (!targetKey || database === null) return;
    if (retainedSource) {
      if (!retainedSource.profileId || !sql.trim() || !options.desktop) return;
    } else if (
      profileId !== current.profileId ||
      database !== editorSource().database ||
      !current.profileId ||
      !canRunQuery(current, options.desktop, !!sql.trim())
    )
      return;
    const id = crypto.randomUUID();
    queryExport.value = {
      id,
      busy: true,
      saved: false,
      formatLabel: exportFormatLabels[exportOptions.format],
      stage: "choosing",
      rows: 0,
      bytes: 0,
      cancelling: false,
      message: "",
    };
    const refresh = async () => {
      try {
        const progress = await fullExportApi.progress(id);
        if (progress && queryExport.value?.id === id && queryExport.value.busy)
          Object.assign(queryExport.value, progress);
      } catch {
        // The command's final response supplies the actionable error.
      }
    };
    const poll = setInterval(() => void refresh(), 250);
    try {
      const outcome = await fullExportApi.start(
        id,
        profileId,
        targetKey,
        database,
        sql,
        exportOptions,
      );
      if (queryExport.value?.id === id) {
        queryExport.value.saved = outcome.status === "saved";
        queryExport.value.message =
          outcome.status === "saved"
            ? `Exported ${formatRows(outcome.rowsExported)} to ${exportFormatLabels[exportOptions.format]}.`
            : "Export cancelled.";
      }
    } catch (error) {
      if (queryExport.value?.id === id)
        queryExport.value.message = resultErrorText(
          error,
          "Could not export this query.",
        );
    } finally {
      clearInterval(poll);
      if (queryExport.value?.id === id) queryExport.value.busy = false;
    }
  }
  async function cancelQueryExport() {
    const current = queryExport.value;
    if (!current?.busy || current.stage === "choosing" || current.cancelling)
      return;
    current.message = "";
    current.cancelling = true;
    try {
      await fullExportApi.cancel(current.id);
    } catch (error) {
      if (queryExport.value?.id === current.id) {
        current.cancelling = false;
        queryExport.value.message = resultErrorText(
          error,
          "Could not cancel export.",
        );
      }
    }
  }
  return {
    queryExport,
    exportDialogOpen,
    openQueryExport,
    closeQueryExport,
    queryExportLabel,
    exportPreview,
    exportProblem,
    revealExport,
    startQueryExport,
    cancelQueryExport,
  };
}
