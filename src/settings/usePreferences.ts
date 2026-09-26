import { inject, reactive, readonly, ref, type InjectionKey } from "vue";
import {
  DEFAULT_PREFERENCES,
  PREFERENCES_KEY,
  normalizePreferences,
  parsePreferences,
  type Preferences,
} from "./preferences";

/** The two calls the store makes of `localStorage`, so tests can fail them. */
export interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Reaching `window.localStorage` can itself throw — a webview with site data
 * blocked does — so the store asks for it through a function and treats a
 * throw like a missing store.
 */
const browserStorage = (): PreferenceStorage | null =>
  typeof window === "undefined" ? null : window.localStorage;

function reach(storage: () => PreferenceStorage | null) {
  try {
    return storage();
  } catch {
    return null;
  }
}

/**
 * The application's preferences: read once, before anything is mounted, and
 * written whole after every change. A store that cannot be read starts on the
 * defaults; one that cannot be written keeps the change for this session and
 * says so through `saveFailed`, which the next successful write clears.
 */
export function createPreferences(
  storage: () => PreferenceStorage | null = browserStorage,
) {
  let raw: string | null = null;
  try {
    raw = reach(storage)?.getItem(PREFERENCES_KEY) ?? null;
  } catch {
    raw = null;
  }
  const values = reactive<Preferences>(parsePreferences(raw));
  const saveFailed = ref(false);

  function save() {
    try {
      const target = reach(storage);
      if (!target) throw new Error("No storage");
      target.setItem(PREFERENCES_KEY, JSON.stringify({ ...values }));
      saveFailed.value = false;
    } catch {
      saveFailed.value = true;
    }
  }

  function apply(next: Preferences) {
    Object.assign(values, next);
    save();
  }

  return {
    values: readonly(values),
    saveFailed: readonly(saveFailed),
    update: (patch: Partial<Preferences>) =>
      apply(normalizePreferences({ ...values, ...patch })),
    reset: () => apply({ ...DEFAULT_PREFERENCES }),
  };
}

export type PreferencesStore = ReturnType<typeof createPreferences>;

export const preferencesKey: InjectionKey<PreferencesStore> =
  Symbol("preferences");

/** The one store `main.ts` created before mounting. */
export function usePreferences(): PreferencesStore {
  const store = inject(preferencesKey);
  if (!store) throw new Error("Preferences were not provided");
  return store;
}
