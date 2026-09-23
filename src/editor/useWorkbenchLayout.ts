import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";

const LAYOUT_STORAGE_KEY = "sonicdb:workbench-layout:v1";
const PREVIOUS_LAYOUT_STORAGE_KEY = "nimbledb:workbench-layout:v1";

type SavedLayout = { sidebarWidth: number; resultsHeight: number };

function readSavedLayout(): Partial<SavedLayout> {
  try {
    const raw =
      localStorage.getItem(LAYOUT_STORAGE_KEY) ??
      localStorage.getItem(PREVIOUS_LAYOUT_STORAGE_KEY);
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
    };
  } catch {
    return {};
  }
}

export function useWorkbenchLayout() {
  const windowWidth = ref(window.innerWidth);
  const windowHeight = ref(window.innerHeight);
  const sidebarMax = computed(() =>
    Math.max(220, Math.min(440, windowWidth.value - 580)),
  );
  const resultsMax = computed(() => Math.max(130, windowHeight.value - 330));
  const saved = readSavedLayout();
  const sidebarWidth = ref(
    Math.max(180, Math.min(saved.sidebarWidth ?? 280, sidebarMax.value)),
  );
  const resultsHeight = ref(
    Math.max(130, Math.min(saved.resultsHeight ?? 232, resultsMax.value)),
  );

  watch([sidebarWidth, resultsHeight], ([width, height]) => {
    try {
      localStorage.setItem(
        LAYOUT_STORAGE_KEY,
        JSON.stringify({ sidebarWidth: width, resultsHeight: height }),
      );
    } catch {
      // Keep the workspace usable when browser storage is unavailable.
    }
  });

  function resize() {
    windowWidth.value = window.innerWidth;
    windowHeight.value = window.innerHeight;
    sidebarWidth.value = Math.min(sidebarWidth.value, sidebarMax.value);
    resultsHeight.value = Math.min(resultsHeight.value, resultsMax.value);
  }

  onMounted(() => window.addEventListener("resize", resize));
  onBeforeUnmount(() => window.removeEventListener("resize", resize));
  return { sidebarWidth, resultsHeight, windowWidth, sidebarMax, resultsMax };
}
