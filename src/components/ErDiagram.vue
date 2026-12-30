<script setup lang="ts">
import {
  computed,
  onMounted,
  onScopeDispose,
  ref,
  shallowRef,
  useId,
  useTemplateRef,
  watch,
} from "vue";
import type { ConnectionProfile } from "../connections/types";
import { errorText } from "../connections/errors";
import {
  relationshipLabel,
  saveDiagram,
  type DiagramFormat,
} from "../diagram/export";
import {
  CARD_WIDTH,
  HEADER_HEIGHT,
  ROW_HEIGHT,
  layoutDiagram,
} from "../diagram/layout";
import {
  loadDiagram,
  qualifiedTable,
  type Diagram,
  type DiagramRelationship,
} from "../diagram/model";
import type { DiagramTarget } from "../diagram/target";
import JoinBuilder from "./JoinBuilder.vue";
import { scriptConsole } from "../metadata/objectActions";
import { metadataApi } from "../metadata/api";

const props = defineProps<{
  active: boolean;
  target: DiagramTarget;
  focusTable?: string;
  profile?: ConnectionProfile;
}>();
const emit = defineEmits<{
  console: [request: ReturnType<typeof scriptConsole>];
  ready: [];
  tableFocused: [];
}>();
const viewport = useTemplateRef<HTMLElement>("viewport");
const picture = useTemplateRef<SVGSVGElement>("picture");
const id = useId();
const arrow = `${id}-arrow`;
const selectedArrow = `${id}-selected-arrow`;
const searchList = `${id}-tables`;
const graph = shallowRef<Diagram>();
const busy = ref(false);
const error = ref("");
const format = ref<DiagramFormat>("png");
const exporting = ref(false);
const exportMessage = ref("");
const exportFailed = ref(false);

const authorized = computed(
  () =>
    !!props.profile &&
    (props.profile.targetKey || null) === props.target.targetKey,
);
let request: AbortController | undefined;
async function load(refresh = false) {
  if (!authorized.value || busy.value) return;
  const controller = new AbortController();
  request = controller;
  busy.value = true;
  error.value = "";
  try {
    const data = await loadDiagram(
      metadataApi,
      props.target,
      refresh,
      controller.signal,
      props.focusTable,
    );
    if (controller.signal.aborted) return;
    graph.value = data;
    if (tableId.value && !data.tables.some(({ id }) => id === tableId.value))
      clearSelection();
    if (
      relationshipId.value &&
      !data.relationships.some(({ id }) => id === relationshipId.value)
    )
      relationshipId.value = "";
  } catch (cause) {
    if (!controller.signal.aborted) error.value = errorText(cause);
  } finally {
    if (request === controller) {
      busy.value = false;
      request = undefined;
    }
  }
}

onScopeDispose(() => request?.abort());

const layout = computed(() =>
  graph.value ? layoutDiagram(graph.value) : null,
);
const camera = ref({ x: 0, y: 0, scale: 1 });
let cameraFrame = 0;
let panFrame = 0;
let pendingPan: { x: number; y: number } | undefined;
function stopCameraAnimation() {
  if (cameraFrame) cancelAnimationFrame(cameraFrame);
  cameraFrame = 0;
}
function setCamera(
  target: { x: number; y: number; scale: number },
  animate = false,
) {
  stopCameraAnimation();
  const reduced =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (!animate || reduced) {
    camera.value = target;
    return;
  }
  const from = { ...camera.value };
  const start = performance.now();
  const duration = 150;
  const step = (now: number) => {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - (1 - t) ** 3;
    camera.value = {
      x: from.x + (target.x - from.x) * eased,
      y: from.y + (target.y - from.y) * eased,
      scale: from.scale + (target.scale - from.scale) * eased,
    };
    if (t < 1) cameraFrame = requestAnimationFrame(step);
    else cameraFrame = 0;
  };
  cameraFrame = requestAnimationFrame(step);
}
onScopeDispose(() => {
  stopCameraAnimation();
  if (panFrame) cancelAnimationFrame(panFrame);
  panFrame = 0;
  pendingPan = undefined;
});
const transform = computed(() => {
  const { x, y, scale } = camera.value;
  return `translate(${x} ${y}) scale(${scale})`;
});
const size = () => ({
  width: viewport.value?.clientWidth ?? 0,
  height: viewport.value?.clientHeight ?? 0,
});
let hasFit = false;
function fit(animate = false) {
  const sheet = layout.value;
  const { width, height } = size();
  if (!sheet || !width || !height) return;
  const scale = Math.min(1, width / sheet.width, height / sheet.height);
  setCamera(
    {
      x: (width - sheet.width * scale) / 2,
      y: (height - sheet.height * scale) / 2,
      scale,
    },
    animate,
  );
  hasFit = true;
}
let resize: ResizeObserver | undefined;
onMounted(() => {
  if (props.active) emit("ready");
  resize = new ResizeObserver(() => {
    if (props.active && !hasFit) fit();
  });
  if (viewport.value) resize.observe(viewport.value);
});
onScopeDispose(() => resize?.disconnect());

