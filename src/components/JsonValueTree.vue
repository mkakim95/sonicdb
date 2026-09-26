<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import type { JsonDocumentNode } from "../queries/jsonDocument";

const props = defineProps<{ document: JsonDocumentNode }>();

type Kind = "object" | "array" | "string" | "number" | "boolean" | "null";
interface JsonNode {
  id: number;
  parent: number | null;
  depth: number;
  key: string | null;
  keyToken: string | null;
  path: string;
  kind: Kind;
  literal: string;
  last: boolean;
  children: number[];
}
interface VisibleRow {
  kind: "node" | "close";
  node: JsonNode;
}
const PAGE_SIZE = 400;

function buildNodes(document: JsonDocumentNode): JsonNode[] {
  const nodes: JsonNode[] = [];
  function add(
    item: JsonDocumentNode,
    parent: number | null,
    last: boolean,
  ): number {
    const id = nodes.length;
    const parentNode = parent === null ? null : nodes[parent]!;
    nodes.push({
      id,
      parent,
      depth: parentNode ? parentNode.depth + 1 : 0,
      key: item.key,
      keyToken: item.keyToken,
      path: item.key ?? "root",
      kind: item.kind,
      literal: item.literal,
      last,
      children: [],
    });
    if (parentNode) parentNode.children.push(id);
    return id;
  }
  const root = add(document, null, true);
  const pending: { id: number; value: JsonDocumentNode }[] = [
    { id: root, value: document },
  ];
  while (pending.length) {
    const current = pending.pop()!;
    const entries = current.value.children;
    const children = entries.map((item, index) => ({
      id: add(item, current.id, index === entries.length - 1),
      value: item,
    }));
    for (let index = children.length - 1; index >= 0; index--)
      pending.push(children[index]!);
  }
  return nodes;
}

const nodes = computed(() => buildNodes(props.document));
const expanded = ref(new Set<number>([0]));
const query = ref("");
const activeIndex = ref(0);
const windowStart = ref(0);
const tree = ref<HTMLElement | null>(null);
watch(
  () => props.document,
  () => {
    expanded.value = new Set([0]);
    query.value = "";
    activeIndex.value = 0;
    windowStart.value = 0;
  },
);

function keyText(node: JsonNode): string {
  if (node.key === null) return "";
  return node.parent !== null && nodes.value[node.parent]?.kind === "array"
    ? `[${node.key}]`
    : (node.keyToken ?? JSON.stringify(node.key));
}
const term = computed(() => query.value.trim().toLocaleLowerCase());
const matches = computed(() => {
  if (!term.value) return [];
  return nodes.value
    .filter((node) =>
      [keyText(node), node.literal].some((part) =>
        part.toLocaleLowerCase().includes(term.value),
      ),
    )
    .map((node) => node.id);
});
const activeId = computed(() => matches.value[activeIndex.value] ?? null);
function isExpanded(node: JsonNode): boolean {
  return expanded.value.has(node.id);
}
function toggle(node: JsonNode) {
  const next = new Set(expanded.value);
  if (next.has(node.id)) next.delete(node.id);
  else next.add(node.id);
  expanded.value = next;
}
const allRows = computed(() => {
  const rows: VisibleRow[] = [];
  const root = nodes.value[0];
  if (!root) return rows;
  const pending: VisibleRow[] = [{ kind: "node", node: root }];
  while (pending.length) {
    const row = pending.pop()!;
    rows.push(row);
    if (
      row.kind !== "node" ||
      !isExpanded(row.node) ||
      !row.node.children.length
    )
      continue;
    pending.push({ kind: "close", node: row.node });
    for (let index = row.node.children.length - 1; index >= 0; index--)
      pending.push({
        kind: "node",
        node: nodes.value[row.node.children[index]!]!,
      });
  }
  return rows;
});
const safeStart = computed(() =>
  Math.min(
    windowStart.value,
    Math.max(0, Math.floor((allRows.value.length - 1) / PAGE_SIZE) * PAGE_SIZE),
  ),
);
const visibleRows = computed(() =>
  allRows.value.slice(safeStart.value, safeStart.value + PAGE_SIZE),
);

