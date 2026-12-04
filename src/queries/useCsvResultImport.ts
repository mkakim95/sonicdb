import { computed, onScopeDispose, ref, watch, type Ref } from "vue";
import { errorText } from "../connections/errors";
import { formatCount } from "../formatCount";
import { metadataApi } from "../metadata/api";
import type { RelationInfo } from "../metadata/types";
import {
  csvImportApi,
  type CsvImportTarget,
  type CsvSource,
} from "./csvImport";
import type { PageState } from "./paging";
import type { QueryOutcome } from "./sessions";
import type { GridEdits } from "./useTableEdits";

interface CsvResultContext {
  tabId: string;
  busy: boolean;
  page: PageState | null;
  edits?: GridEdits | null;
  importTarget?: CsvImportTarget | null;
  importDisabledReason?: string;
  outcome: QueryOutcome | null;
}

export function useCsvResultImport(
  props: CsvResultContext,
  setIndex: Readonly<Ref<number>>,
  imported: () => void,
) {
  const csvImport = ref<{
    tabId: string;
    target: CsvImportTarget;
    source: CsvSource;
    info: RelationInfo;
  } | null>(null);
  const importBusy = ref(false);
  const importMessage = ref("");
  const importable = computed(() => {
    const target = props.importTarget;
    return (
      !props.busy &&
      !!props.page &&
      !!target &&
      setIndex.value === 0 &&
      props.outcome?.session.engine === target.engine &&
      (target.engine === "clickhouse" ||
        (!!props.edits?.info && !props.edits.info.view))
    );
  });
  function ownsCsvTarget(tabId: string, target: CsvImportTarget) {
    const current = props.importTarget;
    return (
      tabId === props.tabId &&
      current?.profileId === target.profileId &&
      current.nodeId === target.nodeId &&
      current.expectedTargetKey === target.expectedTargetKey &&
      current.engine === target.engine
    );
  }
  let disposed = false;
  watch(
    () => csvImport.value?.source.id,
    (_, old) => {
      if (old) void csvImportApi.release(old).catch(() => {});
    },
    { flush: "sync" },
  );
  onScopeDispose(() => {
    disposed = true;
    if (csvImport.value)
      void csvImportApi.release(csvImport.value.source.id).catch(() => {});
  });
  watch(
    () => [
      props.tabId,
      props.importTarget,
      importable.value,
      props.importDisabledReason,
    ],
    () => {
      const selected = csvImport.value;
      if (
        selected &&
        (!ownsCsvTarget(selected.tabId, selected.target) ||
          !importable.value ||
          props.importDisabledReason)
      )
        csvImport.value = null;
    },
  );
  async function chooseCsv() {
    const target = props.importTarget;
    const tabId = props.tabId;
    if (
      !target ||
      !importable.value ||
      importBusy.value ||
      props.importDisabledReason
    )
      return;
    importBusy.value = true;
    importMessage.value = "";
    try {
      const info =
        target.engine === "clickhouse"
          ? await metadataApi.relation(target.profileId, target.nodeId)
          : props.edits?.info;
      const stillCurrent = () =>
        !disposed &&
        ownsCsvTarget(tabId, target) &&
        importable.value &&
        !props.importDisabledReason;
      if (!stillCurrent()) return;
      if (!info || info.view)
        throw new Error("CSV import requires a writable table.");
      const source = await csvImportApi.prepare();
      if (!source) return;
      if (stillCurrent()) csvImport.value = { tabId, target, source, info };
      else await csvImportApi.release(source.id);
    } catch (cause) {
      if (ownsCsvTarget(tabId, target)) importMessage.value = errorText(cause);
    } finally {
      importBusy.value = false;
    }
  }
  function csvImported(rows: number) {
    const selected = csvImport.value;
    if (!selected || !ownsCsvTarget(selected.tabId, selected.target)) return;
    importMessage.value = `${formatCount(rows)} rows imported.`;
    imported();
  }

  return {
    csvImport,
    importBusy,
    importMessage,
    importable,
    chooseCsv,
    csvImported,
  };
}
