# Data editing, keys and foreign-key navigation — design

- **Date:** 2026-09-25
- **Status:** Approved in conversation, section by section; this document
  records it for review before planning.
- **Reference:** JetBrains DataGrip, the client the user works in daily.

## Why

The user asked for two items from a UX review, both measured against
DataGrip:

1. editing a table's data in the result grid — cells, and later rows;
2. keys, foreign keys and indexes in the schema tree, and navigating from a
   foreign-key value to the row it references.

Both contradict recorded decisions. `ADR-001` invariant 10 says *the initial
result grid is read-only*, `ROADMAP` lists *editable result grid* under
*Explicitly Deferred*, and DESIGN levels L4–L5 left M2's scope on 2026-09-15
pending the usage period. A request from real usage is exactly what the
Scope Rule asks for, so this is a change of direction, recorded as
**ADR-008** in the first slice — not an exception made quietly.

## Decisions taken with the user

| Question | Answer |
|---|---|
| Engines for editing | **PostgreSQL only.** ClickHouse `UPDATE` is an asynchronous mutation that rewrites parts and cannot be rolled back; its grids stay read-only and say so. |
| Where editing is allowed | **Open Data tabs only** — a relation opened from the tree, whose statement the pager owns. Hand-written `SELECT`s stay read-only; editing them through RowDescription's table OID is a possible later slice. |
| Tree layout for L4 | Columns stay **directly under the table**, as today. Non-empty groups `keys`, `foreign keys`, `indexes` are drawn **before** them. No extra click to reach columns. |

## 1. Relation metadata — `metadata_relation`

One new IPC command reads everything the three consumers need about one
PostgreSQL relation, in one catalog query, **uncached**: editing must act on
the catalog as it is, not as it was up to 15 minutes ago.

```text
RelationInfo {
  kind: table | view | …,
  columns: [{ name, type (format_type), notNull, hasDefault,
              generated, identityAlways }],
  rowKey: { kind: primary | unique, name, columns } | null,
  foreignKeys: [{ name, columns, target: { database, namespace,
                  relation }, targetColumns }],
  referencedBy: [{ name, source: { namespace, relation }, columns,
                   targetColumns }],
  indexes: [{ name, definition, unique, method, constraint? }],
}
```

- `rowKey` is the primary key, or else the first unique index whose columns
  are all `NOT NULL` and which is neither partial nor on an expression.
- It is read over the metadata connection of the relation's own database,
  the same route the tree uses.
- ClickHouse returns an error that says the engine is not supported; nothing
  in the ClickHouse tree changes.

## 2. The tree (item 11, part 1)

- The column listing gains cheap `EXISTS` checks, so the table's children are
  the non-empty groups `keys`, `foreign keys`, `indexes`, then the columns.
- Groups expand lazily through the existing listing path, SQLite cache and
  DDL invalidation. New `NodeId`/`Expansion` variants cover the group and its
  entries; search paths (`database/schema/table/column`) are unchanged, so
  reveal and ⌘O are not affected.
- Entries read like DataGrip's: `orders_pkey (id)`,
  `fk_orders_user (user_id) → public.users(id)`,
  `orders_created_idx (created_at) btree`, `unique` where it applies.
- A column in the primary key carries a key icon; its detail adds `NOT NULL`
  beside the type.

## 3. Editing cells (item 10)

### When a grid is editable

An Open Data tab on PostgreSQL whose relation has a `rowKey`. Otherwise the
grid is read-only and says why in words above it — for example *"No primary
key — rows cannot be identified, so editing is off."* Views are read-only.
Generated columns and `IDENTITY ALWAYS` columns are never editable.

### Interaction

- Double-click, Enter or F2 edits a cell; typing a character starts editing
  with that character. Enter accepts, Escape cancels, Tab moves to the next
  cell.
- Right-click on a cell: **Set NULL**, **Revert cell**. An empty string is
  not NULL.
- Changed cells are tinted. Nothing is written until Submit.
- A bar above the grid: `3 changes · Submit (⌘Enter) · Revert · Preview SQL`.
  ⌘Enter submits while the grid has focus; in the editor it still runs.
