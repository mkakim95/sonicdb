import { inject, readonly, ref, shallowRef, type InjectionKey } from "vue";
import { errorText } from "../connections/errors";
import { resultApi, type ResultLimits } from "../queries/results";

export const KIB = 1024;
export const MIB = 1024 * KIB;
export const DEFAULT_RESULT_LIMITS: ResultLimits = {
  maxRows: 100_000,
  queryBytes: 64 * MIB,
  globalBytes: 256 * MIB,
};
const KEY = "sonicdb.resultLimits";

export function validResultLimits(limits: ResultLimits) {
  return (
    Number.isSafeInteger(limits.maxRows) &&
    limits.maxRows >= 1 &&
    limits.maxRows <= 1_000_000 &&
    Number.isSafeInteger(limits.queryBytes) &&
    limits.queryBytes >= KIB &&
    limits.queryBytes <= 64 * MIB &&
    Number.isSafeInteger(limits.globalBytes) &&
    limits.globalBytes >= limits.queryBytes &&
    limits.globalBytes <= 256 * MIB
  );
}

export function createResultLimits(desktop: boolean) {
  const values = shallowRef({ ...DEFAULT_RESULT_LIMITS });
  const busy = ref(false);
  const error = ref("");
  const saveFailed = ref(false);

  async function apply(limits: ResultLimits, persist = true) {
    if (busy.value) return false;
    error.value = "";
    if (!validResultLimits(limits)) {
      error.value =
        "Use 1–1,000,000 rows, 1–65,536 KiB per query, and up to 262,144 KiB total. The total must cover at least one query.";
      return false;
    }
    const current = values.value;
    if (
      limits.maxRows === current.maxRows &&
      limits.queryBytes === current.queryBytes &&
      limits.globalBytes === current.globalBytes &&
      !saveFailed.value
    )
      return true;
    busy.value = true;
    try {
      if (desktop) await resultApi.setLimits(limits);
      values.value = { ...limits };
      if (persist) {
        try {
          localStorage.setItem(KEY, JSON.stringify(limits));
          saveFailed.value = false;
        } catch {
          saveFailed.value = true;
        }
      }
      return true;
    } catch (cause) {
      error.value = errorText(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  function restore() {
    try {
      const saved = JSON.parse(
        localStorage.getItem(KEY) ?? "null",
      ) as ResultLimits | null;
      if (saved && validResultLimits(saved))
        return apply(
          {
            maxRows: saved.maxRows,
            queryBytes: saved.queryBytes,
            globalBytes: saved.globalBytes,
          },
          false,
        );
    } catch {
      // Start with defaults when stored preferences are unavailable.
    }
  }

  return {
    values: readonly(values),
    busy: readonly(busy),
    error: readonly(error),
    saveFailed: readonly(saveFailed),
    apply,
    restore,
  };
}

export const resultLimitsKey: InjectionKey<
  ReturnType<typeof createResultLimits>
> = Symbol("resultLimits");
export function useResultLimits() {
  const limits = inject(resultLimitsKey);
  if (!limits) throw new Error("Result limits were not provided");
  return limits;
}
