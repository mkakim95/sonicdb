import { createApp } from "vue";
import { invoke, isTauri } from "@tauri-apps/api/core";
import App from "./App.vue";

async function start() {
  if (isTauri()) {
    try {
      const previous = await invoke<Record<string, string>>(
        "previous_ui_settings",
      );
      const keys: [string, string][] = [
        ["nimbledb:workbench-layout:v1", "sonicdb:workbench-layout:v1"],
        ["sidebar-folders", "sidebar-folders"],
        ["transaction-warning-seconds", "transaction-warning-seconds"],
      ];
      for (const [oldKey, newKey] of keys) {
        if (
          localStorage.getItem(newKey) === null &&
          previous[oldKey] !== undefined
        ) {
          localStorage.setItem(newKey, previous[oldKey]);
        }
      }
    } catch (error) {
      console.warn("Could not import previous SonicDB UI settings", error);
    }
  }
  createApp(App).mount("#app");
}

void start();
