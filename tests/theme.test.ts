import { describe, expect, it } from "vitest";
import { ref } from "vue";
import type { ThemePreference } from "../src/settings/preferences";
import { bindTheme, type ThemeRoot } from "../src/settings/theme";

function fakeRoot() {
  const attributes: Record<string, string> = {};
  const root: ThemeRoot & { attributes: Record<string, string> } = {
    attributes,
    setAttribute: (name, value) => (attributes[name] = value),
    style: { colorScheme: "" },
  };
  return root;
}

/** An OS that answers `prefers-color-scheme` and counts who listens. */
function fakeMedia(dark: boolean) {
  const listeners = new Set<(event: { matches: boolean }) => void>();
  const queries: string[] = [];
  const list = {
    get matches() {
      return dark;
    },
    addEventListener: (_: "change", listener: any) => listeners.add(listener),
    removeEventListener: (_: "change", listener: any) =>
      listeners.delete(listener),
  };
  return {
    listeners,
    queries,
    matchMedia: (query: string) => {
      queries.push(query);
      return list as unknown as MediaQueryList;
    },
    set(next: boolean) {
      dark = next;
      for (const listener of [...listeners]) listener({ matches: dark });
    },
  };
}

describe("theme binding", () => {
  it("applies an explicit choice to the root at once", () => {
    const root = fakeRoot();
    const preference = ref<ThemePreference>("light");
    const theme = bindTheme(() => preference.value, {
      root,
      matchMedia: fakeMedia(true).matchMedia,
    });
    expect(theme.resolvedTheme.value).toBe("light");
    expect(root.attributes["data-theme"]).toBe("light");
    expect(root.style.colorScheme).toBe("light");

    preference.value = "dark";
    expect(theme.resolvedTheme.value).toBe("dark");
    expect(root.attributes["data-theme"]).toBe("dark");
    expect(root.style.colorScheme).toBe("dark");
    theme.dispose();
  });

  it("applies Umber as a dark color scheme without following the OS", () => {
    const root = fakeRoot();
    const media = fakeMedia(false);
    const preference = ref<ThemePreference>("umber");
    const theme = bindTheme(() => preference.value, {
      root,
      matchMedia: media.matchMedia,
    });
    expect(theme.resolvedTheme.value).toBe("umber");
    expect(root.attributes["data-theme"]).toBe("umber");
    expect(root.style.colorScheme).toBe("dark");
    expect(media.listeners.size).toBe(0);
    media.set(true);
    expect(theme.resolvedTheme.value).toBe("umber");
    theme.dispose();
  });

  it("follows the OS only while System is chosen", () => {
    const root = fakeRoot();
    const media = fakeMedia(true);
    const preference = ref<ThemePreference>("system");
    const theme = bindTheme(() => preference.value, {
      root,
      matchMedia: media.matchMedia,
    });
    expect(media.queries).toContain("(prefers-color-scheme: dark)");
    expect(theme.resolvedTheme.value).toBe("dark");
    media.set(false);
    expect(theme.resolvedTheme.value).toBe("light");
    expect(root.attributes["data-theme"]).toBe("light");

    preference.value = "dark";
    expect(theme.resolvedTheme.value).toBe("dark");
    media.set(true);
    media.set(false);
    expect(theme.resolvedTheme.value).toBe("dark");

    preference.value = "light";
    media.set(true);
    expect(theme.resolvedTheme.value).toBe("light");
    theme.dispose();
  });

  it("listens once at most, and not at all after dispose", () => {
    const media = fakeMedia(false);
    const preference = ref<ThemePreference>("system");
    const theme = bindTheme(() => preference.value, {
      root: fakeRoot(),
      matchMedia: media.matchMedia,
    });
    expect(media.listeners.size).toBe(1);
    for (const next of ["light", "system", "dark", "system", "system"] as const)
      preference.value = next;
    expect(media.listeners.size).toBe(1);
    preference.value = "dark";
    expect(media.listeners.size).toBe(0);
    preference.value = "system";
    theme.dispose();
    expect(media.listeners.size).toBe(0);

    const before = theme.resolvedTheme.value;
    preference.value = before === "dark" ? "light" : "dark";
    expect(theme.resolvedTheme.value).toBe(before);
  });

  it("uses Dark for System when the OS cannot be asked", () => {
    const root = fakeRoot();
    const theme = bindTheme(() => "system", { root, matchMedia: undefined });
    expect(theme.resolvedTheme.value).toBe("dark");
    expect(root.attributes["data-theme"]).toBe("dark");
    theme.dispose();

    const throwing = bindTheme(() => "system", {
      root: fakeRoot(),
      matchMedia: () => {
        throw new Error("not supported");
      },
    });
    expect(throwing.resolvedTheme.value).toBe("dark");
    throwing.dispose();
  });
});
