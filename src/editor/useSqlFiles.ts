import { computed, ref, shallowRef } from "vue";
import type { useWorkspace } from "./useWorkspace";
import {
  sqlFileApi,
  type SqlFileApi,
  type SqlFileSaveResult,
} from "./sqlFiles";

type WorkspaceView = ReturnType<typeof useWorkspace>;
const safeNativeErrors = new Set([
  "Choose this SQL file again with Open or Save As before saving.",
  "That file is already open in another SQL tab.",
  "The SQL file is not writable. Save As to a different file.",
  "Choose a local .sql file and keep its content below 1 MiB.",
  "Native SQL file dialogs are available on macOS.",
]);
function safeSaveError(error: unknown): string {
  const message =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : "";
  return safeNativeErrors.has(message)
    ? message
    : "The SQL file could not be saved. The editor draft is unchanged.";
}

export function useSqlFiles(
  workspace: WorkspaceView,
  api: SqlFileApi = sqlFileApi,
) {
  const failure = shallowRef<{ text: string } | null>(null);
  const error = computed(() => failure.value?.text ?? "");
  const notice = ref("");
  const opening = ref(false);
  const saving = ref<Set<string>>(new Set());
  const busy = computed(() => opening.value || saving.value.size > 0);

  async function open(): Promise<boolean> {
    if (opening.value) return false;
    opening.value = true;
    failure.value = null;
    notice.value = "";
    try {
      const occupied = workspace.tabs.value.flatMap((tab) =>
        tab.file ? [tab.file.path] : [],
      );
      const result = await api.open(occupied);
      if (result.status === "cancelled") return false;
      if (result.status === "alreadyOpen") {
        const existing = workspace.tabs.value.find(
          (tab) => tab.file?.path === result.path,
        );
        return existing ? workspace.activate(existing.id) : false;
      }
      const already = workspace.tabs.value.find(
        (tab) => tab.file?.path === result.file.path,
      );
      if (already) workspace.activate(already.id);
      else workspace.addFile(result.text, result.file);
      if (result.normalizationNotice)
        notice.value = "Mixed line endings were normalized to LF for saving.";
      return true;
    } catch {
      failure.value = {
        text: "The SQL file could not be opened. Choose a UTF-8 .sql file below 1 MiB.",
      };
      return false;
    } finally {
      opening.value = false;
    }
  }

  function acquire(id: string): boolean {
    if (saving.value.has(id)) return false;
    saving.value = new Set([...saving.value, id]);
    return true;
  }
  function release(id: string) {
    const next = new Set(saving.value);
    next.delete(id);
    saving.value = next;
  }
  function applySave(
    id: string,
    text: string,
    result: SqlFileSaveResult,
    copy: boolean,
  ): boolean {
    if (result.status === "cancelled") return false;
    if (result.status === "conflict") {
      failure.value = {
        text:
          result.reason === "missing"
            ? "The SQL file was removed from disk. Save As to a different file."
            : result.reason === "notRegular"
              ? "The SQL file is no longer a regular file. Save As to a different file."
              : "The SQL file changed on disk. Save As to a different file.",
      };
      return false;
    }
    if (copy) return true;
    if (!workspace.getState(id)) return false;
    workspace.setFile(id, result.file, text);
    return !workspace.fileDirty(id);
  }

  async function save(id = workspace.activeId.value): Promise<boolean> {
    const state = workspace.getState(id);
    if (
      !state ||
      workspace.tabs.value.some((tab) => tab.id === id && tab.diagram) ||
      !acquire(id)
    )
      return false;
    failure.value = null;
    const text = state.doc.toString();
    const file = workspace.getFile(id);
    const copy = !!workspace.getTable(id);
    try {
      if (!file || copy) {
        const occupied = workspace.tabs.value
          .filter((tab) => tab.id !== id)
          .flatMap((tab) => (tab.file?.path ? [tab.file.path] : []));
        const title =
          workspace.tabs.value.find((tab) => tab.id === id)?.title ?? "Query";
        const result = await api.saveAs(
          title,
          text,
          copy ? null : (file ?? null),
          occupied,
        );
        return applySave(id, text, result, copy);
      }
      const result = await api.save(file, text);
      return applySave(id, text, result, false);
    } catch (cause) {
      failure.value = { text: safeSaveError(cause) };
      return false;
    } finally {
      release(id);
    }
  }

  async function saveAs(id = workspace.activeId.value): Promise<boolean> {
    const state = workspace.getState(id);
    if (
      !state ||
      workspace.tabs.value.some((tab) => tab.id === id && tab.diagram) ||
      !acquire(id)
    )
      return false;
    failure.value = null;
    const text = state.doc.toString();
    const file = workspace.getFile(id);
    const copy = !!workspace.getTable(id);
    const occupied = workspace.tabs.value
      .filter((tab) => tab.id !== id)
      .flatMap((tab) => (tab.file?.path ? [tab.file.path] : []));
    const title =
      workspace.tabs.value.find((tab) => tab.id === id)?.title ?? "Query";
    try {
      const result = await api.saveAs(
        title,
        text,
        copy ? null : (file ?? null),
        occupied,
      );
      return applySave(id, text, result, copy);
    } catch (cause) {
      failure.value = { text: safeSaveError(cause) };
      return false;
    } finally {
      release(id);
    }
  }

  return { open, save, saveAs, error, failure, notice, saving, opening, busy };
}
