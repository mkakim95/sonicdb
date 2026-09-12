import { computed, onBeforeUnmount, onMounted, ref } from "vue";

export function useWorkbenchLayout() {
  const sidebarWidth = ref(236);
  const resultsHeight = ref(232);
  const windowWidth = ref(window.innerWidth);
  const windowHeight = ref(window.innerHeight);
  const sidebarMax = computed(() =>
    Math.max(220, Math.min(440, windowWidth.value - 580)),
  );
  const resultsMax = computed(() => Math.max(130, windowHeight.value - 330));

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
