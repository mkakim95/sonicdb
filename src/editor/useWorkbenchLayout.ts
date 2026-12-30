import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";

export const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 440;
const MIN_RESULTS_HEIGHT = 130;
const DEFAULT_SIDEBAR_WIDTH = 280;
const DEFAULT_RESULTS_HEIGHT = 320;
const LAYOUT_STORAGE_KEY = "sonicdb:workbench-layout:v1";

export type VerticalMode = "split" | "results" | "editor";
type SavedLayout = {
  sidebarWidth: number;
  resultsHeight: number;
  sidebarHidden: boolean;
  verticalMode: VerticalMode;
};

function readSavedLayout(): Partial<SavedLayout> {
  try {
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return {};
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return {};

    const saved = value as Record<string, unknown>;
    return {
      ...(typeof saved.sidebarWidth === "number" &&
      Number.isFinite(saved.sidebarWidth)
        ? { sidebarWidth: saved.sidebarWidth }
        : {}),
      ...(typeof saved.resultsHeight === "number" &&
      Number.isFinite(saved.resultsHeight)
        ? { resultsHeight: saved.resultsHeight }
        : {}),
      ...(typeof saved.sidebarHidden === "boolean"
        ? { sidebarHidden: saved.sidebarHidden }
        : {}),
      ...(saved.verticalMode === "split" ||
      saved.verticalMode === "results" ||
      saved.verticalMode === "editor"
        ? { verticalMode: saved.verticalMode }
        : {}),
    };
  } catch {
    return {};
  }
}

export function useWorkbenchLayout(scale = () => 1) {
  const windowWidth = ref(window.innerWidth);
  const windowHeight = ref(window.innerHeight);
  const sidebarMax = computed(() =>
    Math.max(
      MIN_SIDEBAR_WIDTH,
      Math.min(MAX_SIDEBAR_WIDTH, windowWidth.value / scale() - 580),
    ),
  );
  const resultsMax = computed(() => {
    const height = windowHeight.value / scale();
    // Allow room for a data row even when result tabs and read-only hints wrap.
    return Math.max(
      MIN_RESULTS_HEIGHT,
      Math.min(200, height / 2),
      height - 330,
    );
  });
  const saved = readSavedLayout();
  const preferredSidebarWidth = ref(
    Math.max(
      MIN_SIDEBAR_WIDTH,
      Math.min(saved.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH),
    ),
  );
  const preferredResultsHeight = ref(
    Math.max(MIN_RESULTS_HEIGHT, saved.resultsHeight ?? DEFAULT_RESULTS_HEIGHT),
  );
  // The handles report the displayed size even when already at their limit.
  // Only a resize that changes the displayed size updates the preference.
  const sidebarWidth = computed<number>({
    get: () => Math.min(preferredSidebarWidth.value, sidebarMax.value),
    set(width) {
      if (width !== sidebarWidth.value) preferredSidebarWidth.value = width;
    },
  });
  const resultsHeight = computed<number>({
    get: () => Math.min(preferredResultsHeight.value, resultsMax.value),
    set(height) {
      if (height !== resultsHeight.value) preferredResultsHeight.value = height;
    },
  });
  const sidebarHidden = ref(saved.sidebarHidden ?? false);
  const verticalMode = ref<VerticalMode>(saved.verticalMode ?? "split");

  let saveDirty = false;
  function saveLayout() {
    saveDirty = false;
    try {
      localStorage.setItem(
        LAYOUT_STORAGE_KEY,
        JSON.stringify({
          sidebarWidth: preferredSidebarWidth.value,
          resultsHeight: preferredResultsHeight.value,
          ...(sidebarHidden.value ? { sidebarHidden: true } : {}),
          ...(verticalMode.value !== "split"
            ? { verticalMode: verticalMode.value }
            : {}),
        }),
      );
    } catch {
      // Keep the workspace usable when browser storage is unavailable.
    }
  }
  function flushLayoutSave() {
    if (saveDirty) saveLayout();
  }

  watch(
    [
      preferredSidebarWidth,
      preferredResultsHeight,
      sidebarHidden,
      verticalMode,
    ],
    () => {
      // Avoid synchronous storage writes on every pointermove frame while dragging.
      if (document.body.classList.contains("resizing")) {
        saveDirty = true;
        return;
      }
      saveLayout();
    },
  );

  function resize() {
    windowWidth.value = window.innerWidth;
    windowHeight.value = window.innerHeight;
  }

  onMounted(() => {
    window.addEventListener("resize", resize);
    window.addEventListener("pointerup", flushLayoutSave);
    window.addEventListener("pointercancel", flushLayoutSave);
    window.addEventListener("pagehide", flushLayoutSave);
    window.addEventListener("beforeunload", flushLayoutSave);
  });
  onBeforeUnmount(() => {
    flushLayoutSave();
    window.removeEventListener("resize", resize);
    window.removeEventListener("pointerup", flushLayoutSave);
    window.removeEventListener("pointercancel", flushLayoutSave);
    window.removeEventListener("pagehide", flushLayoutSave);
    window.removeEventListener("beforeunload", flushLayoutSave);
  });
  function resetSidebarWidth() {
    preferredSidebarWidth.value = DEFAULT_SIDEBAR_WIDTH;
  }
  function resetResultsHeight() {
    preferredResultsHeight.value = DEFAULT_RESULTS_HEIGHT;
  }
  function toggleTree() {
    sidebarHidden.value = !sidebarHidden.value;
  }

  return {
    sidebarWidth,
    resultsHeight,
    sidebarHidden,
    verticalMode,
    windowWidth,
    sidebarMax,
    resultsMax,
    resetSidebarWidth,
    resetResultsHeight,
    toggleTree,
  };
}
