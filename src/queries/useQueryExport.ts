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
import { formatCount, formatRows } from "../formatCount";

/** A full export owns its captured query and progress independently of tab switches. */
export function useQueryExport(options: {
  session: Ref<QueryTab>;
  state: () => EditorState;
  engine: () => Engine | undefined;
  desktop: boolean;
}) {
  type QueryExportState = FullExportProgress & {
    id: string;
    formatLabel: string;
    busy: boolean;
    message: string;
  };
  const queryExport = ref<QueryExportState | null>(null);
  const exportDialogOpen = ref(false);
  const resultSource = ref<QueryExportSource | null>(null);
  function openQueryExport(source?: QueryExportSource) {
    resultSource.value = source ?? null;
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
    return `${formatRows(current.rows)} written · ${formatCount(current.bytes)} bytes`;
  });
  async function startQueryExport(exportOptions: ExportOptions) {
    const retainedSource = resultSource.value;
    closeQueryExport();
    if (queryExport.value?.busy) return;
    const current = options.session.value;
    const sql =
      retainedSource?.sql ??
      captureExecution(options.state(), options.engine()).sql;
    if (retainedSource) {
      if (!retainedSource.profileId || !sql.trim() || !options.desktop) return;
    } else if (
      !current.profileId ||
      !canRunQuery(current, options.desktop, !!sql.trim())
    )
      return;
    const profileId = retainedSource?.profileId ?? current.profileId;
    const database =
      retainedSource?.database ??
      (current.snapshot?.connected && current.snapshot.engine === "clickhouse"
        ? current.snapshot.currentDatabase || current.database
        : current.database);
    const id = crypto.randomUUID();
    queryExport.value = {
      id,
      busy: true,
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
        database,
        sql,
        exportOptions,
      );
      if (queryExport.value?.id === id)
        queryExport.value.message =
          outcome.status === "saved"
            ? `Exported ${formatRows(outcome.rowsExported)} to ${exportFormatLabels[exportOptions.format]}.`
            : "Export cancelled.";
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
    startQueryExport,
    cancelQueryExport,
  };
}
