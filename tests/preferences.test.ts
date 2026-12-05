import { describe, expect, it } from "vitest";
import {
  DEFAULT_PREFERENCES,
  normalizePreferences,
  parsePreferences,
  warningFromInput,
} from "../src/settings/preferences";

describe("preference normalization", () => {
  it("fills every field with its default when nothing was stored", () => {
    expect(parsePreferences(null)).toEqual({
      theme: "dark",
      interfaceScale: 100,
      editorFontSize: 13,
      editorLineWrapping: false,
      defaultPageSize: 500,
      transactionWarningSeconds: 60,
      autoReconnect: true,
    });
    expect(DEFAULT_PREFERENCES).toEqual(parsePreferences(null));
  });

  it("keeps each valid field", () => {
    const stored = {
      theme: "system",
      interfaceScale: 125,
      editorFontSize: 20,
      editorLineWrapping: true,
      defaultPageSize: 5000,
      transactionWarningSeconds: 300,
      autoReconnect: false,
    };
    expect(normalizePreferences(stored)).toEqual(stored);
    expect(parsePreferences(JSON.stringify(stored))).toEqual(stored);
  });

  it("accepts only the offered themes", () => {
    for (const theme of ["dark", "light", "umber", "system"])
      expect(normalizePreferences({ theme }).theme).toBe(theme);
    for (const theme of ["Dark", "auto", "", 1, null, true])
      expect(normalizePreferences({ theme }).theme).toBe("dark");
  });

  it("accepts only offered interface scales", () => {
    for (const scale of [90, 100, 110, 125, 150])
      expect(
        normalizePreferences({ interfaceScale: scale }).interfaceScale,
      ).toBe(scale);
    for (const scale of [80, 99, 151, 1.25, "125", null])
      expect(
        normalizePreferences({ interfaceScale: scale }).interfaceScale,
      ).toBe(100);
  });

  it("accepts only whole font sizes from 11 to 20", () => {
    expect(normalizePreferences({ editorFontSize: 11 }).editorFontSize).toBe(
      11,
    );
    expect(normalizePreferences({ editorFontSize: 20 }).editorFontSize).toBe(
      20,
    );
    for (const size of [10, 21, 12.5, "14", NaN, Infinity, null])
      expect(
        normalizePreferences({ editorFontSize: size }).editorFontSize,
      ).toBe(13);
  });

  it("accepts only a boolean for wrapping", () => {
    expect(
      normalizePreferences({ editorLineWrapping: true }).editorLineWrapping,
    ).toBe(true);
    for (const wrap of ["true", 1, "on", null])
      expect(
        normalizePreferences({ editorLineWrapping: wrap }).editorLineWrapping,
      ).toBe(false);
  });

  it("accepts only a size the pager offers", () => {
    for (const size of [100, 500, 1000, 5000])
      expect(
        normalizePreferences({ defaultPageSize: size }).defaultPageSize,
      ).toBe(size);
    for (const size of [50, 250, "1000", 10000, null])
      expect(
        normalizePreferences({ defaultPageSize: size }).defaultPageSize,
      ).toBe(500);
  });

  it("keeps the warning's existing rule for stored numbers and refuses other types", () => {
    const seconds = (value: unknown) =>
      normalizePreferences({ transactionWarningSeconds: value })
        .transactionWarningSeconds;
    expect(seconds(30)).toBe(30);
    expect(seconds(1.9)).toBe(1);
    expect(seconds(0)).toBe(60);
    expect(seconds(-5)).toBe(60);
    expect(seconds(100000)).toBe(100000);
    expect(seconds("30")).toBe(60);
    expect(seconds(null)).toBe(60);
  });

  it("normalizes what the warning field was typed as", () => {
    expect(warningFromInput("30")).toBe(30);
    expect(warningFromInput("1.9")).toBe(1);
    for (const typed of ["0", "-5", "abc", ""])
      expect(warningFromInput(typed)).toBe(60);
  });

  it("keeps the valid fields of a partly valid object and ignores unknown ones", () => {
    expect(
      normalizePreferences({
        theme: "light",
        editorFontSize: 99,
        editorLineWrapping: "yes",
        defaultPageSize: 1000,
        transactionWarningSeconds: "soon",
        density: "compact",
      }),
    ).toEqual({
      theme: "light",
      interfaceScale: 100,
      editorFontSize: 13,
      editorLineWrapping: false,
      defaultPageSize: 1000,
      transactionWarningSeconds: 60,
      autoReconnect: true,
    });
  });

  it("uses defaults for corrupt JSON and for values that are not a settings object", () => {
    for (const raw of ["{", "not json", "null", "[]", "[1,2]", '"dark"', "42"])
      expect(parsePreferences(raw)).toEqual(DEFAULT_PREFERENCES);
  });
});
