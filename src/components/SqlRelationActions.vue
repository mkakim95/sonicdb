<script setup lang="ts">
import { Text } from "@codemirror/state";
import { captureEdit } from "../editor/config";
import { projectionSql } from "../editor/projectionSql";
import { macKeyboard, shortcutLabel } from "../platform/shortcutLabels";
import {
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  useTemplateRef,
  watch,
} from "vue";
import type { EditorView } from "@codemirror/view";
import { closeCompletion } from "@codemirror/autocomplete";
import type { ConnectionProfile } from "../connections/types";
import type { CompletionLoader } from "../metadata/useConsoleMetadata";
import type {
  MetadataNode,
  MetadataSearchHit,
  RelationInfo,
} from "../metadata/types";
import { metadataApi } from "../metadata/api";
import { databaseId, namespaceId, relationId } from "../metadata/tree";
import { analyzeCompletionAt } from "../editor/completionDocument";
import {
  relationReferenceAt,
  type RelationReference,
} from "../editor/completionContext";
import TreeMenu from "./TreeMenu.vue";
import { contextPosition } from "./useMenu";

const props = defineProps<{
  getView: () => EditorView | undefined;
  profile?: ConnectionProfile;
  database: string;
  completion?: CompletionLoader | null;
  tabId: string;
  tableTab?: boolean;
}>();
const emit = defineEmits<{
  open: [request: { profile: ConnectionProfile; node: MetadataNode }];
  reveal: [request: { profileId: string; hit: MetadataSearchHit }];
}>();
const menu = useTemplateRef<InstanceType<typeof TreeMenu>>("menu");
const popup = useTemplateRef<HTMLDivElement>("popup");
const visible = ref(false);
const loading = ref(false);
const message = ref("");
const title = ref("");
const position = ref({ left: "0px", top: "0px" });
const info = shallowRef<RelationInfo | null>(null);
const columns = shallowRef<
  { name: string; type: string; keys: string; notNull?: boolean }[]
>([]);
const target = shallowRef<{
  profile: ConnectionProfile;
  node: MetadataNode;
  hit: MetadataSearchHit;
} | null>(null);
const wildcard = ref(false);
const preview = shallowRef<{ text: string; apply: () => void } | null>(null);
let generation = 0;

function close() {
  generation++;
  wildcard.value = false;
  preview.value = null;
  menu.value?.close();
  visible.value = false;
  target.value = null;
}
function reference(at?: number): RelationReference | null {
  const view = props.getView();
  if (
    !view ||
    !props.profile ||
    (at === undefined && !view.state.selection.main.empty)
  )
    return null;
  const pos = at ?? view.state.selection.main.head;
  const engine = props.profile.engine;
  // Reuse the document index: never copy or tokenize the whole SQL script.
  const { context } = analyzeCompletionAt(view.state, pos, engine);
  if (context.partial) return null;
  const from = context.statementFrom;
  const found = relationReferenceAt(
    view.state.doc.sliceString(from, context.statementTo),
    pos - from,
    engine,
  );
  return found
    ? { ...found, from: found.from + from, to: found.to + from }
    : null;
}
async function place(from: number) {
  await nextTick();
  const box = props.getView()?.coordsAtPos(from);
  if (!popup.value || !box) return;
  const { x, y } = contextPosition(popup.value, {
    x: box.left,
    y: box.bottom + 6,
  });
  position.value = { left: `${x}px`, top: `${y}px` };
}

