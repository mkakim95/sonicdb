# The schema tree draws only the rows in view — 2026-09-24

Reference: MacBookPro18,2, Apple M1 Max, 32 GiB RAM, macOS 15.3.2 (24D81). WebKit through Playwright 1.63.0 against the Vite dev server, metadata IPC mocked at the native boundary, 1200×800. [Machine-readable evidence](2026-09-24-tree-virtualization.json).

[The render bound](2026-09-15-m2-tree-render-bound.md) stopped the tree's cost from growing without end by drawing at most 2,000 rows and naming the rest, and recorded virtualization as the better answer. This is that answer. The explorer now draws the rows in the viewport plus 400 px either side, stands two spacers in for the rest, and measures each row it draws, so rows of different heights — a two-line connection, a wrapped marker, an error — scroll to where they are. The 2,000-row bound and its *more rows are open but not drawn* marker are gone: every open row is reachable by scrolling.

## What was exercised

The bound's own fixture: one namespace of ten tables, a thousand columns each. Each sample is a click or a scroll event dispatched in the page and timed until the DOM is patched and laid out. "Before" is `5ce4f0b`, extracted with `git archive` and served on its own port; "after" is this change. WebKit's `performance.now()` has 1 ms resolution.

| | Before p50 / p95 ms | After p50 / p95 ms |
|---|---:|---:|
| Rows in the document, 1,013 open | 1,013 | 40 |
| Rows in the document, 2,013 open | 2,001 (the bound) | 40 |
| Select a column, 1,013 open | 7 / 9 | 2 / 4 |
| Select a column, 2,013 open | 13 / 15 | 3 / 5 |
| Collapse a 1,000-column table | 17 / 20 | 6 / 7 |
| Reopen it from loaded children | 52 / 63 | 7 / 8 |
| Scroll one screen per event | 1 / 3 | 5 / 7 |
| Scroll 3 px per event | 0 / 1 | 1 / 5 |

**Every action on the tree now costs the rows in view, not the rows open.** Selecting, collapsing and reopening used to re-render every drawn row; they now touch about forty, and reopening a thousand-column table drops from about 52 ms to 7.

**Scrolling costs more, and stays well inside a frame.** Rows that used to sit in the document already are now drawn as they arrive: a full screen per event is 5 ms rather than 1. A scroll that stays inside the 400 px margin re-renders nothing, because the drawn range keeps its identity until it changes; one that carries a row across the margin costs up to 5 ms. Both are a third of the 16.7 ms frame or less.

## What the numbers mean, and what they do not

- **Dev-server timings in WebKit with mocked IPC**, like the render-bound measurement they replace. The packaged application runs on WKWebView and has not been measured here.
- **The row list is still built whole.** Every open row is walked whenever the tree changes shape — an expansion, a collapse, a reload — so that cost still grows with what is open, as it did under the bound. It no longer reaches the DOM, and a selection does not change the shape.
- **Rows never drawn are estimated** as tall as the last drawn row of their kind. A row that turns out taller moves what is below it once, when it is first drawn.

## Reproducing

Behaviour is pinned by `tests/virtual-rows.test.ts` and by two WebKit tests in `tests/ui/schema-explorer.spec.ts` — `the tree draws only the rows in view, however much is expanded` and `a revealed search hit is drawn and scrolled to wherever it lies`. The first fails if the drawn margin is widened to draw everything, and the second if the selection is not scrolled to by its place in the list. The timings came from a scratch Playwright script outside the repository, run once against each build.
