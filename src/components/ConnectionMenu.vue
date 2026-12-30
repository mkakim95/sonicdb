<script setup lang="ts">
import { isProduction } from "../connections/production";
import { computed, ref } from "vue";
import { useMenu } from "./useMenu";
import { useConnectionColors } from "../connections/colors";
import type { ConnectionProfile } from "../connections/types";
const props = defineProps<{
  profiles: ConnectionProfile[];
  canNewConsole?: boolean;
  current: string;
  disabled: boolean;
}>();
const emit = defineEmits<{ newConsole: []; choose: [id: string] }>();
const trigger = ref<HTMLElement | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);
const search = ref("");
const { root, menu, open, move, openMenu, closeMenu, onFocusOut, onEscape } =
  useMenu(() => trigger.value);
void root;
void menu;
const { colorOf } = useConnectionColors();
const currentProfile = computed(() =>
  props.profiles.find((p) => p.id === props.current),
);
const currentName = computed(
  () =>
    currentProfile.value?.name ||
    (props.current ? "Removed profile" : "Select connection"),
);
const term = computed(() => search.value.trim().toLowerCase());
const matching = computed(() =>
  props.profiles.filter(({ name }) => name.toLowerCase().includes(term.value)),
);
const showUnbound = computed(() => "no connection".includes(term.value));

async function showMenu(focusSearch = false) {
  if (props.disabled) return;
  search.value = "";
  await openMenu(!focusSearch);
  if (focusSearch) searchInput.value?.focus();
}
function choose(id: string) {
  closeMenu();
  emit("choose", id);
}
</script>
<template>
  <div
    ref="root"
    class="database-menu connection-menu"
    @focusout="onFocusOut"
    @keydown.esc.stop.prevent="onEscape()"
    @keydown.down.stop.prevent="open ? move(1) : showMenu()"
    @keydown.up.stop.prevent="open ? move(-1) : showMenu()"
  >
    <button
      ref="trigger"
      class="toolbar-button database-trigger connection-trigger"
      :aria-label="`Query connection: ${currentName}${isProduction(current) ? ' · Production' : ''}`"
      :title="currentName"
      aria-haspopup="menu"
      :aria-expanded="open"
      :value="current"
      :disabled="disabled"
      @click="open ? closeMenu() : showMenu(true)"
    >
      <span
        v-if="colorOf(current)"
        class="menu-swatch"
        :style="{ background: colorOf(current) }"
        aria-hidden="true"
      ></span
      ><span v-if="isProduction(current)" class="prod-badge">PROD</span
      ><span class="connection-menu-name">{{ currentName }}</span
      ><span aria-hidden="true">▾</span>
    </button>
    <div
      v-if="open"
      ref="menu"
      class="menu"
      role="menu"
      aria-label="Query connections"
    >
      <input
        ref="searchInput"
        v-model="search"
        class="toolbar-menu-search"
        type="search"
        aria-label="Search connections"
        placeholder="Search connections…"
        autocapitalize="off"
        spellcheck="false"
        @keydown.enter.prevent="move(1)"
      />
      <button
        v-if="showUnbound"
        class="menu-item"
        role="menuitemradio"
        data-profile-id=""
        :aria-checked="!current"
        @click="choose('')"
      >
        No connection
      </button>
      <button
        v-for="profile in matching"
        :key="profile.id"
        class="menu-item"
        role="menuitemradio"
        :data-profile-id="profile.id"
        :aria-checked="current === profile.id"
        :title="profile.name"
        @click="choose(profile.id)"
      >
        <span
          class="menu-swatch"
          :style="{ background: colorOf(profile.id) || undefined }"
          aria-hidden="true"
        ></span
        ><span v-if="isProduction(profile.id)" class="prod-badge">PROD</span
        ><span class="connection-menu-name">{{ profile.name }}</span
        ><abbr
          v-if="profile.readOnly"
          title="Read-only connection"
          class="read-only-badge"
          >RO</abbr
        ><small class="menu-hint">{{
          profile.engine === "postgresql"
            ? "PostgreSQL"
            : profile.engine === "clickhouse"
              ? "ClickHouse"
              : "Redshift"
        }}</small>
      </button>
      <button
        v-if="canNewConsole && !term"
        class="menu-item"
        role="menuitem"
        @click="
          closeMenu(false);
          emit('newConsole');
        "
      >
        New console on current connection
      </button>
      <p
        v-if="!showUnbound && !matching.length"
        class="database-menu-note"
        role="status"
      >
        No connections match.
      </p>
    </div>
  </div>
</template>
