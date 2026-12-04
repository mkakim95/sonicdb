<script setup lang="ts">
import { computed } from "vue";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { dialectFor } from "../editor/sqlDialects";
import type { Engine } from "../connections/types";
const props = defineProps<{ sql: string; engine?: Engine }>();
const tokens = computed(() => {
  const sql = props.sql;
  const head = sql.slice(0, 8192);
  const result: { text: string; style: string }[] = [];
  let last = 0;
  highlightTree(
    dialectFor(props.engine ?? "postgresql").language.parser.parse(head),
    classHighlighter,
    (from, to, style) => {
      if (from > last) result.push({ text: sql.slice(last, from), style: "" });
      result.push({ text: sql.slice(from, to), style });
      last = to;
    },
  );
  if (last < sql.length) result.push({ text: sql.slice(last), style: "" });
  return result;
});
</script>
<template>
  <pre
    class="sql-preview"
  ><template v-for="(token,index) in tokens" :key="index"><span :class="token.style">{{token.text}}</span></template></pre>
</template>
<style>
.sql-preview .tok-keyword,
.sql-preview .tok-typeName {
  color: var(--syntax-keyword);
}
.sql-preview .tok-string {
  color: var(--syntax-string);
}
.sql-preview .tok-number,
.sql-preview .tok-bool,
.sql-preview .tok-null {
  color: var(--syntax-number);
}
.sql-preview .tok-comment {
  color: var(--muted);
  font-style: italic;
}
</style>
