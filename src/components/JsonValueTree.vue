<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  ref,
  shallowRef,
  watch,
} from "vue";
import { writeClipboardText } from "../platform/clipboard";
import { createJsonTreeLayout } from "../queries/jsonTreeLayout";
import {
  expandJsonAncestors,
  findJsonMatches,
  type JsonTreeNode as JsonNode,
} from "../queries/jsonTreeSearch";

const props = defineProps<{ nodes: readonly JsonNode[] }>();
const PAGE_SIZE = 400;

const nodes = computed(() => props.nodes);
const expanded = shallowRef<ReadonlySet<number>>(new Set([0]));
const query = ref("");
const matches = shallowRef<number[]>([]);
const searching = ref(false);
const activeIndex = ref(0);
const windowStart = ref(0);
const tree = ref<HTMLElement | null>(null);
let searchGeneration = 0;
let focusGeneration = 0;
let searchController: AbortController | undefined;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

function cancelSearch() {
  searchGeneration++;
  focusGeneration++;
  searchController?.abort();
  searchController = undefined;
  clearTimeout(searchTimer);
  searchTimer = undefined;
}
onBeforeUnmount(cancelSearch);
watch(
  () => props.nodes,
  () => {
    cancelSearch();
    selectedNode.value = null;
    copyStatus.value = "";
    expanded.value = new Set([0]);
    query.value = "";
    matches.value = [];
    searching.value = false;
    activeIndex.value = 0;
    windowStart.value = 0;
  },
  { flush: "sync" },
);

const term = computed(() => query.value.trim().toLocaleLowerCase());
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
const layout = computed(() =>
  createJsonTreeLayout(nodes.value, expanded.value),
);
const safeStart = computed(() =>
  Math.min(
    windowStart.value,
    Math.max(0, Math.floor((layout.value.total - 1) / PAGE_SIZE) * PAGE_SIZE),
  ),
);
const visibleRows = computed(() =>
  layout.value.rows(safeStart.value, PAGE_SIZE),
);

async function focusMatch() {
  const id = activeId.value;
  if (id === null) return;
  const token = ++focusGeneration;
  expanded.value = expandJsonAncestors(nodes.value, id, expanded.value);
  await nextTick();
  if (token !== focusGeneration) return;
  const position = layout.value.position(id);
  if (position < 0) return;
  windowStart.value = Math.floor(position / PAGE_SIZE) * PAGE_SIZE;
  await nextTick();
  if (token !== focusGeneration) return;
  const row = tree.value?.querySelector(`[data-json-node="${id}"]`);
  (row?.querySelector("mark") ?? row)?.scrollIntoView({
    block: "nearest",
    inline: "nearest",
  });
}
watch(
  query,
  () => {
    cancelSearch();
    activeIndex.value = 0;
    matches.value = [];
    searching.value = Boolean(term.value);
    if (!term.value) return;
    const token = searchGeneration;
    const controller = new AbortController();
    searchController = controller;
    const requestedTerm = term.value;
    const indexedNodes = nodes.value;
    const run = async () => {
      searchTimer = undefined;
      const found = await findJsonMatches(
        indexedNodes,
        requestedTerm,
        controller.signal,
      );
      if (
        found === null ||
        controller.signal.aborted ||
        token !== searchGeneration
      )
        return;
      matches.value = found;
      searching.value = false;
      void focusMatch();
    };
    // Coalesce rapid typing in large documents; small values respond immediately.
    if (indexedNodes.length > 32_768)
      searchTimer = setTimeout(() => void run(), 32);
    else void run();
  },
  { flush: "sync" },
);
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
function highlighted(
  text: string,
  lower: string,
): { text: string; hit: boolean }[] {
  if (!term.value) return [{ text, hit: false }];
  const parts = [];
  let from = 0,
    at = lower.indexOf(term.value);
  while (at >= 0) {
    if (at > from) parts.push({ text: text.slice(from, at), hit: false });
    from = at + term.value.length;
    parts.push({ text: text.slice(at, from), hit: true });
    at = lower.indexOf(term.value, from);
  }
  if (from < text.length) parts.push({ text: text.slice(from), hit: false });
  return parts;
}
const selectedNode = ref<JsonNode | null>(null),
  copyStatus = ref("");