async function act(action: "open" | "docs" | "reveal") {
  const ref = reference();
  if (!ref) return;
  closeCompletion(props.getView()!);
  close();
  const attempt = generation;
  const profile = props.profile!;
  const database = props.database;
  const loader = props.completion;
  loading.value = true;
  message.value = "";
  info.value = null;
  columns.value = [];
  title.value = ref.parts.join(".");
  visible.value = true;
  void place(ref.from);
  const current = () => generation === attempt;
  try {
    const config = await loader?.();
    if (!current()) return;
    if (!config || config.engine !== profile.engine)
      throw new Error("Connect this console to load table information.");
    const request = config.request({ explicit: true });
    let relation;
    try {
      relation = await request.resolve(ref.parts);
      if (!current()) return;
      if (!relation)
        throw new Error(
          "Table could not be resolved in this database. Check the name and refresh the connection.",
        );
      if (request.reasons.has("stale"))
        throw new Error("Table metadata is being refreshed. Try again.");
    } finally {
      request.finish();
    }
    const db = profile.engine !== "clickhouse" ? database : null;
    const node: MetadataNode = {
      id: relationId(db, relation.namespace, relation.name),
      name: relation.name,
      kind: relation.kind,
      detail: "",
      expandable: true,
    };
    const hit: MetadataSearchHit = {
      database: db,
      namespace: relation.namespace,
      object: relation.name,
      column: null,
      kind: relation.kind,
      path:
        db === null
          ? [databaseId(relation.namespace), node.id]
          : [databaseId(db), namespaceId(db, relation.namespace), node.id],
    };
    target.value = { profile, node, hit };
    title.value = `${relation.namespace}.${relation.name}`;
    if (action === "open") return openData();
    if (action === "reveal") return showInTree();
    // RelationInfo includes PostgreSQL keys; ClickHouse exposes columns through
    // its existing metadata listing and does not implement metadata_relation.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read =
        profile.engine !== "clickhouse"
          ? metadataApi
              .relation(profile.id, node.id)
              .then((value) => ({ info: value, listing: null }))
          : metadataApi
              .children(profile.id, node.id, false)
              .then((value) => ({ info: null, listing: value }));
      const result = await Promise.race([
        read,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  "Table information took too long to load. Try again.",
                ),
              ),
            10000,
          );
        }),
      ]);
      if (!current()) return;
      info.value = result.info;
      columns.value = result.info
        ? result.info.columns.map((column) => ({
            name: column.name,
            type: column.dataType,
            notNull: column.notNull,
            keys: [
              column.distKey ? "DISTKEY" : "",
              column.sortKeyOrder
                ? `SORTKEY(${Math.abs(column.sortKeyOrder)})`
                : "",
              column.encoding ? `ENCODE ${column.encoding}` : "",
              result.info!.redshift?.partitionColumns.includes(column.name)
                ? "PARTITION KEY"
                : "",
              result.info!.keys.some(
                (k) => k.kind === "primary" && k.columns.includes(column.name),
              )
                ? "PK"
                : "",
              result.info!.keys.some(
                (k) => k.kind === "unique" && k.columns.includes(column.name),
              )
                ? "UK"
                : "",
              result.info!.foreignKeys.some((k) =>
                k.columns.includes(column.name),
              )
                ? "FK"
                : "",
            ]
              .filter(Boolean)
              .join(" · "),
          }))
        : result
            .listing!.nodes.filter((n) => n.kind === "column")
            .map((n) => ({
              name: n.name,
              type: n.detail,
              keys: n.primaryKey ? "PK" : "",
            }));
      if (result.listing?.truncated)
        message.value =
          "Column list is incomplete. Refresh or inspect the table DDL for the full definition.";
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    if (current())
      message.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (current()) {
      loading.value = false;
      if (visible.value) void place(ref.from);
    }
  }
}
function openData() {
  const selected = target.value;
  if (!selected) return;
  close();
  emit("open", { profile: selected.profile, node: selected.node });
}
function showInTree() {
  const selected = target.value;
  if (!selected) return;
  close();
  emit("reveal", { profileId: selected.profile.id, hit: selected.hit });
  props.getView()?.focus();
}
function keydown(event: KeyboardEvent) {
  if (event.key === "Escape" && visible.value) {
    event.preventDefault();
    event.stopPropagation();
    close();
    props.getView()?.focus();
    return;
  }
  if (
    (macKeyboard()
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "b"
  ) {
    event.preventDefault();
    event.stopPropagation();
    void act("open");
  } else if (
    event.altKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    event.code === "Space"
  ) {
    event.preventDefault();
    event.stopPropagation();
    void act("docs");
  } else if (event.shiftKey && event.key === "F10") contextmenu(event);
}
function atStar(pos: number) {
  const view = props.getView();
  return (
    !!view &&
    !props.tableTab &&
    (view.state.sliceDoc(pos, pos + 1) === "*" ||
      view.state.sliceDoc(Math.max(0, pos - 1), pos) === "*")
  );
}
function cancelPreview() {
  close();
  props.getView()?.focus();
}
async function expandWildcard() {
  const view = props.getView();
  if (!view || props.tableTab) return;
  closeCompletion(view);
  close();
  const attempt = generation;
  const valid = captureEdit(
    view,
    () => props.tabId,
    () => props.completion,
  );
  const current = () =>
    generation === attempt &&
    props.getView() === view &&
    !props.tableTab &&
    valid();
  const pos = view.state.selection.main.head;
  const engine = props.profile?.engine ?? "postgresql";
  const { site } = analyzeCompletionAt(view.state, pos, engine);
  title.value = "Expand wildcard";
  wildcard.value = true;
  message.value = "";
  columns.value = [];
  info.value = null;
  visible.value = true;
  loading.value = true;
  void place(pos);
  try {
    if (
      site?.kind !== "star" ||
      view.state.selection.ranges.length !== 1 ||
      !view.state.selection.main.empty
    )
      throw new Error(
        "Place one cursor on a projection wildcard. Use a table alias for joins. Only simple base tables are supported.",
      );
    const config = await props.completion?.();
    if (!current()) return;
    if (!config || config.engine !== engine)
      throw new Error("Connect this console to load visible columns.");
    const request = config.request({ explicit: true });
    try {
      const relation = await request.resolve(site.binding.parts);
      if (!current()) return;
      const found =
        relation && !request.reasons.size
          ? await request.columns(relation)
          : null;
      if (!current()) return;
      const text =
        found && !request.reasons.size
          ? projectionSql(
              engine,
              site.qualified ? site.binding.name : null,
              found,
            )
          : null;
      if (!text)
        throw new Error(
          "A complete, current list of unique columns is unavailable. Check the table name and refresh the connection.",
        );
      const { from, to } = site;
      // A star can touch SELECT or FROM where an identifier would merge with it.
      const before = view.state.sliceDoc(Math.max(0, from - 1), from);
      const after = view.state.sliceDoc(to, to + 1);
      const insert =
        (/\w/.test(before) ? " " : "") + text + (/\w/.test(after) ? " " : "");
      const changes = { from, to, insert };
      if (
        new TextEncoder().encode(
          view.state.doc
            .replace(from, to, Text.of(insert.split("\n")))
            .toString(),
        ).length > 1048576
      )
        throw new Error("The expanded SQL exceeds the 1 MiB limit.");
      preview.value = {
        text,
        apply() {
          if (!current()) return close();
          view.dispatch({
            changes,
            selection: { anchor: from + insert.length },
            scrollIntoView: true,
            userEvent: "input.complete",
          });
          view.focus();
        },
      };
    } finally {
      request.finish();
    }
  } catch (error) {
    if (current())
      message.value =
        error instanceof Error
          ? error.message
          : "Could not read the complete column list.";
  } finally {
    if (current()) {
      loading.value = false;
      await place(pos);
      if (current())
        popup.value
          ?.querySelector<HTMLButtonElement>(".primary-button")
          ?.focus({ preventScroll: true });
    }
  }
}
function contextmenu(event: MouseEvent | KeyboardEvent) {
  const view = props.getView();
  if (!view || !view.state.selection.main.empty) return;
  const pointer =
    event instanceof MouseEvent && (event.clientX !== 0 || event.clientY !== 0);
  if (pointer) {
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos === null || (!atStar(pos) && !reference(pos))) return;
    view.dispatch({ selection: { anchor: pos } });
  }
  const star = atStar(view.state.selection.main.head);
  if (!star && !reference()) return;
  event.preventDefault();
  closeCompletion(view);
  close();
  const caret = pointer
    ? null
    : view.coordsAtPos(view.state.selection.main.head);
  void menu.value?.openAt(
    event,
    "SQL table",
    star
      ? [{ id: "expand", label: "Expand wildcard" }]
      : [
          { id: "open", label: "Open data", hint: shortcutLabel("openData") },
          {
            id: "docs",
            label: "Quick documentation",
            hint: shortcutLabel("documentation"),
          },
          { id: "reveal", label: "Show in Connections" },
        ],
    view.contentDOM,
    caret ? { x: caret.left, y: caret.bottom } : undefined,
  );
}
function choose(action: string) {
  props.getView()?.focus();
  if (action === "expand") return void expandWildcard();
  void act(action as "open" | "docs" | "reveal");
}
function outside(event: PointerEvent) {
  if (visible.value && !popup.value?.contains(event.target as Node)) close();
}
watch(
  () => [
    props.tabId,
    props.tableTab,
    props.profile?.id,
    props.profile?.targetKey,
    props.database,
    props.completion,
  ],
  close,
);
onMounted(() => {
  document.addEventListener("pointerdown", outside, true);
  window.addEventListener("resize", close);
});
onBeforeUnmount(() => {
  close();
  document.removeEventListener("pointerdown", outside, true);
  window.removeEventListener("resize", close);
});
defineExpose({ expandWildcard, keydown, contextmenu, close });
</script>

