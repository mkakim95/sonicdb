<script setup lang="ts">
import { computed, useTemplateRef, watch } from "vue";
import type { ExplainGraphNode } from "../queries/explainPlanGraph";
import ExplainPlanBranches from "./ExplainPlanBranches.vue";

const props = defineProps<{
  defaultView: "Tree" | "Text";
  getGraphNodes: () => ExplainGraphNode[];
}>();

const showGraph = defineModel<boolean>("showGraph", { required: true });
const nodes = computed(() => props.getGraphNodes());
const viewport = useTemplateRef("viewport");

watch(viewport, (element) => {
  if (element)
    element.scrollLeft = (element.scrollWidth - element.clientWidth) / 2;
});
</script>

<template>
  <div class="explain-plan-view">
    <div class="inspector-view-switch" role="group" aria-label="Plan view">
      <button :aria-pressed="!showGraph" @click="showGraph = false">
        {{ defaultView }}
      </button>
      <button :aria-pressed="showGraph" @click="showGraph = true">Graph</button>
    </div>
    <template v-if="showGraph">
      <div
        v-if="nodes.length"
        ref="viewport"
        class="explain-plan-graph"
        role="region"
        aria-label="Execution plan graph"
        tabindex="0"
      >
        <ExplainPlanBranches :nodes="nodes" />
      </div>
      <p v-else class="analysis-note">Graph unavailable for this plan.</p>
    </template>
  </div>
</template>

<style scoped>
.explain-plan-view {
  margin-block-start: 10px;
}
.explain-plan-graph {
  --explain-node-width: 248px;
  max-block-size: min(48vh, 32rem);
  margin-block-start: 10px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--panel);
}
.explain-plan-graph > .explain-plan-branches {
  box-sizing: border-box;
  min-inline-size: 100%;
  padding: 16px 6px;
}
</style>