function zoom(
  factor: number,
  center?: { x: number; y: number },
  animate = false,
) {
  const { x, y, scale } = camera.value;
  const next = Math.min(3, Math.max(Math.min(scale, 0.08), scale * factor));
  const { width, height } = size();
  const anchor = center ?? { x: width / 2, y: height / 2 };
  setCamera(
    {
      x: anchor.x - ((anchor.x - x) * next) / scale,
      y: anchor.y - ((anchor.y - y) * next) / scale,
      scale: next,
    },
    animate,
  );
}

function offset(event: MouseEvent) {
  const box = viewport.value!.getBoundingClientRect();
  const { width, height } = size();
  return {
    x: ((event.clientX - box.left) * width) / box.width,
    y: ((event.clientY - box.top) * height) / box.height,
  };
}
function wheel(event: WheelEvent) {
  if (!layout.value) return;
  const delta = event.deltaY === 0 ? event.deltaX : event.deltaY;
  const step = event.deltaMode
    ? Math.sign(delta) * 55
    : Math.max(-100, Math.min(100, delta));
  zoom(Math.exp(-step / 180), offset(event));
}

const dragging = ref(false);
let pointer:
  { id: number; x: number; y: number; left: number; top: number } | undefined;
function startPan(event: PointerEvent) {
  if (
    event.button !== 0 ||
    !layout.value ||
    (event.target as Element).closest("[data-selectable]")
  )
    return;
  stopCameraAnimation();
  const { x, y } = offset(event);
  pointer = {
    id: event.pointerId,
    x,
    y,
    left: camera.value.x,
    top: camera.value.y,
  };
  viewport.value?.setPointerCapture(event.pointerId);
  dragging.value = true;
}
function flushPan() {
  panFrame = 0;
  if (!pendingPan) return;
  const next = pendingPan;
  pendingPan = undefined;
  camera.value = {
    ...camera.value,
    x: next.x,
    y: next.y,
  };
}
function pan(event: PointerEvent) {
  if (pointer?.id !== event.pointerId) return;
  const { x, y } = offset(event);
  pendingPan = {
    x: pointer.left + x - pointer.x,
    y: pointer.top + y - pointer.y,
  };
  if (!panFrame) panFrame = requestAnimationFrame(flushPan);
}
function endPan(event: PointerEvent) {
  if (pointer?.id !== event.pointerId) return;
  if (panFrame) cancelAnimationFrame(panFrame);
  flushPan();
  pointer = undefined;
  dragging.value = false;
}

