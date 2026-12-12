<script setup lang="ts">
import { useModalDialog } from "../platform/useModalDialog";
import {
  useRelationLibrary,
  relationKey,
  resolveEntry,
  type RelationEntry,
} from "../metadata/relationLibrary";
import { parseRelationId } from "../metadata/tableData";
const library = useRelationLibrary();
import {
  watch,
  computed,
  nextTick,
  onBeforeUnmount,
  ref,
  useTemplateRef,
} from "vue";
import type { ConnectionProfile } from "../connections/types";
import { errorText } from "../connections/errors";
import { relationHintKind } from "../metadata/objectActions";
import { useConnectionColors } from "../connections/colors";
import {
  MIN_SEARCH_CHARS,
  type MetadataNode,
  type MetadataSearchHit,
  type MetadataSearchResult,
} from "../metadata/types";

export interface GoToSource {
  profile: ConnectionProfile;
  /** The databases open under it; empty is the one the profile names. */
  databases: string[];
}
const props = defineProps<{
  /** Read when the dialog opens, so it covers what is open at that moment. */
  sources: () => GoToSource[];
  activeProfileId: string;
  openProfileIds: () => string[];
  search: (source: GoToSource, term: string) => Promise<MetadataSearchResult>;
}>();
const emit = defineEmits<{
  open: [request: { profile: ConnectionProfile; node: MetadataNode }];
}>();

interface Found {
  shortcut?: RelationEntry;
  key: string;
  profile: ConnectionProfile;
  hit: MetadataSearchHit;
}
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const modal = useModalDialog(dialog);
const input = useTemplateRef<HTMLInputElement>("input");
const list = useTemplateRef<HTMLElement>("list");
const term = ref("");
const sources = ref<GoToSource[]>([]);
const openProfileIds = ref<string[]>([]);
const connection = ref("");
const covered = computed(() =>
  sources.value.filter(({ profile }) =>
    connection.value
      ? profile.id === connection.value
      : openProfileIds.value.includes(profile.id),
  ),
);
const matches = ref<Found[]>([]);
function inScope(entry: RelationEntry, sources: GoToSource[]) {
  const source = sources.find((s) => s.profile.id === entry.profileId);
  if (!source) return null;
  const db = parseRelationId(entry.nodeId)?.database;
  if (
    db &&
    !(
      source.databases.length ? source.databases : [source.profile.database]
    ).includes(db)
  )
    return null;
  return resolveEntry(entry, [source.profile]);
}
const found = computed<Found[]>(() => {
  if (term.value.trim()) return matches.value;
  const entries = [
    ...library.favorites,
    ...library.recents.filter((item) => !library.has(item)),
  ];
  return entries.flatMap((shortcut) => {
    const target = inScope(shortcut, covered.value);
    if (!target) return [];
    const { database, namespace, relation } = parseRelationId(shortcut.nodeId)!;
    return [
      {
        shortcut,
        key: relationKey(shortcut),
        profile: target.profile,
        hit: {
          database,
          namespace,
          object: relation,
          column: null,
          kind: shortcut.kind,
          path: [shortcut.nodeId],
        },
      },
    ];
  });
});
const failures = ref<string[]>([]);
const truncated = ref(false);
const searching = ref(false);
const active = ref(0);
watch(found, () => {
  active.value = 0;
});
const { colorOf } = useConnectionColors();
let token = 0;
let debounce: ReturnType<typeof setTimeout> | undefined;

const scope = computed(() =>
  covered.value
    .map(({ profile, databases }) =>
      profile.engine === "clickhouse"
        ? `${profile.name} (every database)`
        : `${profile.name}: ${(databases.length ? databases : [profile.database]).join(", ")}`,
    )
    .join(" · "),
);

async function open() {
  clearTimeout(debounce);
  token++;
  searching.value = false;
  sources.value = props.sources();
  openProfileIds.value = props.openProfileIds();
  connection.value = sources.value.some(
    ({ profile }) => profile.id === props.activeProfileId,
  )
    ? props.activeProfileId
    : openProfileIds.value.length
      ? ""
      : (sources.value[0]?.profile.id ?? "");
  term.value = "";
  matches.value = [];
  failures.value = [];
  truncated.value = false;
  active.value = 0;
  if (!dialog.value?.open) modal.open();
  await nextTick();
  input.value?.focus();
}
function close() {
  clearTimeout(debounce);
  token++;
  modal.close();
}
onBeforeUnmount(close);

/**
 * Exact names first, then names that begin with the term, then the rest; a
 * shorter name before a longer one, so `orders` is above `orders_archive`.
 */
function rank(name: string, wanted: string): number {
  const lower = name.toLowerCase();
  return lower === wanted ? 0 : lower.startsWith(wanted) ? 1 : 2;
}

function onInput(event: Event) {
  term.value = (event.target as HTMLInputElement).value;
  scheduleSearch();
}

function scheduleSearch() {
  clearTimeout(debounce);
  const text = term.value.trim();
  const mine = ++token;
  matches.value = [];
  failures.value = [];
  truncated.value = false;
  active.value = 0;
  searching.value = text.length >= MIN_SEARCH_CHARS && covered.value.length > 0;
  if (searching.value) debounce = setTimeout(() => void run(text, mine), 150);
}