async function focusMatch() {
  if (activeId.value === null) return;
  const next = new Set(expanded.value);
  let parent = nodes.value[activeId.value]!.parent;
  while (parent !== null) {
    next.add(parent);
    parent = nodes.value[parent]!.parent;
  }
  expanded.value = next;
  await nextTick();
  const position = allRows.value.findIndex(
    (row) => row.kind === "node" && row.node.id === activeId.value,
  );
  if (position < 0) return;
  windowStart.value = Math.floor(position / PAGE_SIZE) * PAGE_SIZE;
  await nextTick();
  const row = tree.value?.querySelector(`[data-json-node="${activeId.value}"]`);
  (row?.querySelector("mark") ?? row)?.scrollIntoView({
    block: "nearest",
    inline: "nearest",
  });
}
watch(query, () => {
  activeIndex.value = 0;
  void focusMatch();
});
function moveMatch(by: number) {
  if (!matches.value.length) return;
  activeIndex.value =
    (activeIndex.value + by + matches.value.length) % matches.value.length;
  void focusMatch();
}
function pageLines(by: number) {
  windowStart.value = Math.max(0, safeStart.value + by * PAGE_SIZE);
  tree.value?.scrollTo({ top: 0 });
}
function highlighted(text: string): { text: string; hit: boolean }[] {
  if (!term.value) return [{ text, hit: false }];
  const lower = text.toLocaleLowerCase();
  const found = lower.indexOf(term.value);
  if (found < 0) return [{ text, hit: false }];
  return [
    { text: text.slice(0, found), hit: false },
    { text: text.slice(found, found + term.value.length), hit: true },
    { text: text.slice(found + term.value.length), hit: false },
  ];
}
function opening(node: JsonNode): string {
  const [open, close] = node.kind === "array" ? ["[", "]"] : ["{", "}"];
  if (!node.children.length) return `${open}${close}`;
  return isExpanded(node) ? open : `${open}…${close}`;
}
</script>

<template>
  <div class="json-search">
    <input
      v-model="query"
      type="search"
      aria-label="Search in value"
      placeholder="Search keys and values"
      @keydown.enter.prevent="moveMatch($event.shiftKey ? -1 : 1)"
    />
    <span v-if="query" class="inspector-meta">
      {{ matches.length }} {{ matches.length === 1 ? "match" : "matches" }}
    </span>
    <button
      aria-label="Previous match"
      :disabled="!matches.length"
      @click="moveMatch(-1)"
    >
      ↑
    </button>
    <button
      aria-label="Next match"
      :disabled="!matches.length"
      @click="moveMatch(1)"
    >
      ↓
    </button>
  </div>
  <div ref="tree" class="json-tree" aria-label="Formatted JSON" tabindex="0">
    <div
      v-for="row in visibleRows"
      :key="`${row.kind}-${row.node.id}`"
      class="json-row"
      :data-json-node="row.kind === 'node' ? row.node.id : undefined"
      :data-active="row.kind === 'node' && row.node.id === activeId"
      :style="{ paddingLeft: `${row.node.depth * 15 + 6}px` }"
    >
      <template v-if="row.kind === 'close'">
        <span class="json-toggle-spacer"></span>
        <span class="json-punctuation">{{
          row.node.kind === "array" ? "]" : "}"
        }}</span>
        <span v-if="!row.node.last" class="json-punctuation">,</span>
      </template>
      <template v-else>
        <button
          v-if="row.node.kind === 'object' || row.node.kind === 'array'"
          class="json-toggle"
          :aria-label="`${isExpanded(row.node) ? 'Collapse' : 'Expand'} ${row.node.path}`"
          :aria-expanded="isExpanded(row.node)"
          @click="toggle(row.node)"
        >
          {{ isExpanded(row.node) ? "▾" : "▸" }}
        </button>
        <span v-else class="json-toggle-spacer"></span>
        <span v-if="row.node.key !== null" class="json-key">
          <template
            v-for="(part, index) in highlighted(keyText(row.node))"
            :key="index"
          >
            <mark v-if="part.hit">{{ part.text }}</mark
            ><template v-else>{{ part.text }}</template>
          </template>
          <span class="json-punctuation">: </span>
        </span>
        <span
          v-if="row.node.kind === 'object' || row.node.kind === 'array'"
          class="json-punctuation"
          >{{ opening(row.node) }}</span
        >
        <span v-else :class="`json-${row.node.kind}`">
          <template
            v-for="(part, index) in highlighted(row.node.literal)"
            :key="index"
          >
            <mark v-if="part.hit">{{ part.text }}</mark
            ><template v-else>{{ part.text }}</template>
          </template>
        </span>
        <span
          v-if="
            !row.node.last &&
            ((row.node.kind !== 'object' && row.node.kind !== 'array') ||
              !row.node.children.length ||
              !isExpanded(row.node))
          "
          class="json-punctuation"
          >,</span
        >
        <span
          v-if="
            (row.node.kind === 'object' || row.node.kind === 'array') &&
            !isExpanded(row.node)
          "
          class="json-summary"
          >{{ row.node.children.length }}
          {{ row.node.kind === "array" ? "items" : "keys" }}</span
        >
      </template>
    </div>
  </div>
  <div v-if="allRows.length > PAGE_SIZE" class="json-page-controls">
    <button :disabled="safeStart === 0" @click="pageLines(-1)">
      Previous lines
    </button>
    <span class="inspector-meta"
      >Lines {{ safeStart + 1 }}–{{
        Math.min(safeStart + PAGE_SIZE, allRows.length)
      }}
      of {{ allRows.length }}</span
    >
    <button
      :disabled="safeStart + PAGE_SIZE >= allRows.length"
      @click="pageLines(1)"
    >
      Next lines
    </button>
  </div>
</template>