<template>
  <Teleport to="body">
    <TreeMenu ref="menu" @choose="choose" />
    <div
      v-if="visible"
      ref="popup"
      class="sql-documentation"
      :style="position"
      role="dialog"
      :aria-label="wildcard ? 'Expand wildcard' : 'Quick documentation'"
      @keydown="keydown"
    >
      <header>
        <strong>{{ title }}</strong
        ><button
          class="icon-button"
          :aria-label="wildcard ? 'Close preview' : 'Close documentation'"
          @click="close"
        >
          ×
        </button>
      </header>
      <div v-if="loading" role="status">Loading table information…</div>
      <p v-if="message" role="status">{{ message }}</p>
      <template v-if="preview">
        <p>Visible columns in catalog order</p>
        <code class="sql-documentation-body">{{ preview.text }}</code>
        <footer>
          <button class="secondary-button" @click="cancelPreview">Cancel</button
          ><button class="primary-button" @click="preview.apply()">
            Apply
          </button>
        </footer>
      </template>
      <div v-if="columns.length" class="sql-documentation-body">
        <dl v-if="info?.redshift" class="redshift-storage">
          <template v-if="info.redshift.distStyle">
            <dt>DISTSTYLE</dt>
            <dd>{{ info.redshift.distStyle }}</dd>
          </template>
          <template v-if="info.redshift.distKey">
            <dt>DISTKEY</dt>
            <dd>{{ info.redshift.distKey }}</dd>
          </template>
          <template v-if="info.redshift.sortKeys.length">
            <dt>SORTKEY</dt>
            <dd>
              {{
                [info.redshift.sortStyle, info.redshift.sortKeys.join(", ")]
                  .filter(Boolean)
                  .join(" · ")
              }}
            </dd>
          </template>
          <template v-if="info.redshift.external">
            <dt>External table</dt>
            <dd>
              {{
                [info.redshift.externalFormat, info.redshift.externalLocation]
                  .filter(Boolean)
                  .join(" · ")
              }}
            </dd>
          </template>
        </dl>
        <table aria-label="Table columns">
          <thead>
            <tr>
              <th>Column</th>
              <th>Type</th>
              <th>Keys</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="column in columns" :key="column.name">
              <td>{{ column.name }}</td>
              <td>
                {{ column.type }}<small v-if="column.notNull"> NOT NULL</small>
              </td>
              <td :title="'PK: primary key · UK: unique key · FK: foreign key'">
                {{ column.keys }}
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="info" class="sql-documentation-keys">
          <p v-for="key in info.keys" :key="key.name">
            <strong
              >{{ key.kind === "primary" ? "PK" : "UK" }} {{ key.name }}</strong
            >: {{ key.columns.join(", ") }}
          </p>
          <p v-for="key in info.foreignKeys" :key="key.name">
            <strong>FK {{ key.name }}</strong
            >: {{ key.columns.join(", ") }} → {{ key.targetNamespace }}.{{
              key.targetRelation
            }}
            ({{ key.targetColumns.join(", ") }})
          </p>
        </div>
      </div>
      <p v-if="!wildcard && !loading && !message && !columns.length">
        No columns found.
      </p>
      <small v-if="target?.profile.engine === 'clickhouse' && !loading"
        >Key details are available for PostgreSQL.</small
      >
      <footer v-if="target">
        <button class="primary-button" @click="openData">
          Open data <kbd>{{ shortcutLabel("openData") }}</kbd></button
        ><button class="secondary-button" @click="showInTree">
          Show in Connections
        </button>
      </footer>
    </div>
  </Teleport>
