import {
  effectScope,
  readonly,
  ref,
  watch,
  type InjectionKey,
  type Ref,
} from "vue";
import type { ThemePreference } from "./preferences";

export type ResolvedTheme = "dark" | "light" | "umber";

/** The two things the theme writes on the document's root element. */
export interface ThemeRoot {
  setAttribute(name: string, value: string): void;
  style: { colorScheme: string };
}

type MatchMedia = (query: string) => MediaQueryList;

const DARK_QUERY = "(prefers-color-scheme: dark)";

function osQuery(matchMedia: MatchMedia | undefined): MediaQueryList | null {
  try {
    return matchMedia?.(DARK_QUERY) ?? null;
  } catch {
    return null;
  }
}

/**
 * Keeps `data-theme` and `color-scheme` on the root in step with the chosen
 * theme. System asks the OS and listens to it — only while System is the
 * choice, with one listener at most; an OS that cannot be asked reads as
 * Dark, which is also the default.
 */
export function bindTheme(
  preference: () => ThemePreference,
  options: { root?: ThemeRoot; matchMedia?: MatchMedia } = {
    root: document.documentElement,
    matchMedia: window.matchMedia?.bind(window),
  },
) {
  const { root, matchMedia } = options;
  const resolvedTheme = ref<ResolvedTheme>("dark");
  const scope = effectScope(true);
  let stopListening: (() => void) | null = null;

  function show(theme: ResolvedTheme) {
    resolvedTheme.value = theme;
    root?.setAttribute("data-theme", theme);
    if (root) root.style.colorScheme = theme === "light" ? "light" : "dark";
  }

  scope.run(() =>
    watch(
      preference,
      (chosen) => {
        stopListening?.();
        stopListening = null;
        if (chosen !== "system") return show(chosen);
        const query = osQuery(matchMedia);
        show(query?.matches === false ? "light" : "dark");
        if (!query) return;
        const follow = (event: { matches: boolean }) =>
          show(event.matches ? "dark" : "light");
        query.addEventListener("change", follow);
        stopListening = () => query.removeEventListener("change", follow);
      },
      { immediate: true, flush: "sync" },
    ),
  );

  return {
    resolvedTheme: readonly(resolvedTheme) as Readonly<Ref<ResolvedTheme>>,
    dispose() {
      scope.stop();
      stopListening?.();
      stopListening = null;
    },
  };
}

export const resolvedThemeKey: InjectionKey<Readonly<Ref<ResolvedTheme>>> =
  Symbol("resolvedTheme");
