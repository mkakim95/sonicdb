import { ref, watch, onBeforeUnmount } from "vue";
import type { TransactionSpec } from "@codemirror/state";
import {
  createSqlFormatter,
  sameFormatTarget,
  type FormatTarget,
} from "./formatClient";

/** Owns the formatting worker and rejects replies for a changed editor target. */
export function useSqlFormatting(options: {
  target: () => FormatTarget;
  note: (tabId: string, message: string) => void;
  dispatch: (change: TransactionSpec) => void;
}) {
  const formatter = createSqlFormatter();
  const formatting = ref(false);
  let formatTarget: FormatTarget | null = null;
  function cancelFormatting() {
    formatTarget = null;
    formatting.value = false;
    formatter.cancel();
  }
  /** ⌥⌘L parses in a lazy worker; only an unchanged target receives its edit. */
  async function formatActive() {
    if (formatTarget) cancelFormatting();
    const target = options.target();
    formatTarget = target;
    formatting.value = true;
    const outcome = await formatter.format(target.state, target.engine);
    if (formatTarget !== target) return;
    formatTarget = null;
    formatting.value = false;
    if (!sameFormatTarget(target, options.target()) || !outcome) return;
    if ("error" in outcome) options.note(target.tabId, outcome.error);
    else {
      options.note(target.tabId, "");
      options.dispatch(outcome.change);
    }
  }
  // Synchronous invalidation also catches changing away and back before a reply.
  watch(
    options.target,
    (target) => {
      if (formatTarget && !sameFormatTarget(formatTarget, target))
        cancelFormatting();
    },
    { flush: "sync" },
  );
  onBeforeUnmount(cancelFormatting);

  return { formatting, formatActive, cancelFormatting };
}