- A multi-line or large value is edited in the existing value inspector
  (a textarea), which loads the exact value first.
- With changes pending, paging, sorting, filtering, switching database,
  refreshing or closing the tab asks **Submit / Discard / Cancel**.

### Submission — `submit_edits`

Built and run in Rust, never in JavaScript:

- The frontend sends only *row N, column X → new text | NULL*. Key values
  are read **exactly** from the retained result by row index, so a `bigint`
  or `numeric` key never passes through a JS number.
- Literals are written as `E'…'` with `\` and `'` escaped, followed by an
  explicit cast to the column's type — safe whatever
  `standard_conforming_strings` is set to.
- Statements run **in the tab's own session**:
  - no open transaction → `BEGIN`, the statements, `COMMIT`: all or nothing;
  - a transaction already open → `SAVEPOINT`, the statements, `RELEASE`;
    committing stays the user's, and `Tx: Open` shows it;
  - a failed transaction → refused: *roll back first*.
- Every `UPDATE` must affect **exactly one row**. Zero (deleted, or its key
  changed) or more than one rolls back the whole batch, or to the savepoint,
  and says which row: *"The row with id = 5 was not found. Nothing was
  saved."*
- A server error (constraint, permission) is shown in Messages with the
  statement that caused it; the pending changes stay so they can be fixed.
- On success the page is read again, so triggers and defaults show. The
  statements that ran are written to Messages and recorded in History.

## 4. Adding and deleting rows

- ⌘N adds a row; a field left empty that has a default is written as
  `DEFAULT`. Duplicate copies a row.
- ⌘⌫ marks rows for deletion; they are struck through until Submit.
- Same batch, same exactly-one-row check for `DELETE`, same rollback.

## 5. Foreign-key navigation (item 11, part 2)

- Right-click on a foreign-key cell → **Go to Referenced Row** (⌘B). A new
  Open Data tab opens on the target relation with its filter set, e.g.
  `WHERE "id" = E'42'::bigint`, visible and removable in the WHERE box.
  Composite keys filter on every column; NULL disables the item. A target in
  another database or schema connects there, as Open Data already does.
- Right-click on a row → **Referencing Rows ▸** one item per referencing
  foreign key, opening the referencing table filtered the same way.
- Foreign-key columns carry a small arrow in their header.

## Testing

- **Rust unit:** the SQL builder (quoting, `E''`, backslash, quote, emoji,
  NULL, DEFAULT, composite keys, casts); reading key values from a retained
  result; the rollback decision for zero and several rows. Mutations must be
  observed failing.
- **Rust live**, against a disposable PostgreSQL 16 in Docker: keys, foreign
  keys and indexes read back; UPDATE, INSERT, DELETE; a concurrent delete
  rolls back; editing inside an open transaction goes through a savepoint; a
  failed transaction refuses; a table without a key is read-only.
- **Frontend unit:** pending-change state and the guards on paging and
  closing.
- **WebKit through the IPC boundary:** double-click, type, tint, ⌘Enter,
  `submit_edits`, re-read; Set NULL; Revert; the guard dialog on paging; the
  tree groups; ⌘B opening a filtered tab.
- `npm run check:all` passes on every slice. A native run against the
  user's server behind the VPN stays an open item until it is done.

## Slices

Each slice is one commit and one entry in the tracker under `docs/tasks/`.

1. ADR-008 and the roadmap edits; `metadata_relation`; `keys`,
   `foreign keys`, `indexes` in the tree; the key icon.
2. Editing cells: `submit_edits` for `UPDATE`, tints, Submit / Revert /
   Preview SQL, Set NULL, the guards.
3. Adding, deleting and duplicating rows.
4. Go to Referenced Row and Referencing Rows.

## Out of scope

- ClickHouse editing, keys or indexes in the ClickHouse tree.
- Editing results of hand-written statements.
- Editing tables without a row key through an all-columns `WHERE`.
- Checks, triggers, sequences and other L5 objects in the tree.
- Submitting changes immediately without a Submit step.
