import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";

export const MIN_SIDEBAR_WIDTH = 180;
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
      Math.min(440, windowWidth.value / scale() - 580),
    ),
  );
  const resultsMax = computed(() =>
    Math.max(130, windowHeight.value / scale() - 330),
  );
  const saved = readSavedLayout();
  const sidebarWidth = ref(
    Math.max(
      MIN_SIDEBAR_WIDTH,
      Math.min(saved.sidebarWidth ?? 280, sidebarMax.value),
    ),
  );
  const resultsHeight = ref(
    Math.max(130, Math.min(saved.resultsHeight ?? 320, resultsMax.value)),
  );
  const sidebarHidden = ref(saved.sidebarHidden ?? false);
  const verticalMode = ref<VerticalMode>(saved.verticalMode ?? "split");

  watch(
    [sidebarWidth, resultsHeight, sidebarHidden, verticalMode],
    ([width, height, hidden, mode]) => {
      try {
        localStorage.setItem(
          LAYOUT_STORAGE_KEY,
          JSON.stringify({
            sidebarWidth: width,
            resultsHeight: height,
            ...(hidden ? { sidebarHidden: true } : {}),
            ...(mode !== "split" ? { verticalMode: mode } : {}),
          }),
        );
      } catch {
        // Keep the workspace usable when browser storage is unavailable.
      }
    },
  );

  function resize() {
    windowWidth.value = window.innerWidth;
    windowHeight.value = window.innerHeight;
    sidebarWidth.value = Math.min(sidebarWidth.value, sidebarMax.value);
    resultsHeight.value = Math.min(resultsHeight.value, resultsMax.value);
  }

  watch(scale, resize);
  onMounted(() => window.addEventListener("resize", resize));
  onBeforeUnmount(() => window.removeEventListener("resize", resize));
  function toggleTree() {
    sidebarHidden.value = !sidebarHidden.value;
  }
  function toggleVertical(mode: Exclude<VerticalMode, "split">) {
    verticalMode.value = verticalMode.value === mode ? "split" : mode;
  }
  return {
    sidebarWidth,
    resultsHeight,
    sidebarHidden,
    verticalMode,
    windowWidth,
    sidebarMax,
    resultsMax,
    toggleTree,
    toggleVertical,
  };
}
