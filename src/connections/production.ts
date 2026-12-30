import { reactive } from "vue";

// A local, explicit warning independent of connection color and permissions.
const key = "sonicdb.production-profiles.v1";
function readProfiles(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(saved))
      return saved.filter((id) => typeof id === "string");
  } catch {
    // Storage may be unavailable in a browser preview.
  }
  return [];
}
const profiles = reactive(new Set(readProfiles()));
export function isProduction(id?: string) {
  return !!id && profiles.has(id);
}
export function markProduction(id: string, marked: boolean) {
  if (marked) profiles.add(id);
  else profiles.delete(id);
  try {
    localStorage.setItem(key, JSON.stringify([...profiles]));
    return true;
  } catch {
    return false;
  }
}
