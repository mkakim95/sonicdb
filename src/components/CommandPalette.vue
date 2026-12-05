<script lang="ts">
export interface PaletteCommand {
  label: string;
  group?: string;
  current?: boolean;
  keywords?: string;
  detail?: string;
  keys?: string;
  run: () => void;
}
</script>

<script setup lang="ts">
import { shortcuts, keys, macKeyboard } from "../platform/shortcutLabels";
import { computed, nextTick, ref, useTemplateRef, watch } from "vue";

const props = defineProps<{ commands: PaletteCommand[] }>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const input = useTemplateRef<HTMLInputElement>("search");
const query = ref("");
const index = ref(0);
const help = ref(false);
let opener: HTMLElement | null = null;
const mac = macKeyboard();
const filtered = computed(() => {
  const terms = query.value.toLocaleLowerCase().trim().split(/\s+/);
  return props.commands.filter((command) => {
    const text = [command.label, command.keywords, command.detail]
      .join(" ")
      .toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  });
});
watch(filtered, () => {
  index.value = 0;
});

function open() {
  if (
    !dialog.value ||
    dialog.value.open ||
    document.querySelector("dialog[open]")
  )
    return;
  opener = document.activeElement as HTMLElement | null;
  query.value = "";
  help.value = false;
  index.value = 0;
  dialog.value.showModal();
  input.value?.focus();
}

function close() {
  dialog.value?.close();
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  opener = null;
}

function choose(command: PaletteCommand | undefined) {
  if (!command) return;
  close();
  command.run();
}

async function toggleHelp() {
  help.value = !help.value;
  await nextTick();
  if (help.value)
    dialog.value?.querySelector<HTMLElement>(".palette-shortcuts")?.focus();
  else input.value?.focus();
}

function move(event: KeyboardEvent) {
  if (event.isComposing) return;
  const primary = mac ? event.metaKey : event.ctrlKey;
  if (
    primary &&
    (event.code === "KeyK" || (event.shiftKey && event.code === "KeyP"))
  ) {
    event.preventDefault();
    close();
    return;
  }
  if (help.value || event.target !== input.value || !filtered.value.length)
    return;
  if (event.key === "Enter") {
    event.preventDefault();
    choose(filtered.value[index.value]);
    return;
  }
  const delta =
    event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (!delta) return;
  event.preventDefault();
  const count = filtered.value.length;
  index.value = (index.value + delta + count) % count;
  dialog.value
    ?.querySelector(`#palette-command-${index.value}`)
    ?.scrollIntoView({ block: "nearest" });
}

defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="discard-dialog palette-dialog command-palette-dialog"
    aria-label="Command palette"
    @cancel.prevent="close"
    @click.self="close"
    @keydown="move"
  >
    <div class="palette-heading">
      <h2>{{ help ? "Keyboard shortcuts" : "Command palette" }}</h2>
      <button type="button" class="secondary-button" @click="toggleHelp">
        {{ help ? "Back to commands" : "Keyboard shortcuts" }}
      </button>
    </div>
    <template v-if="!help">
      <input
        ref="search"
        v-model="query"
        aria-label="Search commands"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded="true"
        aria-controls="palette-commands"
        :aria-activedescendant="
          filtered.length ? `palette-command-${index}` : undefined
        "
        placeholder="Search commands…"
        autocomplete="off"
      />
      <ul
        id="palette-commands"
        class="palette-list"
        role="listbox"
        aria-label="Commands"
      >
        <template v-for="(command, i) in filtered" :key="command.label">
          <li
            v-if="i === 0 || command.group !== filtered[i - 1]?.group"
            role="presentation"
            class="palette-group"
          >
            {{ command.group }}
          </li>
          <li
            :aria-current="command.current || undefined"
            :id="`palette-command-${i}`"
            role="option"
            :aria-selected="i === index"
            @pointermove="index = i"
            @mousedown.prevent
            @click="choose(command)"
          >
            <span
              >{{ command.current ? "✓ " : "" }}{{ command.label
              }}<small v-if="command.detail">{{ command.detail }}</small></span
            >
            <kbd v-if="command.keys">{{ keys(command.keys) }}</kbd>
          </li>
        </template>
      </ul>
      <p v-if="!filtered.length" class="settings-note" role="status">
        No matching commands.
      </p>
    </template>
    <dl v-else class="palette-shortcuts" tabindex="-1">
      <div v-for="[label, key] in shortcuts" :key="label">
        <dt>{{ label }}</dt>
        <dd>
          <kbd>{{ keys(key) }}</kbd>
        </dd>
      </div>
    </dl>
  </dialog>
</template>
