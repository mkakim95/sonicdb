# Plan 007: Remove the duplicate roadmap, mark shipped M3 candidates, and finish the SonicDB rename in the architecture docs

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 898d48d..HEAD -- ROADMAP.md docs/architecture src-tauri/Cargo.toml`
> On a mismatch with the excerpts below, STOP.

## Status

- **Priority**: P3
- **Effort**: S
- **Risk**: LOW (documentation and package metadata only)
- **Depends on**: none
- **Category**: docs
- **Planned at**: commit `898d48d`, 2026-09-27

## Why this matters

People and agents read `ROADMAP.md` to decide what to build next, and parts
of it are stale:
- Its "Candidate M3" list still offers features that the README says have
  shipped (manual transactions, the transaction age warning, extra export
  formats, column completion and query analysis).
- A second, older copy lives in `docs/architecture/ROADMAP.md`. It is titled
  "NimbleDB Roadmap" and has to be kept in sync by hand.
- Commit `ba2ff75` ("Rename NimbleDB to SonicDB with data migration") renamed
  the product everywhere except `docs/architecture/`, so the ADRs and
  `DESIGN.md` still describe "NimbleDB".
- The docs index does not list ADR-008.
- `Cargo.toml` still has template metadata.

This plan fixes the facts and does not rewrite history.

## Current state

- `ROADMAP.md` (root) is the canonical copy. `README.md:7` and `README.md:67`
  link to it, and `docs/tasks/M0.md:94` calls it the place for stage status.
- `docs/architecture/ROADMAP.md` is an older mirror. Apart from relative link
  paths and "NimbleDB" wording, its only unique content is one sentence
  (around its line 29):
  > Windows was removed from M0 on 2026-09-11. It is deferred rather than dropped; see [the M0 scope note](../tasks/M0.md#scope-macos-only).

  The root file already says the same near its top: "M0 covers macOS only.
  Windows was removed from its scope on 2026-09-11 by decision…".
- Links to the mirror:
  - `docs/architecture/README.md:17`: `- [ROADMAP.md](ROADMAP.md)`
  - Historical checklists in `docs/plans/M2-*.md` and `docs/tasks/M2.md:382`
    mention "`docs/architecture/ROADMAP.md`" as text. **These are records of
    past work. Leave them alone.**
  - `docs/plans/M0.md:3`: "Source: ../architecture/ROADMAP.md …". Historical, leave alone.
- `ROADMAP.md`, section `# Candidate M3 — Only If Usage Justifies It`:
  ```markdown
  Possible features:

  - metadata-backed autocomplete (tables and views arrived with the query console, 2026-09-24; columns remain);
  - command palette;
  - favorites;
  - EXPLAIN helpers;
  - PostgreSQL manual transaction mode;
  - transaction duration indicator;
  - additional export formats;
  - better object search.

  None are committed before the M2 usage period.
  ```
  Evidence in `README.md` (the "Features" list and "SQL completion"):
  - columns are completed ("Columns of the tables the statement actually names");
  - "PostgreSQL adds manual transactions with an age warning";
  - "all rows from a fresh run streamed to CSV, XLSX, Markdown or SQL INSERT";
  - "query analysis" (the Rust commands `analyze_postgres_query` and `analyze_clickhouse_query` exist).
  Command palette, favorites and "better object search" have no shipped
  counterpart. Treat "Go to Table" and server-side search as existing
  baselines, not as a delivery of "better" search.
- `ROADMAP.md` starts with `# Progress — 2026-09-12` and a stage table. The
  README "Status" section (`README.md:5-9`) describes the post-M2 work.
- `docs/architecture/README.md` (the whole file is short). Its title is
  `# NimbleDB Documentation`, and its ADR list ends at ADR-007.
- "NimbleDB" appears in `docs/architecture/` in: `ADR/ADR-001` (2), `ADR-002` (4),
  `ADR-003` (2), `ADR-004` (3), `ADR-005` (3), `ADR-006` (4), `ADR-007` (3),
  `DESIGN.md` (3), `PERFORMANCE.md` (3), `README.md` (1), plus the mirror
  `ROADMAP.md`, which gets deleted. None of these occurrences is inside a
  code span or a file path.
- **Do not rename anything outside `docs/architecture/`.** `docs/benchmarks/`,
  `docs/tasks/` and `docs/plans/` are dated evidence, and some mention
  artifact names such as `NimbleDB Debug.app` that really existed. The
  NimbleDB mentions in `src-tauri/src/connections/credentials.rs` and
  `tests/bench/completion.measure.ts` describe the migration from the old app
  and must stay.
- `ROADMAP.md:~320` quotes a non-English user request. `AGENTS.md` allows
  non-English text when it is user data, so leave it as it is.
- `src-tauri/Cargo.toml`:
  ```toml
  description = "A Tauri App"
  authors = ["you"]
  ```

## Commands you will need

| Purpose | Command | Expected |
|---|---|---|
| Find NimbleDB in scope | `grep -rn "NimbleDB" docs/architecture` | no output when done |
| Broken relative links (rough) | `grep -rn "architecture/ROADMAP.md\|](ROADMAP.md)" docs/architecture README.md` | only `README.md` lines pointing at the root file |
| Rust metadata still valid | `cargo metadata --manifest-path src-tauri/Cargo.toml --format-version 1 --no-deps >/dev/null` | exit 0 |
| Lockfile untouched | `git diff --stat -- src-tauri/Cargo.lock` | empty |

## Scope

