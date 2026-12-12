import { reactive } from "vue";
import type { ConnectionProfile, Engine } from "../connections/types";
import type { MetadataNode } from "./types";
import { isDataRelation } from "./objectActions";
import { parseRelationId, tableSource } from "./tableData";
export type RelationEntry = {
  profileId: string;
  targetKey: string;
  engine: Engine;
  kind: MetadataNode["kind"];
  nodeId: string;
};
export function sameRoute(
  e: RelationEntry,
  p: Pick<ConnectionProfile, "id" | "targetKey" | "engine">,
) {
  return (
    !!p.targetKey &&
    p.id === e.profileId &&
    p.targetKey === e.targetKey &&
    p.engine === e.engine
  );
}
export const relationKey = (e: RelationEntry) =>
  JSON.stringify([e.profileId, e.targetKey, e.engine, e.nodeId]);

const storageKey = "sonicdb:relation-favorites:v1";
function validate(raw: unknown): RelationEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const { profileId, targetKey, engine, kind, nodeId } = raw as RelationEntry;
  if (
    typeof profileId !== "string" ||
    !profileId.trim() ||
    typeof targetKey !== "string" ||
    !targetKey.trim() ||
    !["postgresql", "clickhouse", "redshift"].includes(engine) ||
    !isDataRelation(kind) ||
    typeof nodeId !== "string" ||
    nodeId.includes("\0")
  )
    return null;
  const ref = parseRelationId(nodeId);
  if (!ref || (engine === "clickhouse") !== (ref.database === null))
    return null;
  return { profileId, targetKey, engine, kind, nodeId };
}
export function entryFor(profile: ConnectionProfile, node: MetadataNode) {
  if (profile.redshiftDataApi || !tableSource(profile, node)) return null;
  const entry = validate({
    profileId: profile.id,
    targetKey: profile.targetKey,
    engine: profile.engine,
    kind: node.kind,
    nodeId: node.id,
  });
  if (!entry) return null;
  const ref = parseRelationId(node.id)!;
  return profile.databases?.length &&
    !profile.databases.includes(ref.database ?? ref.namespace)
    ? null
    : entry;
}
export function resolveEntry(
  entry: RelationEntry,
  profiles: readonly ConnectionProfile[],
) {
  const profile = profiles.find((p) => sameRoute(entry, p));
  const ref = parseRelationId(entry.nodeId);
  if (!profile || !ref) return null;
  const node = {
    id: entry.nodeId,
    name: ref.relation,
    kind: entry.kind,
    detail: "",
    primaryKey: false,
    expandable: true,
  };
  return entryFor(profile, node) ? { profile, node } : null;
}
export function createRelationLibrary(
  storage?: Pick<Storage, "getItem" | "setItem">,
) {
  const state = reactive({
    favorites: [] as RelationEntry[],
    recents: [] as RelationEntry[],
    warning: "",
  });
  const has = (entry: RelationEntry) =>
    state.favorites.some((e) => relationKey(e) === relationKey(entry));
  try {
    const data: unknown = JSON.parse(
      (storage ?? localStorage).getItem(storageKey) ?? "[]",
    );
    if (!Array.isArray(data)) throw Error();
    for (const raw of data) {
      const e = validate(raw);
      if (
        e &&
        !has(e) &&
        state.favorites.filter((item) => item.profileId === e.profileId)
          .length < 100
      )
        state.favorites.push(e);
    }
  } catch {
    state.warning = "Could not load saved favorites.";
  }
  function save() {
    try {
      (storage ?? localStorage).setItem(
        storageKey,
        JSON.stringify(state.favorites),
      );
      state.warning = "";
    } catch {
      state.warning =
        "Could not save favorites. Changes are available only in this window.";
    }
  }
  function toggle(item: RelationEntry) {
    const entry = validate(item);
    if (!entry) return;
    if (has(entry))
      state.favorites = state.favorites.filter(
        (e) => relationKey(e) !== relationKey(entry),
      );
    else if (
      state.favorites.filter((e) => e.profileId === entry.profileId).length >=
      100
    ) {
      state.warning = "Remove a favorite before adding another.";
      return;
    } else state.favorites.unshift(entry);
    save();
  }
  function visit(entry: RelationEntry) {
    let count = 0;
    state.recents = [
      entry,
      ...state.recents.filter(
        (e) =>
          e.profileId !== entry.profileId ||
          (relationKey(e) !== relationKey(entry) && ++count < 10),
      ),
    ];
  }
  function removeProfile(id: string) {
    state.recents = state.recents.filter((e) => e.profileId !== id);
    state.favorites = state.favorites.filter((e) => e.profileId !== id);
    save();
  }
  return Object.assign(state, { toggle, has, visit, removeProfile });
}
let library: ReturnType<typeof createRelationLibrary> | undefined;
export function useRelationLibrary() {
  return (library ??= createRelationLibrary());
}
