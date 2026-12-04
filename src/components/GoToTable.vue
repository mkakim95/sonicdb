<script setup lang="ts">
import { useModalDialog } from "../platform/useModalDialog";
import { computed, nextTick, ref, useTemplateRef } from "vue";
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

/**
 * ⌘O, DataGrip's Go to Table: a table or view by name, in every database the
 * tree has open on every connection it has open, opened with Enter. The
 * sidebar's own search stays with the one connection it belongs to.
 */
export interface GoToSource {
  profile: ConnectionProfile;
  /** The databases open under it; empty is the one the profile names. */
  databases: string[];
}
const props = defineProps<{
  /** Read when the dialog opens, so it covers what is open at that moment. */
  sources: () => GoToSource[];
  search: (source: GoToSource, term: string) => Promise<MetadataSearchResult>;
}>();
const emit = defineEmits<{
  open: [request: { profile: ConnectionProfile; node: MetadataNode }];
}>();

interface Found {
  key: string;
  profile: ConnectionProfile;
  hit: MetadataSearchHit;
}
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const modal = useModalDialog(dialog);
const input = useTemplateRef<HTMLInputElement>("input");
const list = useTemplateRef<HTMLElement>("list");
const term = ref("");
const covered = ref<GoToSource[]>([]);
const found = ref<Found[]>([]);
const failures = ref<string[]>([]);
const truncated = ref(false);
const searching = ref(false);
const active = ref(0);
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
  covered.value = props.sources();
  term.value = "";
  found.value = [];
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
  clearTimeout(debounce);
  const text = term.value.trim();
  const mine = ++token;
  if (text.length < MIN_SEARCH_CHARS) {
    found.value = [];
    failures.value = [];
    truncated.value = false;
    searching.value = false;
    return;
  }
  found.value = [];
  failures.value = [];
  truncated.value = false;
  active.value = 0;
  searching.value = true;
  debounce = setTimeout(() => void run(text, mine), 150);
}

async function run(text: string, mine: number) {
  const replies = await Promise.allSettled(
    covered.value.map((source) => props.search(source, text)),
  );
  if (mine !== token) return;
  const wanted = text.toLowerCase();
  const next: Found[] = [];
  const failed: string[] = [];
  let cut = false;
  replies.forEach((reply, index) => {
    const { profile } = covered.value[index]!;
    if (reply.status === "rejected") {
      failed.push(`${profile.name}: ${errorText(reply.reason)}`);
      return;
    }
    cut ||= reply.value.truncated;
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
  found.value = next;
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
    class="discard-dialog goto-dialog"
    aria-labelledby="GoToTable-title"
    @cancel.prevent="close"
    @click.self="close"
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
    <p v-if="!covered.length" class="goto-note">
      Open a connection in the explorer to search its tables.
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
          relationHintKind(item.hit.kind) === "view" ? "◫" : "▦"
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
        covered.length && term.trim().length >= MIN_SEARCH_CHARS && !searching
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