const tableId = ref("");
const relationshipId = ref("");
const selected = computed(() => layout.value?.byId.get(tableId.value)?.table);
const joining = ref(false);
const canJoin = computed(
  () =>
    props.active &&
    authorized.value &&
    !busy.value &&
    !!props.target.database &&
    !!props.profile &&
    !props.profile.redshiftDataApi &&
    props.profile.engine !== "clickhouse" &&
    !!selected.value &&
    !selected.value.unavailable,
);
watch([canJoin, tableId, relationshipId, graph, () => props.profile], () => {
  joining.value = false;
});
function openJoinDraft(sql: string) {
  if (
    !joining.value ||
    !canJoin.value ||
    !props.profile ||
    !props.target.database
  )
    return;
  joining.value = false;
  emit(
    "console",
    scriptConsole(props.profile, {
      sql,
      title: "JOIN query",
      database: props.target.database,
    }),
  );
}
const primaryColumns = computed(
  () =>
    selected.value?.columns
      .filter((column) => column.keys.includes("PK"))
      .map((column) => column.name) ?? [],
);
const selectedLink = computed(() =>
  graph.value?.relationships.find(({ id }) => id === relationshipId.value),
);
const visibleLinks = computed(() =>
  tableId.value
    ? (graph.value?.relationships.filter(
        (link) =>
          link.source === tableId.value || link.target === tableId.value,
      ) ?? [])
    : selectedLink.value
      ? [selectedLink.value]
      : [],
);
const highlightedLinks = computed(() =>
  selectedLink.value ? [selectedLink.value] : visibleLinks.value,
);
const highlighted = computed(() => {
  const fields = new Map<string, Set<string>>();
  for (const link of highlightedLinks.value) {
    for (const [id, side] of [
      [link.source, "source"],
      [link.target, "target"],
    ] as const) {
      const set = fields.get(id) ?? new Set<string>();
      for (const pair of link.pairs) set.add(pair[side]);
      fields.set(id, set);
    }
  }
  return fields;
});
const activeLinks = computed(
  () => new Set(highlightedLinks.value.map(({ id }) => id)),
);
function clearSelection() {
  tableId.value = "";
  relationshipId.value = "";
}
function selectTable(id: string) {
  tableId.value = id;
  relationshipId.value = "";
}
function toggleLink(link: DiagramRelationship, only = false) {
  if (only) tableId.value = "";
  relationshipId.value = relationshipId.value === link.id ? "" : link.id;
}
const tableLabel = (id: string) => {
  const table = layout.value?.byId.get(id)?.table;
  return table ? qualifiedTable(table) : "";
};

const term = ref("");
const searchOpen = ref(false);
const choice = ref(0);
const matches = computed(() => {
  const query = term.value.trim().toLocaleLowerCase();
  if (!query) return [];
  return (graph.value?.tables ?? [])
    .filter((table) =>
      qualifiedTable(table).toLocaleLowerCase().includes(query),
    )
    .slice(0, 12);
});
function chooseTable(id: string) {
  const position = layout.value?.byId.get(id);
  if (!position) return;
  term.value = qualifiedTable(position.table);
  searchOpen.value = false;
  selectTable(id);
  const { width, height } = size();
  const scale = Math.max(0.9, Math.min(1.3, camera.value.scale));
  const centerX = width >= 580 ? width * 0.36 : width / 2;
  setCamera(
    {
      x: centerX - (position.x + CARD_WIDTH / 2) * scale,
      y:
        height * 0.35 -
        (position.y + Math.min(position.height / 2, 110)) * scale,
      scale,
    },
    hasFit,
  );
  hasFit = true;
}
function searchKey(event: KeyboardEvent) {
  if (event.key === "Escape") {
    searchOpen.value = false;
    return;
  }
  const count = matches.value.length;
  if (!count) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    searchOpen.value = true;
    choice.value =
      (choice.value + count + (event.key === "ArrowDown" ? 1 : -1)) % count;
  } else if (event.key === "Enter" && searchOpen.value) {
    event.preventDefault();
    chooseTable((matches.value[choice.value] ?? matches.value[0]!).id);
  }
}
function canvasKey(event: KeyboardEvent) {
  if (event.key === "Escape") {
    clearSelection();
    return;
  }
  const moves: Record<string, [number, number]> = {
    ArrowLeft: [45, 0],
    ArrowRight: [-45, 0],
    ArrowUp: [0, 45],
    ArrowDown: [0, -45],
  };
  const move = moves[event.key];
  if (!move || event.target !== viewport.value) return;
  event.preventDefault();
  camera.value = {
    ...camera.value,
    x: camera.value.x + move[0],
    y: camera.value.y + move[1],
  };
}

