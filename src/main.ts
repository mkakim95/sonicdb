import { createApp } from "vue";
import App from "./App.vue";
import { createPreferences, preferencesKey } from "./settings/usePreferences";
import { bindTheme, resolvedThemeKey } from "./settings/theme";

// Read once, before anything renders, so no component starts on a default the
// user has already changed — and the root carries the theme before the first
// frame of the workbench is drawn.
const preferences = createPreferences();
const { resolvedTheme } = bindTheme(() => preferences.values.theme);

createApp(App)
  .provide(preferencesKey, preferences)
  .provide(resolvedThemeKey, resolvedTheme)
  .mount("#app");
