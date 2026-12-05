<script setup lang="ts">
import { computed, ref, watch, nextTick } from "vue";
import { useMenu } from "./useMenu";

/**
 * The database a tab runs in, and the others of its server it could run in
 * instead — the schema switcher of DataGrip's console toolbar. A menu rather
 * than a native select: the list is read from the server only when it is
 * opened, and a native popup already on screen does not take options that
 * arrive after it.
 */
const props = defineProps<{
  current: string;
  /**
   * Where the open session actually is, when a `USE` may have moved it:
   * shown instead of `current`, which stays what a new session opens in.
   * Null when the server could not confirm it; undefined when not known to
   * differ.
   */
  confirmed?: string | null;
  databases: string[];
  loading: boolean;
  error?: string;
  disabled: boolean;
  /** Why the database cannot be changed, when it cannot. */
  lock?: string;
}>();
const emit = defineEmits<{
  /** The menu is opening: read the list now. */
  load: [];
  choose: [name: string];
}>();

const shown = computed(() => props.confirmed ?? props.current);
const note = computed(() =>
  props.confirmed === null
    ? `This session's current database could not be confirmed after USE. A new session opens in ${props.current}.`
    : props.confirmed !== undefined && props.confirmed !== props.current
      ? `This session moved to ${props.confirmed} with USE. A new session opens in ${props.current}.`
      : "",
);

const trigger = ref<HTMLButtonElement | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);
const search = ref("");
const matching = computed(() => {
  const term = search.value.trim().toLowerCase();
  return props.databases.filter((name) => name.toLowerCase().includes(term));
});
const { root, menu, open, move, openMenu, closeMenu, onFocusOut } = useMenu(
  () => trigger.value,
);
void root;

async function show(focusSearch = false) {
  if (props.disabled || props.lock) return;
  if (!open.value) {
    search.value = "";
    emit("load");
    await openMenu(false);
  }
  if (focusSearch) searchInput.value?.focus();
}

function arrow(step: number) {
  if (open.value) move(step);
  else void show();
}
watch(
  [open, () => props.loading, () => props.databases],
  async () => {
    if (!open.value || props.loading) return;
    await nextTick();
    if (
      document.activeElement === trigger.value ||
      document.activeElement === document.body
    )
      (
        menu.value?.querySelector<HTMLElement>('[aria-current="true"]') ??
        menu.value?.querySelector<HTMLElement>("[role=menuitem]")
      )?.focus();
  },
  { flush: "post" },
);
function choose(name: string) {
  closeMenu();
  if (name !== shown.value || props.confirmed === null) emit("choose", name);
}
function retry() {
  searchInput.value?.focus();
  emit("load");
}
defineExpose({ openSearch: () => show(true) });
</script>

<template>
  <div
    ref="root"
    class="database-menu"
    @keydown.esc.prevent="closeMenu()"
    @keydown.down.prevent="arrow(1)"
    @keydown.up.prevent="arrow(-1)"
    @focusout="onFocusOut"
  >
    <button
      ref="trigger"
      class="toolbar-button database-trigger"
      :aria-label="`Query database: ${shown || 'No database selected'}`"
      aria-haspopup="menu"
      :aria-expanded="open"
      :title="lock || note || 'Database this tab runs in'"
      :disabled="disabled || !!lock"
      @click="open ? closeMenu() : show(true)"
    >
      <span class="menu-label"
        >{{ shown }}<template v-if="confirmed === null"> ?</template></span
      ><span class="menu-arrow" aria-hidden="true">▾</span>
    </button>
    <div v-if="open" ref="menu" class="menu" role="menu" aria-label="Databases">
      <input
        ref="searchInput"
        v-model="search"
        class="toolbar-menu-search"
        type="search"
        aria-label="Search databases"
        placeholder="Search databases…"
        autocapitalize="off"
        spellcheck="false"
        @keydown.enter.prevent="move(1)"
      />
      <button
        v-for="name in matching"
        :key="name"
        role="menuitem"
        class="menu-item"
        :aria-current="(confirmed !== null && name === shown) || undefined"
        @click="choose(name)"
      >
        <span class="tree-icon menu-glyph" aria-hidden="true">{{
          confirmed !== null && name === shown ? "✓" : ""
        }}</span>
        <span class="menu-label">{{ name }}</span>
      </button>
      <p v-if="loading" class="database-menu-note" role="status">
        Loading databases…
      </p>
      <div v-else-if="error" class="database-menu-note database-list-error">
        <span role="alert">{{ error }}</span>
        <button type="button" class="secondary-button" @click="retry">
          Retry
        </button>
      </div>
      <p v-else-if="!matching.length" class="database-menu-note" role="status">
        No databases match.
      </p>
    </div>
  </div>
</template>