async function download() {
  if (!graph.value || !layout.value || !picture.value || exporting.value)
    return;
  exporting.value = true;
  exportMessage.value = "";
  exportFailed.value = false;
  const selectedFormat = format.value;
  try {
    const { width, height } = layout.value;
    const result = await saveDiagram(
      selectedFormat,
      props.target.namespace,
      graph.value,
      picture.value,
      width,
      height,
    );
    if (result === "saved") exportMessage.value = "Diagram exported.";
  } catch (cause) {
    exportFailed.value = true;
    exportMessage.value =
      typeof cause === "string" ? cause : "Could not export the diagram.";
  } finally {
    exporting.value = false;
  }
}
watch(
  [() => props.active, authorized, () => props.focusTable, layout, busy],
  ([active, allowed, focusTable, sheet, loading], [, , , previousSheet]) => {
    if (!allowed) {
      request?.abort();
      request = undefined;
      busy.value = false;
      graph.value = undefined;
      error.value = "";
      hasFit = false;
      clearSelection();
      return;
    }
    if (!active || loading) return;
    if (focusTable && sheet?.byId.get(focusTable)?.table.external === false) {
      chooseTable(focusTable);
      emit("tableFocused");
    } else if (!error.value && (!sheet || focusTable)) {
      void load();
    } else if (sheet && (!hasFit || sheet !== previousSheet)) {
      fit();
    }
  },
  { immediate: true, flush: "post" },
);
</script>

