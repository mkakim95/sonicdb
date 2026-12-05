import { DEFAULT_PAGE_SIZE, PAGE_SIZES } from "../queries/paging";
import {
  DEFAULT_WARN_AFTER_SECONDS,
  warnAfterSeconds,
} from "../queries/status";

export type ThemePreference = "dark" | "light" | "umber" | "system";

/** Everything the Settings dialog holds, which is everything stored here. */
export interface Preferences {
  theme: ThemePreference;
  interfaceScale: number;
  editorFontSize: number;
  editorLineWrapping: boolean;
  defaultPageSize: number;
  transactionWarningSeconds: number;
  /**
   * Reopen a dropped session on Run when it held no transaction, setting,
   * temporary object or session lock, so nothing is lost by reopening it.
   */
  autoReconnect: boolean;
}

/** One key, one plain object, no version: there is one format. */
export const PREFERENCES_KEY = "sonicdb.preferences";

export const THEMES: readonly ThemePreference[] = [
  "dark",
  "light",
  "umber",
  "system",
];
export const INTERFACE_SCALES: readonly number[] = [90, 100, 110, 125, 150];
export const MIN_EDITOR_FONT_SIZE = 11;
export const MAX_EDITOR_FONT_SIZE = 20;

export const DEFAULT_PREFERENCES: Readonly<Preferences> = Object.freeze({
  theme: "dark",
  interfaceScale: 100,
  editorFontSize: 13,
  editorLineWrapping: false,
  defaultPageSize: DEFAULT_PAGE_SIZE,
  transactionWarningSeconds: DEFAULT_WARN_AFTER_SECONDS,
  autoReconnect: true,
});

const isFontSize = (value: unknown): value is number =>
  Number.isInteger(value) &&
  (value as number) >= MIN_EDITOR_FONT_SIZE &&
  (value as number) <= MAX_EDITOR_FONT_SIZE;

/**
 * Stored preferences as they may be used, field by field: a value that is not
 * one the dialog could have written takes its own default and leaves the
 * others alone. Nothing is coerced — `"true"` is not a boolean and `"14"` is
 * not a size — and fields this version does not know are dropped.
 */
export function normalizePreferences(value: unknown): Preferences {
  const saved =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const theme = THEMES.find((known) => known === saved.theme);
  return {
    theme: theme ?? DEFAULT_PREFERENCES.theme,
    interfaceScale: INTERFACE_SCALES.includes(saved.interfaceScale as number)
      ? (saved.interfaceScale as number)
      : DEFAULT_PREFERENCES.interfaceScale,
    editorFontSize: isFontSize(saved.editorFontSize)
      ? saved.editorFontSize
      : DEFAULT_PREFERENCES.editorFontSize,
    editorLineWrapping:
      typeof saved.editorLineWrapping === "boolean"
        ? saved.editorLineWrapping
        : DEFAULT_PREFERENCES.editorLineWrapping,
    defaultPageSize: PAGE_SIZES.includes(saved.defaultPageSize as number)
      ? (saved.defaultPageSize as number)
      : DEFAULT_PREFERENCES.defaultPageSize,
    // The warning keeps the rule it always had; only a number is read as one.
    transactionWarningSeconds:
      typeof saved.transactionWarningSeconds === "number"
        ? warnAfterSeconds(String(saved.transactionWarningSeconds))
        : DEFAULT_PREFERENCES.transactionWarningSeconds,
    autoReconnect:
      typeof saved.autoReconnect === "boolean"
        ? saved.autoReconnect
        : DEFAULT_PREFERENCES.autoReconnect,
  };
}

/** What the stored text says, or the defaults when it says nothing usable. */
export function parsePreferences(raw: string | null): Preferences {
  if (raw === null) return { ...DEFAULT_PREFERENCES };
  try {
    return normalizePreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

/** The warning field's text, read by the rule the threshold always had. */
export const warningFromInput = (typed: string) => warnAfterSeconds(typed);
