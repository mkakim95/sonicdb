import { computed, shallowRef, triggerRef } from "vue";
import type { EditorState } from "@codemirror/state";
import { Workspace, type SqlTab } from "./workspace";

export interface TabSummary {
  id: string;
  title: string;
  hasText: boolean;
}

/** The model and CodeMirror states stay raw; every model edit notifies Vue here. */
export function useWorkspace(createState: (doc?: string) => EditorState) {
  const model = shallowRef(new Workspace(createState));
  const tabs = computed<TabSummary[]>(() =>
    model.value.tabs.map((tab) => ({
      id: tab.id,
      title: tab.title,
      hasText: tab.state.doc.length > 0,
    })),
  );
  // A fresh shallow snapshot also invalidates derived values when the same
  // tab receives a new EditorState. The EditorState itself is never proxied.
  const activeTab = computed(() => ({ ...model.value.active }));
  const activeId = computed(() => activeTab.value.id);
  const hasText = computed(() => model.value.hasText);
  const cursor = computed(() => {
    const state = activeTab.value.state;
    const pos = state.selection.main.head;
    const line = state.doc.lineAt(pos);
    return `Ln ${line.number}, Col ${pos - line.from + 1}`;
  });

  function mutate<T>(action: (workspace: Workspace) => T): T {
    const result = action(model.value);
    triggerRef(model);
    return result;
  }

  return {
    tabs,
    activeTab,
    activeId,
    hasText,
    cursor,
    add: (doc?: string, title?: string) =>
      mutate((workspace) => workspace.add(doc, title)),
    activate: (id: string) => mutate((workspace) => workspace.activate(id)),
    close: (id: string, discard = false) =>
      mutate((workspace) => workspace.close(id, discard)),
    getState: (id: string) =>
      model.value.tabs.find((tab) => tab.id === id)?.state,
    setText: (id: string, text: string) =>
      mutate((workspace) => {
        const tab = workspace.tabs.find((tab) => tab.id === id);
        if (!tab || tab.state.doc.toString() === text) return;
        tab.state = tab.state.update({
          changes: { from: 0, to: tab.state.doc.length, insert: text },
          selection: { anchor: text.length },
        }).state;
      }),
    update: (state: EditorState) =>
      mutate((workspace) => workspace.update(state)),
    // Scroll is read only when switching editors, not rendered by Vue.
    saveScroll: (scroll: SqlTab["scroll"]) => {
      model.value.active.scroll = scroll;
    },
  };
}
