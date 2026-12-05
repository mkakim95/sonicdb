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
import { rankCommands } from "../editor/commandSearch";
import { useModalDialog } from "../platform/useModalDialog";

const props = defineProps<{ commands: PaletteCommand[] }>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const modal = useModalDialog(dialog);
const input = useTemplateRef<HTMLInputElement>("search");
const query = ref("");
const index = ref(0);
const help = ref(false);
const showing = ref(false);
const mac = macKeyboard();
const filtered = computed(() =>
  showing.value ? rankCommands(props.commands, query.value) : [],
);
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
  query.value = "";
  help.value = false;
  index.value = 0;
  modal.open();
  showing.value = true;
  input.value?.focus();
}

function close() {
  showing.value = false;
  modal.close();
  query.value = "";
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
    choose(filtered.value[index.value]?.command);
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
    class="modal-dialog palette-dialog command-palette-dialog"
    aria-label="Command palette"
    @cancel.prevent="close"
    @click.self="modal.onBackdrop($event, close)"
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
        <template
          v-for="({ command, label, group, detail }, i) in filtered"
          :key="command.label"
        >
          <li
            v-if="
              command.group &&
              (i === 0 || command.group !== filtered[i - 1]?.command.group)
            "
            role="presentation"
            class="palette-group"
          >
            <template v-for="(part, j) in group" :key="j"
              ><mark v-if="part.highlighted" class="search-match">{{
                part.text
              }}</mark
              ><template v-else>{{ part.text }}</template></template
            >
          </li>
          <li
            :aria-current="command.current || undefined"
            :id="`palette-command-${i}`"
            :aria-label="
              [
                command.label,
                command.detail,
                command.keys && keys(command.keys),
              ]
                .filter(Boolean)
                .join(' ')
            "
            role="option"
            :aria-selected="i === index"
            @pointermove="index = i"
            @mousedown.prevent
            @click="choose(command)"
          >
            <span
              >{{ command.current ? "✓ " : ""
              }}<span
                ><template v-for="(part, j) in label" :key="j"
                  ><mark v-if="part.highlighted" class="search-match">{{
                    part.text
                  }}</mark
                  ><template v-else>{{ part.text }}</template></template
                ></span
              ><small v-if="command.detail"
                ><template v-for="(part, j) in detail" :key="j"
                  ><mark v-if="part.highlighted" class="search-match">{{
                    part.text
                  }}</mark
                  ><template v-else>{{ part.text }}</template></template
                ></small
              ></span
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