</template>

<style scoped>
.sql-documentation {
  position: fixed;
  z-index: 100;
  width: min(490px, calc(var(--ui-viewport-width) - 16px));
  max-height: min(450px, calc(var(--ui-viewport-height) - 16px));
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel);
  color: var(--text);
  box-shadow: 0 8px 30px #0003;
  font-size: 12px;
}
header,
footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
}
header strong {
  overflow-wrap: anywhere;
}
.redshift-storage {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 4px 12px;
  margin: 0 0 10px;
}
.redshift-storage dt {
  color: var(--secondary);
}
.redshift-storage dd {
  margin: 0;
  overflow-wrap: anywhere;
}
code {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.sql-documentation-body {
  overflow: auto;
  min-height: 0;
}
table {
  width: 100%;
  border-collapse: collapse;
  text-align: left;
}
th,
td {
  padding: 5px 8px;
  border-bottom: 1px solid var(--border);
  overflow-wrap: anywhere;
}
th:first-child,
td:first-child {
  padding-left: 0;
}
td:last-child {
  white-space: nowrap;
}
p {
  margin: 4px 0;
  overflow-wrap: anywhere;
}
small {
  color: var(--muted);
}
.sql-documentation-keys {
  padding-top: 8px;
}
kbd {
  margin-left: 10px;
  color: inherit;
}
</style>
