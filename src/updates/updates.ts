import { computed, ref, shallowRef } from "vue";
import type { DownloadEvent } from "@tauri-apps/plugin-updater";

export interface UpdateHandle {
  version: string;
  body?: string;
  download: (progress: (event: DownloadEvent) => void) => Promise<void>;
  install: () => Promise<void>;
  close: () => Promise<void>;
}

type Phase =
  | "idle"
  | "unavailable"
  | "checking"
  | "current"
  | "available"
  | "downloading"
  | "installing"
  | "installed";

export function createUpdates(api: {
  enabled: boolean | (() => boolean);
  check: () => Promise<UpdateHandle | null>;
}) {
  const enabled = () =>
    typeof api.enabled === "function" ? api.enabled() : api.enabled;
  const phase = ref<Phase>(enabled() ? "idle" : "unavailable");
  const release = shallowRef<UpdateHandle | null>(null);
  const error = ref("");
  const downloaded = ref(0);
  const total = ref<number>();
  const busy = computed(() =>
    ["checking", "downloading", "installing"].includes(phase.value),
  );
  const installing = computed(() =>
    ["downloading", "installing"].includes(phase.value),
  );
  const percent = computed(() =>
    total.value
      ? Math.min(100, Math.round((downloaded.value / total.value) * 100))
      : undefined,
  );
  let disposed = false;
  async function close(handle: UpdateHandle | null) {
    // Resource cleanup must not hide a successful install or a network error.
    try {
      await handle?.close();
    } catch {
      /* The backend also releases resources when the window closes. */
    }
  }
  async function check() {
    if (!enabled() || disposed || busy.value || phase.value === "installed")
      return;
    phase.value = "checking";
    error.value = "";
    try {
      const found = await api.check();
      if (disposed) {
        await close(found);
        return;
      }
      const previous = release.value;
      release.value = found;
      phase.value = found ? "available" : "current";
      await close(previous);
    } catch (reason) {
      if (disposed) return;
      error.value = `Could not check for updates: ${reason}`;
      phase.value = release.value ? "available" : "idle";
    }
  }
  async function install() {
    const handle = release.value;
    if (!handle || disposed || busy.value || phase.value === "installed")
      return;
    error.value = "";
    downloaded.value = 0;
    total.value = undefined;
    phase.value = "downloading";
    try {
      await handle.download((event) => {
        if (event.event === "Started") total.value = event.data.contentLength;
        if (event.event === "Progress")
          downloaded.value += event.data.chunkLength;
      });
      if (disposed) return;
      phase.value = "installing";
      await handle.install();
      phase.value = "installed";
      await close(handle);
    } catch (reason) {
      if (disposed) return;
      error.value = `Could not install the update: ${reason}`;
      phase.value = "available";
    } finally {
      if (disposed) await close(handle);
    }
  }
  async function dispose() {
    disposed = true;
    const handle = release.value;
    release.value = null;
    if (!installing.value) await close(handle);
  }
  return {
    phase,
    release,
    error,
    busy,
    installing,
    percent,
    check,
    install,
    dispose,
  };
}