<template>
  <section class="diagram" aria-label="ER Diagram">
    <header class="diagram-toolbar">
      <div class="diagram-heading">
        <strong>{{ target.namespace }}</strong>
        <small v-if="graph"
          >{{ graph.tables.length }}
          {{ graph.tables.length === 1 ? "table" : "tables" }} ·
          {{ graph.relationships.length }}
          {{
            graph.relationships.length === 1 ? "relationship" : "relationships"
          }}</small
        >
      </div>
      <div class="diagram-search">
        <input
          v-model="term"
          type="search"
          role="combobox"
          aria-label="Find table"
          placeholder="Find table…"
          autocomplete="off"
          :disabled="!layout?.tables.length"
          :aria-expanded="searchOpen && !!term.trim()"
          :aria-controls="searchOpen && term.trim() ? searchList : undefined"
          :aria-activedescendant="
            searchOpen && matches.length ? `${searchList}-${choice}` : undefined
          "
          @focus="searchOpen = true"
          @blur="searchOpen = false"
          @input="
            searchOpen = true;
            choice = 0;
          "
          @keydown="searchKey"
        />
        <ul
          v-if="searchOpen && term.trim()"
          :id="searchList"
          class="diagram-matches"
          role="listbox"
          aria-label="Matching tables"
        >
          <li v-if="!matches.length" role="option" aria-disabled="true">
            No matching tables
          </li>
          <li
            v-for="(table, index) in matches"
            :id="`${searchList}-${index}`"
            :key="table.id"
            role="option"
            :aria-selected="index === choice"
            @pointerdown.prevent
            @click="chooseTable(table.id)"
          >
            {{ qualifiedTable(table) }}
          </li>
        </ul>
      </div>
      <div class="diagram-actions">
        <button
          type="button"
          aria-label="Zoom out"
          title="Zoom out"
          :disabled="!layout?.tables.length"
          @click="zoom(1 / 1.25, undefined, true)"
        >
          −
        </button>
        <output aria-label="Zoom">{{ Math.round(camera.scale * 100) }}%</output>
        <button
          type="button"
          aria-label="Zoom in"
          title="Zoom in"
          :disabled="!layout?.tables.length"
          @click="zoom(1.25, undefined, true)"
        >
          +
        </button>
        <button
          type="button"
          aria-label="Fit diagram"
          :disabled="!layout?.tables.length"
          @click="fit(true)"
        >
          Fit
        </button>
        <button
          type="button"
          aria-label="Refresh diagram"
          title="Refresh diagram"
          :disabled="!authorized || busy"
          @click="load(true)"
        >
          ↻
        </button>
      </div>
      <div class="diagram-export">
        <select
          v-model="format"
          aria-label="Diagram export format"
          :disabled="exporting"
        >
          <option value="png">PNG</option>
          <option value="svg">SVG</option>
          <option value="mmd">Mermaid</option>
          <option value="puml">PlantUML</option>
        </select>
        <button
          type="button"
          :disabled="!layout?.tables.length || exporting"
          @click="download"
        >
          {{ exporting ? "Exporting…" : "Export" }}
        </button>
      </div>
    </header>

    <p v-if="error" class="diagram-notice" role="alert">{{ error }}</p>
    <p v-else-if="graph?.partial" class="diagram-notice" role="status">
      Some tables, columns or relationships could not be loaded.
    </p>
    <p
      v-if="exportMessage"
      class="diagram-notice"
      :role="exportFailed ? 'alert' : 'status'"
    >
      {{ exportMessage }}
    </p>
    <div
      ref="viewport"
      class="diagram-viewport"
      :class="{ dragging }"
      tabindex="0"
      aria-label="Diagram canvas"
      @wheel.prevent="wheel"
      @keydown="canvasKey"
      @pointerdown="startPan"
      @pointermove="pan"
      @pointerup="endPan"
      @pointercancel="endPan"
      @lostpointercapture="endPan"
    >
      <div v-if="!authorized" class="diagram-empty" role="status">
        The diagram's connection was changed or is unavailable.
      </div>
      <div v-else-if="busy && !graph" class="diagram-empty" role="status">
        Loading diagram…
      </div>
      <div
        v-else-if="!error && graph && !graph.tables.length"
        class="diagram-empty"
        role="status"
      >
        No tables in this schema.
      </div>
      <svg
        v-if="layout && layout.tables.length"
        ref="picture"
        class="diagram-picture"
        aria-label="Tables and foreign keys"
        font-family="system-ui, sans-serif"
      >
        <defs>
          <marker
            :id="arrow"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="7"
            markerHeight="7"
            orient="auto"
          >
            <path
              d="M 1 1 L 7 4 L 1 7"
              stroke="var(--muted)"
              stroke-width="1.4"
              fill="none"
            />
          </marker>
          <marker
            :id="selectedArrow"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="7"
            markerHeight="7"
            orient="auto"
          >
            <path
              d="M 1 1 L 7 4 L 1 7"
              stroke="var(--accent)"
              stroke-width="1.4"
              fill="none"
            />
          </marker>
        </defs>
        <g :transform="transform" data-viewport>
          <rect
            data-export-background
            :width="layout.width"
            :height="layout.height"
            fill="var(--editor)"
          />
          <g fill="none" stroke-linecap="round" stroke-linejoin="round">
            <path
              v-for="{ relationship, path } in layout.relationships"
              :key="relationship.id"
              :d="path"
              stroke="var(--muted)"
              stroke-width="1.5"
              :marker-end="`url(#${arrow})`"
            >
              <title>
                {{ relationship.name }} · {{ relationshipLabel(relationship) }}
              </title>
            </path>
            <g data-interaction>
              <template
                v-for="{ relationship, path } in layout.relationships"
                :key="relationship.id"
              >
                <path
                  v-if="activeLinks.has(relationship.id)"
                  :d="path"
                  stroke="var(--accent)"
                  stroke-width="2.4"
                  :marker-end="`url(#${selectedArrow})`"
                />
                <path
                  :d="path"
                  stroke="transparent"
                  stroke-width="14"
                  class="diagram-edge"
                  data-selectable
                  @click.stop="toggleLink(relationship, true)"
                >
                  <title>
                    {{ relationship.name }} ·
                    {{ relationshipLabel(relationship) }}
                  </title>
                </path>
              </template>
            </g>
          </g>
          <g
            v-for="{ table, x, y, height } in layout.tables"
            :key="table.id"
            :transform="`translate(${x} ${y})`"
            tabindex="0"
            role="button"
            :aria-label="qualifiedTable(table)"
            :aria-pressed="tableId === table.id"
            class="diagram-table"
            data-selectable
            @click.stop="selectTable(table.id)"
            @keydown.enter.stop.prevent="selectTable(table.id)"
            @keydown.space.stop.prevent="selectTable(table.id)"
          >
            <title>{{ qualifiedTable(table) }}</title>
            <rect
              :width="CARD_WIDTH"
              :height="height"
              rx="7"
              fill="var(--surface)"
              stroke="var(--control-border)"
            />
            <rect
              data-interaction
              class="diagram-table-outline"
              :width="CARD_WIDTH"
              :height="height"
              rx="7"
              fill="none"
              stroke="var(--accent)"
              stroke-width="2"
            />
            <line
              x1="0"
              :x2="CARD_WIDTH"
              :y1="HEADER_HEIGHT"
              :y2="HEADER_HEIGHT"
              stroke="var(--border)"
            />
            <svg
              x="12"
              y="0"
              :width="CARD_WIDTH - 24"
              :height="HEADER_HEIGHT"
              overflow="hidden"
            >
              <text x="0" y="18" fill="var(--muted)" font-size="11">
                {{ table.namespace }}
              </text>
              <text
                x="0"
                y="38"
                fill="var(--text)"
                font-size="14"
                font-weight="650"
              >
                {{ table.name }}
              </text>
            </svg>
            <text
              v-if="!table.columns.length"
              x="12"
              :y="HEADER_HEIGHT + 17"
              fill="var(--muted)"
              font-size="12"
            >
              {{ table.unavailable ? "Columns unavailable" : "No columns" }}
            </text>
            <g
              v-for="(column, index) in table.columns"
              :key="column.name"
              :transform="`translate(0 ${HEADER_HEIGHT + ROW_HEIGHT * index})`"
            >
              <title>
                {{ column.name }} · {{ column.type
                }}{{ column.keys.length ? ` · ${column.keys.join(", ")}` : "" }}
              </title>
              <rect
                v-if="highlighted.get(table.id)?.has(column.name)"
                data-interaction
                x="1"
                :width="CARD_WIDTH - 2"
                :height="ROW_HEIGHT"
                fill="var(--accent)"
                opacity=".18"
              />
              <text
                x="12"
                y="15"
                fill="var(--accent)"
                font-family="monospace"
                font-size="9.5"
                font-weight="700"
              >
                {{ column.keys.join(" ") }}
              </text>
              <svg
                x="66"
                y="0"
                width="121"
                :height="ROW_HEIGHT"
                overflow="hidden"
              >
                <text x="0" y="15" fill="var(--text)" font-size="12">
                  {{ column.name }}
                </text>
              </svg>
              <svg
                x="194"
                y="0"
                width="106"
                :height="ROW_HEIGHT"
                overflow="hidden"
              >
                <text
                  x="0"
                  y="15"
                  fill="var(--muted)"
                  font-family="monospace"
                  font-size="10"
                >
                  {{ column.type }}
                </text>
              </svg>
            </g>
          </g>
        </g>
      </svg>
      <aside
        v-if="selected || selectedLink"
        class="diagram-details"
        aria-label="Diagram selection"
        @pointerdown.stop
        @wheel.stop
      >
        <header>
          <strong>{{
            selected ? qualifiedTable(selected) : "Foreign key"
          }}</strong>
          <button
            type="button"
            aria-label="Clear diagram selection"
            @click="clearSelection"
          >
            ×
          </button>
        </header>
        <button
          v-if="canJoin && visibleLinks.length"
          class="secondary-button"
          @click="joining = true"
        >
          Generate JOIN
        </button>
        <ul v-if="selected?.keys.length" class="diagram-keys">
          <li v-for="key in selected.keys" :key="key.name">
            <strong
              >{{ key.kind === "primary" ? "PK" : "UK" }} ·
              {{ key.name }}</strong
            >
            <small>{{ key.columns.join(", ") }}</small>
          </li>
        </ul>
        <p v-else-if="primaryColumns.length">
          Primary key columns · {{ primaryColumns.join(", ") }}
        </p>
        <ul v-if="visibleLinks.length" class="diagram-links">
          <li v-for="link in visibleLinks" :key="link.id">
            <button
              type="button"
              :aria-pressed="relationshipId === link.id"
              @click="toggleLink(link)"
            >
              <strong>{{ link.name }}</strong>
              <small
                >{{ tableLabel(link.source) }} →
                {{ tableLabel(link.target) }}</small
              >
              <small v-for="(pair, index) in link.pairs" :key="index"
                >{{ pair.source }} → {{ pair.target }}</small
              >
            </button>
          </li>
        </ul>
        <p v-else-if="!selected?.keys.length && !primaryColumns.length">
          No keys or relationships.
        </p>
      </aside>
    </div>
    <JoinBuilder
      v-if="joining && canJoin && graph && profile"
      :profile="profile"
      :root="tableId"
      :graph="graph"
      @cancel="joining = false"
      @draft="openJoinDraft"
    />
  </section>
</template>

<style scoped src="../styles/diagram.css"></style>
