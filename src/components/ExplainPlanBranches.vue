<script setup lang="ts">
import type { ExplainGraphNode } from "../queries/explainPlanGraph";

defineProps<{ nodes: ExplainGraphNode[] }>();
</script>

<template>
  <ul class="explain-plan-branches" role="list">
    <li v-for="(node, index) in nodes" :key="index" class="explain-plan-branch">
      <article class="explain-plan-node" :aria-label="node.label">
        <strong>{{ node.label }}</strong>
        <span v-if="node.badge" class="explain-plan-node-badge">
          {{ node.badge }}
        </span>
        <dl v-if="node.metrics?.length">
          <template v-for="[label, value] in node.metrics" :key="label">
            <dt>{{ label }}</dt>
            <dd>{{ value }}</dd>
          </template>
        </dl>
        <pre v-if="node.details?.length">{{ node.details.join("\n") }}</pre>
      </article>
      <ExplainPlanBranches v-if="node.children.length" :nodes="node.children" />
    </li>
  </ul>
</template>

<style scoped>
.explain-plan-branches {
  display: flex;
  justify-content: center;
  inline-size: max-content;
  margin: 0;
  padding: 0;
  list-style: none;
}
.explain-plan-branch {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  min-inline-size: calc(var(--explain-node-width) + 20px);
}
.explain-plan-node {
  box-sizing: border-box;
  inline-size: var(--explain-node-width);
  padding: 10px 12px;
  border: 1px solid var(--control-border);
  border-radius: 6px;
  background: var(--editor);
  overflow-wrap: anywhere;
}
.explain-plan-node strong {
  display: block;
  font-size: 13px;
}
.explain-plan-node-badge {
  display: inline-block;
  margin-block-start: 5px;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.explain-plan-node dl {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, max-content);
  gap: 3px 10px;
  margin: 8px 0 0;
  font-variant-numeric: tabular-nums;
}
.explain-plan-node dt {
  color: var(--secondary);
}
.explain-plan-node dd {
  margin: 0;
  text-align: end;
}
.explain-plan-node pre {
  margin: 8px 0 0;
  padding-block-start: 8px;
  border-block-start: 1px solid var(--border);
  color: var(--secondary);
  white-space: pre-wrap;
  font-size: 11px;
  line-height: 1.45;
}

/* The shared rail connects the parent's stem to each child's stem. */
.explain-plan-branch > .explain-plan-branches {
  position: relative;
  padding-block-start: 12px;
}
.explain-plan-branch > .explain-plan-branches > .explain-plan-branch {
  padding-block-start: 12px;
}
.explain-plan-branch > .explain-plan-branches::before,
.explain-plan-branch > .explain-plan-branches > .explain-plan-branch::after {
  position: absolute;
  inset-block-start: 0;
  inset-inline-start: 50%;
  block-size: 12px;
  border-inline-start: 1px solid var(--control-border);
  content: "";
}
.explain-plan-branch > .explain-plan-branches > .explain-plan-branch::before {
  position: absolute;
  inset-block-start: 0;
  inset-inline: 0;
  border-block-start: 1px solid var(--control-border);
  content: "";
}
.explain-plan-branch
  > .explain-plan-branches
  > .explain-plan-branch:first-child::before {
  inset-inline-start: 50%;
}
.explain-plan-branch
  > .explain-plan-branches
  > .explain-plan-branch:last-child::before {
  inset-inline-end: 50%;
}
</style>
