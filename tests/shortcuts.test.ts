import { describe, expect, it } from "vitest";
import { shortcutOf } from "../src/platform/useAppLifecycle";

const key = (
  code: string,
  key: string,
  extra: Partial<
    Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>
  > = {},
) => ({
  code,
  key,
  metaKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...extra,
});

describe("workbench shortcuts", () => {
  it("reads letters by their place on the keyboard, whatever the layout", () => {
    expect(shortcutOf(key("KeyT", "t"), true)).toBe("newTab");
    expect(shortcutOf(key("KeyT", "t", { shiftKey: true }), true)).toBe(
      "restoreTab",
    );
    // A Russian layout types е on the T key and щ on the O key.
    expect(shortcutOf(key("KeyT", "е"), true)).toBe("newTab");
    expect(shortcutOf(key("KeyO", "щ"), true)).toBe("goToTable");
    expect(shortcutOf(key("KeyO", "щ", { shiftKey: true }), true)).toBe(
      "openSqlFile",
    );
    expect(shortcutOf(key("KeyS", "ы"), true)).toBe("saveSqlFile");
    expect(shortcutOf(key("KeyS", "ы", { shiftKey: true }), true)).toBe(
      "saveSqlFileAs",
    );
    expect(shortcutOf(key("KeyE", "у"), true)).toBe("recentTabs");
    expect(shortcutOf(key("KeyW", "ц"), true)).toBe("closeTab");
    expect(shortcutOf(key("KeyF", "а"), true)).toBe("find");
  });
  it("runs, cancels and formats", () => {
    expect(shortcutOf(key("Enter", "Enter"), true)).toBe("run");
    expect(shortcutOf(key("Enter", "Enter", { shiftKey: true }), true)).toBe(
      "runAll",
    );
    expect(shortcutOf(key("Period", "."), true)).toBe("cancel");
    expect(shortcutOf(key("F2", "F2"), true)).toBe("cancel");
    // ⌥ turns L into ¬ on a Mac; the key is still L.
    expect(shortcutOf(key("KeyL", "¬", { altKey: true }), true)).toBe("format");
    expect(shortcutOf(key("KeyO", "ø", { altKey: true }), true)).toBeNull();
  });
  it("needs the platform's own modifier and leaves the rest alone", () => {
    expect(shortcutOf(key("KeyT", "t", { metaKey: false }), true)).toBeNull();
    expect(
      shortcutOf(key("KeyT", "t", { metaKey: false, ctrlKey: true }), false),
    ).toBe("newTab");
    expect(shortcutOf(key("KeyT", "t"), false)).toBeNull();
    expect(shortcutOf(key("KeyT", "t", { shiftKey: true }), true)).toBe(
      "restoreTab",
    );
    // ⌘/ is the editor's own: it comments the line.
    expect(shortcutOf(key("Slash", "/"), true)).toBeNull();
    expect(shortcutOf(key("KeyZ", "z"), true)).toBeNull();
    // Without a code, as some synthetic events arrive, the letter decides.
    expect(shortcutOf(key("", "o"), true)).toBe("goToTable");
  });
});

it("opens the palette with either shortcut", () => {
  expect(shortcutOf(key("KeyK", "k"), true)).toBe("palette");
  expect(shortcutOf(key("KeyP", "p", { shiftKey: true }), true)).toBe(
    "palette",
  );
});

it("opens settings, switches tabs, and finds workspace tools", () => {
  expect(shortcutOf(key("Comma", ","), true)).toBe("settings");
  expect(shortcutOf(key("KeyY", "¥", { altKey: true }), true)).toBe(
    "queryHistory",
  );
  expect(shortcutOf(key("KeyH", "˙", { altKey: true }), true)).toBeNull();
  expect(shortcutOf(key("Digit3", "3"), true)).toBe("tab3");
  expect(shortcutOf(key("BracketLeft", "{", { shiftKey: true }), true)).toBe(
    "previousTab",
  );
  expect(
    shortcutOf(key("Tab", "Tab", { metaKey: false, ctrlKey: true }), true),
  ).toBe("nextTab");
  expect(shortcutOf(key("KeyB", "B", { shiftKey: true }), true)).toBe(
    "toggleTree",
  );
});
