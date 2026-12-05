import { ref } from "vue";

/**
 * A connection's color, the way DataGrip's `Set Color` marks a production
 * data source: the tabs that run on it and the toolbar above them take it, so
 * a statement is not typed into the wrong server by mistake.
 *
 * It is this window's own setting rather than part of the profile: it names
 * no route and no secret, and saving a profile reconnects it.
 */
export const CONNECTION_COLORS = [
  { name: "red", label: "Red", value: "var(--connection-red)" },
  { name: "orange", label: "Orange", value: "var(--connection-orange)" },
  { name: "yellow", label: "Yellow", value: "var(--connection-yellow)" },
  { name: "green", label: "Green", value: "var(--connection-green)" },
  { name: "blue", label: "Blue", value: "var(--connection-blue)" },
  { name: "violet", label: "Violet", value: "var(--connection-violet)" },
] as const;
export type ConnectionColor = (typeof CONNECTION_COLORS)[number]["name"];

const STORAGE_KEY = "sonicdb.connection-colors.v1";
type Store = Pick<Storage, "getItem" | "setItem">;

export function readColors(storage: Store): Record<string, ConnectionColor> {
  try {
    const saved: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}");
    if (!saved || typeof saved !== "object") return {};
    return Object.fromEntries(
      Object.entries(saved).filter(([, name]) =>
        CONNECTION_COLORS.some((color) => color.name === name),
      ),
    ) as Record<string, ConnectionColor>;
  } catch {
    return {};
  }
}

/** The CSS color for a connection, or an empty string for none. */
export function colorValue(name: ConnectionColor | undefined): string {
  return CONNECTION_COLORS.find((color) => color.name === name)?.value ?? "";
}

const colors = ref<Record<string, ConnectionColor>>({});
let loaded = false;

/**
 * One map for the whole window, shared by the tree that sets a color and the
 * tabs that show it.
 */
export function useConnectionColors(
  storage: Store | undefined = typeof window === "undefined"
    ? undefined
    : window.localStorage,
) {
  if (!loaded && storage) {
    loaded = true;
    colors.value = readColors(storage);
  }
  function setColors(
    entries: ReadonlyArray<{ id: string; color: ConnectionColor | null }>,
  ) {
    if (!entries.length) return;
    const next = { ...colors.value };
    for (const { id, color } of entries) {
      if (color) next[id] = color;
      else delete next[id];
    }
    colors.value = next;
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // A color that is not remembered is still shown until the app closes.
    }
  }
  return {
    colors,
    setColors,
    setColor: (id: string, color: ConnectionColor | null) =>
      setColors([{ id, color }]),
    colorOf: (profileId: string | undefined) =>
      profileId ? colorValue(colors.value[profileId]) : "",
  };
}
