# The schema tree's render bound — 2026-09-15

Reference: MacBookPro18,2, Apple M1 Max, 32 GiB RAM, macOS 15.3.2 (24D81). WebKit through Playwright 1.63.0 against the Vite dev server, metadata IPC mocked at the native boundary. [Machine-readable evidence](2026-09-15-m2-tree-render-bound.json).

This is the UI-side measurement the [large-schema benchmark](2026-09-14-m2-metadata.md) explicitly does not make: that one shows a catalog *read* is bounded by the 1,000-child cap, and says in as many words that it measures no paint. A review then pointed out that the cap bounds one listing while the tree draws the sum of every listing a user has opened, so the numbers below are about the DOM, not the server.

## What was exercised

Ten tables of a thousand columns in one namespace — 10,011 rows if every branch is drawn. Each step expands one node by clicking it and waits for the row count to settle across animation frames; five rounds, each on a fresh page.

`elements` counts every element inside the tree container, which is roughly four per row: the row button, its twisty, its name and its detail.

## Expanding one table after another, five rounds

| Step | Before p50 / max ms | Before rows / elements | After p50 / max ms | After rows / elements |
|---|---:|---:|---:|---:|
| namespace | 28 / 40 | 11 / 33 | 27 / 33 | 11 / 33 |
| table 1 | 55 / 59 | 1,011 / 4,033 | 57 / 59 | 1,011 / 4,033 |
| table 2 | 69 / 78 | 2,011 / 8,033 | 71 / 81 | 2,000 / 7,998 |
| table 3 | 77 / 88 | 3,011 / 12,033 | not drawn | — |
| table 4 | 87 / 99 | 4,011 / 16,033 | not drawn | — |
| table 5 | 92 / 106 | 5,011 / 20,033 | not drawn | — |
| table 6 | 104 / 123 | 6,011 / 24,033 | not drawn | — |
| table 7 | 121 / 131 | 7,011 / 28,033 | not drawn | — |
| table 8 | 120 / 130 | 8,011 / 32,033 | not drawn | — |
| table 9 | 147 / 157 | 9,011 / 36,033 | not drawn | — |
| table 10 | 158 / 168 | 10,011 / 40,033 | not drawn | — |
| **whole sequence** | **1,000–1,121 ms** | | **145–161 ms** | |

Before the bound, each expansion costs more than the one before it — 55 ms at a thousand rows, 158 ms at ten thousand — because every open branch is in the document and the whole list is re-rendered. The growth is linear in rows and has no end: nothing in the product stopped a user from opening more.

After it, the drawn rows stop at 2,000 and so does the cost. The rows past the bound are named by a marker row rather than silently missing, and the tables below it are no longer drawn, so they cannot be clicked open — collapsing a branch, or searching, is how a user reaches them. That is the trade the bound makes, and it is the same contract the per-listing cap already states one level down.

## What the numbers mean, and what they do not

- They are **dev-server timings in WebKit with mocked IPC**. No server, no cache, no tunnel: the point is the cost of drawing rows, so everything upstream of the DOM was removed on purpose.
- They are not a native measurement. The packaged application runs on WKWebView, which has [already been shown to differ](../tasks/M2.md#m23-defect-fix--the-history-lists-flex-basis-2026-09-15) from the WebKit Playwright ships. The bound is structural — a slice of an array — so it holds on any engine, but these millisecond figures do not transfer.
- **2,000 is not a threshold anything freezes past.** Ten thousand rows drew in 158 ms here, which is slow, not frozen. The bound exists because the growth had no limit, not because a limit was reached.
- The bound is a **render bound, not virtualization**. A virtualized tree would draw only what fits on screen and let a user scroll through all ten thousand rows; this one draws 2,000 and asks the user to collapse or search for the rest. Virtualization stays the better answer if real usage hits the bound — it is recorded as such rather than silently done.

## Reproducing

The behaviour is pinned by two WebKit tests in `tests/ui/schema-explorer.spec.ts` — `the tree draws a bounded number of rows however much is expanded` and `a revealed search hit is drawn even when it lies past the render bound` — which run with `npm run test:ui`. Both fail if `MAX_ROWS` in `src/metadata/types.ts` is raised out of the way, which is how the numbers above were taken for the "before" column.