async function run(text: string, mine: number) {
  const searched = covered.value;
  const replies = await Promise.allSettled(
    searched.map((source) => props.search(source, text)),
  );
  if (mine !== token) return;
  const wanted = text.toLowerCase();
  const next: Found[] = [];
  const failed: string[] = [];
  let cut = false;
  replies.forEach((reply, index) => {
    const { profile } = searched[index]!;
    if (reply.status === "rejected") {
      failed.push(`${profile.name}: ${errorText(reply.reason)}`);
      return;
    }
    cut ||= reply.value.truncated;
    for (const { database, group, message } of reply.value.failures ?? [])
      failed.push(`${profile.name} · ${database || group}: ${message}`);
    for (const hit of reply.value.hits)
      if (!hit.column)
        next.push({
          key: `${profile.id}:${hit.path[hit.path.length - 1]}`,
          profile,
          hit,
        });
  });
  next.sort(
    (a, b) =>
      rank(a.hit.object, wanted) - rank(b.hit.object, wanted) ||
      a.hit.object.length - b.hit.object.length ||
      a.hit.object.localeCompare(b.hit.object) ||
      where(a).localeCompare(where(b)),
  );
  matches.value = next;
  failures.value = failed;
  truncated.value = cut;
  searching.value = false;
  active.value = 0;
}

const where = (item: Found) =>
  [item.hit.database, item.hit.namespace].filter(Boolean).join(".");

function move(step: number) {
  if (!found.value.length) return;
  active.value =
    (active.value + step + found.value.length) % found.value.length;
  void nextTick(() =>
    list.value
      ?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" }),
  );
}

function choose(item: Found | undefined) {
  if (!item) return;
  if (item.shortcut) {
    const current = inScope(
      item.shortcut,
      props
        .sources()
        .filter((s) =>
          connection.value
            ? s.profile.id === connection.value
            : props.openProfileIds().includes(s.profile.id),
        ),
    );
    if (!current) {
      failures.value = [
        "This table is no longer available on this connection.",
      ];
      return;
    }
    close();
    emit("open", current);
    return;
  }
  close();
  emit("open", {
    profile: item.profile,
    node: {
      id: item.hit.path[item.hit.path.length - 1]!,
      kind: item.hit.kind,
      name: item.hit.object,
      detail: "",
      expandable: true,
    },
  });
}

defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="modal-dialog goto-dialog"
    aria-labelledby="GoToTable-title"
    @cancel.prevent="close"
    @click.self="modal.onBackdrop($event, close)"
  >
    <h2 hidden id="GoToTable-title">Go to table</h2>
    <input
      ref="input"
      class="goto-input"
      type="search"
      role="combobox"
      aria-label="Table name"
      aria-controls="goto-results"
      :aria-expanded="found.length > 0"
      :aria-activedescendant="found[active] ? `goto-${active}` : undefined"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
      placeholder="Go to table or view…"
      :value="term"
      @input="onInput"
      @keydown.down.prevent="move(1)"
      @keydown.up.prevent="move(-1)"
      @keydown.enter.prevent="choose(found[active])"
    />
    <label v-if="sources.length" class="goto-connection">
      Connection
      <select v-model="connection" @change="scheduleSearch">
        <option v-if="openProfileIds.length" value="">Open connections</option>
        <option
          v-for="{ profile } in sources"
          :key="profile.id"
          :value="profile.id"
        >
          {{ profile.name }}
        </option>
      </select>
    </label>
    <p v-if="!covered.length" class="goto-note">
      Add a connection to search for tables.
    </p>
    <p v-else class="goto-note" :title="scope">Searching {{ scope }}</p>
    <ul
      v-if="found.length"
      id="goto-results"
      ref="list"
      class="goto-results"
      role="listbox"
      aria-label="Tables"
    >
      <li
        v-for="(item, index) in found"
        :id="`goto-${index}`"
        :key="item.key"
        role="option"
        class="goto-result"
        :aria-selected="index === active"
        @mousemove="active = index"
        @click="choose(item)"
      >
        <span class="tree-icon goto-kind" aria-hidden="true">{{
          item.shortcut && library.has(item.shortcut)
            ? "★"
            : relationHintKind(item.hit.kind) === "view"
              ? "◫"
              : "▦"
        }}</span>
        <strong>{{ item.hit.object }}</strong>
        <span class="goto-where">{{ where(item) }}</span>
        <span class="goto-profile"
          ><span
            v-if="colorOf(item.profile.id)"
            class="menu-swatch"
            :style="{ background: colorOf(item.profile.id) }"
            aria-hidden="true"
          />{{ item.profile.name }}</span
        >
      </li>
    </ul>
    <p v-else-if="searching" role="status" class="goto-note">Searching…</p>
    <p
      v-else-if="covered.length && term.trim().length === 1"
      class="goto-note"
      role="status"
    >
      Type at least {{ MIN_SEARCH_CHARS }} characters to search.
    </p>
    <p
      v-else-if="
        covered.length &&
        term.trim().length >= MIN_SEARCH_CHARS &&
        !failures.length
      "
      class="goto-note"
      role="status"
    >
      No tables match.
    </p>
    <p v-if="truncated" class="goto-note" role="status">
      More tables match. Keep typing to narrow the list.
    </p>
    <p
      v-for="failure in failures"
      :key="failure"
      class="goto-note goto-failure"
      role="alert"
    >
      {{ failure }}
    </p>
  </dialog>
</template>
