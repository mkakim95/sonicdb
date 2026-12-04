import type { GridEdits } from "../queries/useTableEdits";
import { readGridCopy } from "../queries/gridCopyRead";
import { ref, type Ref } from "vue";
import { formatCount, formatRows } from "../formatCount";
import { writeClipboardText } from "../platform/clipboard";
import { formatGridCopy } from "../queries/gridCopy";
import { copyErrorText, resultErrorText } from "../queries/resultError";
import { resultApi, type ResultDescriptor } from "../queries/results";
import type { QueryOutcome } from "../queries/sessions";
import { useMenu } from "./useMenu";

type LoadedExportAction = "csv" | "json" | "copy";

export function useLoadedResultExport({
  result,
  outcome,
  previewing,
  setIndex,
  exportTrigger,
  edits,
}: {
  result: Readonly<Ref<ResultDescriptor | undefined>>;
  outcome: Readonly<Ref<QueryOutcome | null>>;
  previewing: Readonly<Ref<boolean>>;
  setIndex: Readonly<Ref<number>>;
  edits: () => GridEdits | undefined | null;
  exportTrigger: Readonly<Ref<HTMLButtonElement | null>>;
}) {
  const busyAction = ref<LoadedExportAction | null>(null);
  const exportMessage = ref("");
  const {
    root: exportRoot,
    menu: exportMenu,
    open: exportMenuOpen,
    move: moveExportMenu,
    openMenu: openExportMenu,
    closeMenu: closeExportMenu,
    onEscape: escapeExportMenu,
    onFocusOut: exportFocusOut,
  } = useMenu(() => exportTrigger.value);
  let generation = 0;
  function toggleExportMenu() {
    if (previewing.value) return;
    if (exportMenuOpen.value) closeExportMenu();
    else void openExportMenu();
  }
  function chooseExport(action: LoadedExportAction) {
    closeExportMenu();
    if (action === "copy") void copyResult();
    else void exportResult(action);
  }
  async function exportResult(format: "csv" | "json") {
    if (!result.value || previewing.value || busyAction.value) return;
    const token = generation;
    const id = result.value.resultId;
    const set = setIndex.value;
    busyAction.value = format;
    exportMessage.value = "";
    try {
      const outcome =
        format === "csv"
          ? await resultApi.exportCsv(id, set)
          : await resultApi.exportJson(id, set);
      if (token === generation)
        exportMessage.value =
          outcome.status === "cancelled"
            ? "Export cancelled."
            : `Exported ${formatRows(outcome.rowsExported)}${outcome.incomplete ? " (incomplete result)" : ""}.${
                outcome.renamedKeys
                  ? ` ${formatCount(outcome.renamedKeys)} duplicate or empty column names were renamed.`
                  : ""
              }`;
    } catch (e) {
      if (token === generation)
        exportMessage.value = resultErrorText(
          e,
          "Could not export this result.",
        );
    } finally {
      if (token === generation) busyAction.value = null;
    }
  }
  async function copyResult() {
    const selected = result.value?.sets[setIndex.value];
    if (
      !result.value ||
      previewing.value ||
      !selected ||
      busyAction.value ||
      !outcome.value
    )
      return;
    const token = generation;
    const engine = outcome.value.session.engine;
    busyAction.value = "copy";
    exportMessage.value = "";
    let exact: ReturnType<typeof resultApi.copyRange> | undefined;
    try {
      const changes = edits(),
        count = selected.rowCount + (changes?.inserts.length ?? 0);
      exact = readGridCopy(
        result.value.resultId,
        setIndex.value,
        selected.rowCount,
        selected.columns,
        {
          rowStart: 0,
          rowEnd: count,
          columnStart: 0,
          columnEnd: selected.columns.length,
        },
        changes,
      );
      const content = exact.then((rows) =>
        formatGridCopy(
          "tsv",
          selected.columns.map((column) => column.name),
          rows,
          engine,
        ),
      );
      await writeClipboardText(content);
      if (token === generation)
        exportMessage.value = `Copied ${formatRows(count)}.`;
    } catch (error) {
      if (exact) {
        try {
          await exact;
        } catch (readError) {
          error = readError;
        }
      }
      if (token === generation)
        exportMessage.value = copyErrorText(error, "result");
    } finally {
      if (token === generation) busyAction.value = null;
    }
  }

  function resetLoadedExport() {
    generation++;
    exportMessage.value = "";
    busyAction.value = null;
    closeExportMenu(false);
  }

  return {
    busyAction,
    exportMessage,
    exportRoot,
    exportMenu,
    exportMenuOpen,
    moveExportMenu,
    openExportMenu,
    escapeExportMenu,
    exportFocusOut,
    toggleExportMenu,
    chooseExport,
    resetLoadedExport,
  };
}
