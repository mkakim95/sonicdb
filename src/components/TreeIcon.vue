<script setup lang="ts">
import type { Engine } from "../connections/types";

/**
 * The sidebar's iconography, drawn rather than loaded: DataGrip's Database
 * Explorer marks a data source by its engine and a group by a folder, which
 * is what tells two PostgreSQL connections apart from a ClickHouse one at a
 * glance. Inline SVG keeps them on the same paint as the row — no request, no
 * flash before the tree draws, and `currentColor` where the mark is not a
 * brand colour.
 *
 * Both engine marks carry their project's own colours, so they stay legible
 * on the selected row's blue and on the sidebar's near-black alike, and each
 * is a single path with its holes cut by `evenodd` rather than painted over
 * in a background colour a selected row would not match.
 */
defineProps<{ kind: Engine | "folder" | "source"; label?: string }>();
</script>

<template>
  <svg
    v-if="kind === 'postgresql'"
    class="tree-icon"
    viewBox="0 0 14 14"
    :role="label ? 'img' : 'presentation'"
    :aria-label="label"
    :aria-hidden="label ? undefined : 'true'"
  >
    <!-- Slonik's head: two ears, two eyes and the trunk. The eyes and the
         creases behind the ears are holes, so the row's own colour shows
         through them instead of a fill that only matches an unselected row. -->
    <path
      fill="#5090bf"
      fill-rule="evenodd"
      d="M5.85 1.15C5.1 .5 4.1 .25 3.1 .4C1.5 .65 .35 2.1 .35 4.15C.35 6.3 .85 8.1 1.85 9.3C2.35 9.9 3 10.2 3.65 10.15C4.35 10.08 4.9 9.65 5.2 8.95C5.7 9.4 6.3 9.55 6.95 9.45C6.9 10.75 7.1 11.95 7.45 12.75C7.65 13.25 8.1 13.6 8.65 13.6C9.2 13.6 9.65 13.25 9.85 12.75C10.25 11.75 10.5 10.5 10.6 9.2C10.85 9.42 11.15 9.58 11.45 9.65C11.9 10.05 12.5 10.2 13.05 10.05C13.4 9.97 13.6 9.63 13.52 9.29C13.44 8.95 13.1 8.74 12.75 8.82C12.45 8.89 12.2 8.8 12 8.57C12.9 7.85 13.4 6.7 13.55 5.15C13.65 4.15 13.65 3.3 13.65 2.8C13.65 1.35 12.7 .4 11.4 .4C10.3 .4 9.25 .95 8.5 1.85C7.8 1.2 6.8 .95 5.85 1.15ZM3.99 3.45Q3.29 5.9 3.59 8.35L4.21 8.35Q3.91 5.9 4.61 3.45ZM11.04 2.75Q11.66 5.1 11.39 7.45L12.01 7.45Q12.28 5.1 11.66 2.75ZM6.14 4.45Q6.12 5.35 6.29 6.25L6.91 6.25Q6.74 5.35 6.76 4.45ZM9.74 4.15Q9.79 5.05 9.64 5.95L10.26 5.95Q10.41 5.05 10.36 4.15Z"
    />
  </svg>
  <svg
    v-else-if="kind === 'clickhouse'"
    class="tree-icon"
    viewBox="0 0 14 14"
    :role="label ? 'img' : 'presentation'"
    :aria-label="label"
    :aria-hidden="label ? undefined : 'true'"
  >
    <!-- Four columns and the short fifth, the ClickHouse mark. -->
    <path
      fill="var(--clickhouse-mark)"
      d="M0 0h2v11H0zM3 0h2v14H3zM6 0h2v14H6zM9 0h2v14H9zM12 5h2v3h-2z"
    />
    <path fill="#ea3323" d="M0 11h2v3H0z" />
  </svg>
  <svg
    v-else-if="kind === 'redshift'"
    class="tree-icon"
    viewBox="0 0 14 14"
    :role="label ? 'img' : 'presentation'"
    :aria-label="label"
    :aria-hidden="label ? undefined : 'true'"
  >
    <path
      fill="#a171e8"
      d="M.8 2.4 4.7 1v12l-3.9-1.4zm4.8 1L9.3 2v10l-3.7-1.4zm4.6 1L13.2 3v8l-3-1.4z"
    />
  </svg>
  <svg
    v-else-if="kind === 'source'"
    class="tree-icon"
    viewBox="0 0 14 14"
    :role="label ? 'img' : 'presentation'"
    :aria-label="label"
    :aria-hidden="label ? undefined : 'true'"
    fill="none"
    stroke="currentColor"
    stroke-width="1.1"
  >
    <!-- A data source of no particular engine: the stack of platters the
         empty sidebar already draws for the same idea, at a row's size. -->
    <ellipse cx="7" cy="3.2" rx="5" ry="2.1" />
    <path
      d="M2 3.2v7.6c0 1.2 2.2 2.1 5 2.1s5-.9 5-2.1V3.2M2 7c0 1.2 2.2 2.1 5 2.1s5-.9 5-2.1"
    />
  </svg>
  <svg
    v-else
    class="tree-icon"
    viewBox="0 0 14 14"
    :role="label ? 'img' : 'presentation'"
    :aria-label="label"
    :aria-hidden="label ? undefined : 'true'"
  >
    <!-- An outline rather than a solid: a folder groups connections without
         claiming to be one, so it stays quieter than the engine marks. -->
    <path
      d="M.5 2.5A1 1 0 0 1 1.5 1.5h3.6a1 1 0 0 1 .7.3l1 1a1 1 0 0 0 .7.3h5A1 1 0 0 1 13.5 4.1v7.4a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z"
      fill="currentColor"
      fill-opacity="0.16"
      stroke="currentColor"
      stroke-width="1"
      stroke-linejoin="round"
    />
  </svg>
</template>
