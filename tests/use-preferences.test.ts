import { describe, expect, it } from "vitest";
import { isReadonly } from "vue";
import {
  DEFAULT_PREFERENCES,
  PREFERENCES_KEY,
} from "../src/settings/preferences";
import {
  createPreferences,
  type PreferenceStorage,
} from "../src/settings/usePreferences";

/** A storage that records every call and can be told to fail. */
function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  const calls: string[] = [];
  const failing = { get: false, set: false };
  const storage: PreferenceStorage & {
    removeItem?: unknown;
    clear?: unknown;
  } = {
    getItem(key) {
      calls.push(`get ${key}`);
      if (failing.get) throw new Error("SecurityError");
      return items.get(key) ?? null;
    },
    setItem(key, value) {
      calls.push(`set ${key}`);
      if (failing.set) throw new Error("QuotaExceededError");
      items.set(key, value);
    },
  };
  return { storage, items, calls, failing };
}

const stored = (items: Map<string, string>) =>
  JSON.parse(items.get(PREFERENCES_KEY)!);

describe("preferences store", () => {
  it("reads the one current key", () => {
    const { storage, calls } = memoryStorage({
      [PREFERENCES_KEY]: JSON.stringify({ theme: "light", editorFontSize: 16 }),
    });
    const preferences = createPreferences(() => storage);
    expect(preferences.values.theme).toBe("light");
    expect(preferences.values.editorFontSize).toBe(16);
    expect(preferences.values.defaultPageSize).toBe(500);
    expect(calls).toEqual([`get ${PREFERENCES_KEY}`]);
  });

  it("ignores the old warning key when the current one is missing", () => {
    const { storage, calls } = memoryStorage({
      "transaction-warning-seconds": "15",
    });
    const preferences = createPreferences(() => storage);
    expect(preferences.values.transactionWarningSeconds).toBe(60);
    expect(calls).toEqual([`get ${PREFERENCES_KEY}`]);
  });

  it("exposes values that cannot be written around the store", () => {
    const preferences = createPreferences(() => memoryStorage().storage);
    expect(isReadonly(preferences.values)).toBe(true);
  });

  it("applies a change and saves the whole object", () => {
    const { storage, items } = memoryStorage();
    const preferences = createPreferences(() => storage);
    preferences.update({ theme: "system", defaultPageSize: 1000 });
    expect(preferences.values.theme).toBe("system");
    expect(preferences.values.defaultPageSize).toBe(1000);
    expect(stored(items)).toEqual({
      ...DEFAULT_PREFERENCES,
      theme: "system",
      defaultPageSize: 1000,
    });
    expect(preferences.saveFailed.value).toBe(false);
  });

  it("does not let a change store a value the normalizer refuses", () => {
    const { storage, items } = memoryStorage();
    const preferences = createPreferences(() => storage);
    preferences.update({ editorFontSize: 30 as number });
    expect(preferences.values.editorFontSize).toBe(13);
    expect(stored(items).editorFontSize).toBe(13);
  });

  it("starts on defaults and keeps working when reading throws", () => {
    const { storage, failing, items } = memoryStorage({
      [PREFERENCES_KEY]: JSON.stringify({ theme: "light" }),
    });
    failing.get = true;
    const preferences = createPreferences(() => storage);
    expect(preferences.values).toEqual(DEFAULT_PREFERENCES);
    preferences.update({ editorLineWrapping: true });
    expect(preferences.values.editorLineWrapping).toBe(true);
    expect(stored(items).editorLineWrapping).toBe(true);
  });

  it("keeps changes in memory when the storage itself cannot be reached", () => {
    const preferences = createPreferences(() => {
      throw new Error("SecurityError: localStorage is disabled");
    });
    expect(preferences.values).toEqual(DEFAULT_PREFERENCES);
    preferences.update({ theme: "light" });
    expect(preferences.values.theme).toBe("light");
    expect(preferences.saveFailed.value).toBe(true);
  });

  it("keeps changes in memory when there is no storage", () => {
    const preferences = createPreferences(() => null);
    preferences.update({ editorFontSize: 18 });
    expect(preferences.values.editorFontSize).toBe(18);
    expect(preferences.saveFailed.value).toBe(true);
  });

  it("reports a failed write and clears the report on the next successful one", () => {
    const { storage, failing, items } = memoryStorage();
    const preferences = createPreferences(() => storage);
    failing.set = true;
    preferences.update({ theme: "light" });
    expect(preferences.values.theme).toBe("light");
    expect(preferences.saveFailed.value).toBe(true);
    expect(items.has(PREFERENCES_KEY)).toBe(false);

    failing.set = false;
    preferences.update({ editorFontSize: 15 });
    expect(preferences.saveFailed.value).toBe(false);
    expect(stored(items)).toEqual({
      ...DEFAULT_PREFERENCES,
      theme: "light",
      editorFontSize: 15,
    });
  });

  it("resets only its own values and saves them", () => {
    const { storage, items, calls } = memoryStorage({
      "sonicdb:workbench-layout:v1": '{"sidebarWidth":300}',
      "sonicdb.workspace": "{}",
    });
    const preferences = createPreferences(() => storage);
    preferences.update({
      theme: "light",
      editorFontSize: 20,
      editorLineWrapping: true,
      defaultPageSize: 100,
      transactionWarningSeconds: 5,
    });
    preferences.reset();
    expect(preferences.values).toEqual(DEFAULT_PREFERENCES);
    expect(stored(items)).toEqual(DEFAULT_PREFERENCES);
    expect(items.get("sonicdb:workbench-layout:v1")).toBe(
      '{"sidebarWidth":300}',
    );
    expect(items.get("sonicdb.workspace")).toBe("{}");
    expect(calls.every((call) => call.endsWith(PREFERENCES_KEY))).toBe(true);
  });
});