function expandAll() {
  expanded.value = new Set(
    nodes.value.filter((n) => n.children.length).map((n) => n.id),
  );
}
function nodeValue(n: JsonNode): string {
  if (n.kind !== "object" && n.kind !== "array") return n.literal;
  const obj = n.kind === "object";
  return (
    (obj ? "{" : "[") +
    n.children
      .map((i) => {
        const child = nodes.value[i]!;
        return (obj ? child.keyText + ":" : "") + nodeValue(child);
      })
      .join(",") +
    (obj ? "}" : "]")
  );
}
function nodePath(n: JsonNode) {
  const parts = [];
  while (n.parent !== null) {
    const parent = nodes.value[n.parent]!;
    parts.unshift(
      parent.kind === "array" ? n.keyText : "[" + JSON.stringify(n.key) + "]",
    );
    n = parent;
  }
  return "$" + parts.join("");
}
async function copyNode(path: boolean) {
  const node = selectedNode.value;
  if (!node) return;
  try {
    await writeClipboardText(
      Promise.resolve(path ? nodePath(node) : nodeValue(node)),
    );
    copyStatus.value = path ? "JSON path copied." : "Value copied.";
  } catch {
    copyStatus.value = "Could not copy to the clipboard.";
  }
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
    <span v-if="searching" class="inspector-meta">Searching…</span>
    <span v-else-if="query" class="inspector-meta">
      {{
        matches.length
          ? activeIndex + 1 + " of " + matches.length
          : "No matches"
      }}
    </span>
    <button
      class="secondary-button"
      aria-label="Previous match"
      :disabled="!matches.length"
      @click="moveMatch(-1)"
    >
      ↑
    </button>
    <button
      class="secondary-button"
      aria-label="Next match"
      :disabled="!matches.length"
      @click="moveMatch(1)"
    >
      ↓
    </button>
  </div>
  <div class="json-commands">
    <button class="secondary-button" @click="expandAll">Expand all</button
    ><button
      class="secondary-button"
      @click="
        expanded = new Set();
        windowStart = 0;
      "
    >
      Collapse all</button
    ><template v-if="selectedNode"
      ><button class="secondary-button" @click="copyNode(false)">
        Copy value</button
      ><button class="secondary-button" @click="copyNode(true)">
        Copy JSON path
      </button></template
    ><span role="status">{{ copyStatus }}</span>
  </div>
  <div
    ref="tree"
    class="json-tree"
    aria-label="Formatted JSON"
    :aria-busy="searching"
    tabindex="0"
  >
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
          class="json-node-actions"
          :aria-label="`Actions for ${row.node.path}`"
          title="Select node for copying"
          :aria-pressed="selectedNode?.id === row.node.id"
          @click="
            selectedNode = row.node;
            copyStatus = '';
          "
        ></button>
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
            v-for="(part, index) in highlighted(
              row.node.keyText,
              row.node.searchKey,
            )"
            :key="index"
          >
            <mark v-if="part.hit" class="search-match">{{ part.text }}</mark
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
            v-for="(part, index) in highlighted(
              row.node.literal,
              row.node.searchLiteral,
            )"
            :key="index"
          >
            <mark v-if="part.hit" class="search-match">{{ part.text }}</mark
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
  <div v-if="layout.total > PAGE_SIZE" class="json-page-controls">
    <button
      class="secondary-button"
      :disabled="safeStart === 0"
      @click="pageLines(-1)"
    >
      Previous lines
    </button>
    <span class="inspector-meta"
      >Lines {{ safeStart + 1 }}–{{
        Math.min(safeStart + PAGE_SIZE, layout.total)
      }}
      of {{ layout.total }}</span
    >
    <button
      class="secondary-button"
      :disabled="safeStart + PAGE_SIZE >= layout.total"
      @click="pageLines(1)"
    >
      Next lines
    </button>
  </div>
</template>