**In scope:** `ROADMAP.md`, `docs/architecture/**/*.md` (delete
`docs/architecture/ROADMAP.md`) and `src-tauri/Cargo.toml` (the `description`
and `authors` lines only).

**Out of scope:** `docs/tasks/**`, `docs/plans/**`, `docs/benchmarks/**`,
`docs/superpowers/**`, `README.md`, and any code. Also leave the M2 row of the
progress table unchanged: whether its open "sidebar defect" was fixed is not
established here (see STOP conditions).

## Git workflow

- Branch: `advisor/007-refresh-planning-docs`
- Conventional commits: `docs: drop the duplicate roadmap and finish the SonicDB rename`.
- Do NOT push or open a PR unless instructed.

## Steps

### Step 1: Remove the mirror roadmap

1. `git rm docs/architecture/ROADMAP.md`.
2. In `docs/architecture/README.md`, change `- [ROADMAP.md](ROADMAP.md)` to
   `- [ROADMAP.md](../../ROADMAP.md)`.

**Verify**: `test ! -e docs/architecture/ROADMAP.md && grep -n "../../ROADMAP.md" docs/architecture/README.md` → one match.

### Step 2: Mark shipped M3 candidates

In `ROADMAP.md`, rewrite the Candidate M3 bullet list so that each shipped
item stays on the list with a note. Delete nothing. Use this wording:

```markdown
- metadata-backed autocomplete — **delivered**: tables and views on 2026-09-24, columns afterwards (README, *SQL completion*);
- command palette;
- favorites;
- EXPLAIN helpers — **delivered** as PostgreSQL and ClickHouse query analysis (README, *Features*);
- PostgreSQL manual transaction mode — **delivered** (README, *Sessions*);
- transaction duration indicator — **delivered** as the manual transaction age warning (README, *Sessions*);
- additional export formats — **delivered**: XLSX, Markdown and SQL INSERT from a fresh run (README, *Export*);
- better object search.
```

Replace `None are committed before the M2 usage period.` with:
`The items not marked delivered are still uncommitted. Each needs friction observed in real use (see the Scope Rule).`

Then add this sentence directly under the progress table at the top, before
the paragraph that starts "M0 covers macOS only":
`Work after M2 — completion, data editing, exports, sessions and the rest — is summarised in the README's Status section; this table records the staged milestones only.`

**Verify**: `grep -c -- "— \*\*delivered\*\*" ROADMAP.md` → `5` (it was `0` before this step).

### Step 3: Finish the rename in `docs/architecture`

Replace every whole word `NimbleDB` with `SonicDB` in `docs/architecture/**/*.md`
(for example `sed -i '' 's/NimbleDB/SonicDB/g' <files>` on macOS). Then read
each change with `git diff docs/architecture`. Every change must be a product
name in prose. Revert any change inside a code span, a path or a quotation.

In `docs/architecture/README.md`, append to the ADR list:
`- [ADR-008 Data Editing](ADR/ADR-008-data-editing.md)`.

**Verify**: `grep -rn "NimbleDB" docs/architecture` → no output.
**Verify**: `test -e docs/architecture/ADR/ADR-008-data-editing.md && grep -c "ADR-008" docs/architecture/README.md` → `1`.

### Step 4: Cargo metadata

In `src-tauri/Cargo.toml`, set
`description = "Desktop SQL workbench for PostgreSQL and ClickHouse"` and
delete the `authors = ["you"]` line. The field is optional, and inventing an
author is worse than leaving it out.

**Verify**: `cargo metadata --manifest-path src-tauri/Cargo.toml --format-version 1 --no-deps >/dev/null` → exit 0.
**Verify**: `git diff --stat -- src-tauri/Cargo.lock` → empty.

## Test plan

No code changes. The verifications above are the tests. Also run
`npm run format:check` (it does not cover these files, but it must still pass).

## Done criteria

- [ ] `docs/architecture/ROADMAP.md` is deleted, and `docs/architecture/README.md` links to `../../ROADMAP.md`
- [ ] `grep -rn "NimbleDB" docs/architecture` → no output
- [ ] `grep -rn "NimbleDB" docs/tasks docs/benchmarks docs/plans | wc -l` is unchanged from before the plan (historical files untouched)
- [ ] The ADR index lists ADR-008
- [ ] `ROADMAP.md` marks the 5 delivered candidates, and nothing was deleted from that list
- [ ] `Cargo.toml` has the new description and no `authors` line, and `Cargo.lock` is unchanged
- [ ] `plans/README.md` status row updated

## STOP conditions

- A "NimbleDB" occurrence in `docs/architecture` is inside a code span, a
  path, a link target or a quotation. Leave it and report it, instead of
  renaming it.
- The mirror `docs/architecture/ROADMAP.md` contains something that the root
  `ROADMAP.md` lacks, beyond the Windows sentence and link paths. Check with
  `diff <(sed -n '/^# SonicDB Roadmap/,$p' ROADMAP.md) <(sed -n '/^# NimbleDB Roadmap/,$p' docs/architecture/ROADMAP.md)`.
  If there is anything else, report it before deleting.
- You feel the need to change the M2 row or declare the "sidebar defect"
  fixed. That needs evidence from `docs/tasks/M2.md` and a maintainer's call.

## Maintenance notes

- From now on, update only the root `ROADMAP.md`. The `docs/plans/*` checklists
  that say "update `docs/architecture/ROADMAP.md`" are historical.
- When a Candidate M3 item ships, mark it delivered in the same commit.
