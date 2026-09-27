import { createApp, watch } from "vue";
import App from "./App.vue";
import { createPreferences, preferencesKey } from "./settings/usePreferences";
import { bindTheme, resolvedThemeKey } from "./settings/theme";

// Read once, before anything renders, so no component starts on a default the
// user has already changed — and the root carries the theme before the first
// frame of the workbench is drawn.
const preferences = createPreferences();
const { resolvedTheme } = bindTheme(() => preferences.values.theme);
function applyInterfaceScale(scale: number) {
  const root = document.documentElement;
  const factor = scale / 100;
  root.style.zoom = `${scale}%`;
  root.style.setProperty(
    "--ui-viewport-width",
    `${window.innerWidth / factor}px`,
  );
  root.style.setProperty(
    "--ui-viewport-height",
    `${window.innerHeight / factor}px`,
  );
}
watch(() => preferences.values.interfaceScale, applyInterfaceScale, {
  immediate: true,
  flush: "sync",
});
window.addEventListener("resize", () =>
  applyInterfaceScale(preferences.values.interfaceScale),
);

createApp(App)
  .provide(preferencesKey, preferences)
  .provide(resolvedThemeKey, resolvedTheme)
  .mount("#app");
