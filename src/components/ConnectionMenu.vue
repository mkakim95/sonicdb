<script setup lang="ts">
import { computed, ref } from "vue";
import { useMenu } from "./useMenu";
import { useConnectionColors } from "../connections/colors";
import type { ConnectionProfile } from "../connections/types";
const props = defineProps<{
  profiles: ConnectionProfile[];
  current: string;
  disabled: boolean;
}>();
const emit = defineEmits<{ choose: [id: string] }>();
const trigger = ref<HTMLElement | null>(null);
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
    @keydown.down.stop.prevent="open ? move(1) : openMenu()"
    @keydown.up.stop.prevent="open ? move(-1) : openMenu()"
  >
    <button
      ref="trigger"
      class="database-trigger connection-trigger"
      aria-label="Query connection"
      :title="currentName"
      :aria-description="currentName"
      aria-haspopup="menu"
      :aria-expanded="open"
      :value="current"
      :disabled="disabled"
      @click="open ? closeMenu() : openMenu()"
    >
      <span
        v-if="colorOf(current)"
        class="menu-swatch"
        :style="{ background: colorOf(current) }"
        aria-hidden="true"
      ></span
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
      <button
        class="menu-item"
        role="menuitemradio"
        data-profile-id=""
        :aria-checked="!current"
        @click="choose('')"
      >
        No connection
      </button>
      <button
        v-for="profile in profiles"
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
    </div>
  </div>
</template>
