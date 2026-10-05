# Visual table creation and modification

Date: 2026-10-05
Status: Implemented and verified on 2026-10-05. Deterministic, live database, native application, and macOS packaging acceptance passed. Changes remain on the local feature branch; no push, merge, or deployment.

## Intent

The user compared SonicDB with DataGrip and named the gap: SonicDB can show a
table's DDL, but every change to a table has to be written by hand. DataGrip
offers a dialog for columns, types, defaults, constraints and indexes, with a
preview of the SQL it will run. This change adds that dialog for creating a
new table and for modifying an existing one.

Success means a user can open **New Table…** on a schema or **Modify
Table…** on a table, edit its parts in a form, read the exact SQL the form
produces, and either run it or open it in a console to edit it first. Nothing
reaches the server until the user chooses to run it, and running it takes the
same path as any statement typed in a console.

## Decision boundary

ADR-001 lists *visual table designer* among the features the initial
architecture excludes. This change is prompted by observed friction, which is
what the roadmap's Scope Rule admits, so it records the reversal in ADR-009,
the way ADR-008 reversed the read-only grid. Everything else ADR-001 excludes
stays excluded: no ER diagrams, schema diff, migration tooling or
backup/restore.

## Scope

| Engine | Designable | Not designable |
| --- | --- | --- |
| PostgreSQL | Ordinary tables (`relkind r`) and partitioned parents (`relkind p`) | Partitions, views, materialized views, foreign tables |
| ClickHouse | Tables whose engine name ends in `MergeTree`, including `Replicated*` | Log, Memory, Distributed, Dictionary and view engines |

Delivery is in two phases, each shippable alone: PostgreSQL first, then
ClickHouse. Read-only profiles do not offer the designer.

## What the dialog edits

| Part | PostgreSQL | ClickHouse |
| --- | --- | --- |
| Table | Name, comment | Name, comment; on create also engine, ORDER BY, PARTITION BY, PRIMARY KEY, SAMPLE BY, TTL, SETTINGS |
| Columns | Name, type, NOT NULL, default, identity, stored generated expression (new columns only), collation, comment; `USING` for a type change | Name, type, default kind (`DEFAULT`, `MATERIALIZED`, `ALIAS`, `EPHEMERAL`) and expression, codec, comment; position of a new column |
| Keys | Primary key and unique keys: name and ordered columns | Not offered |
| Foreign keys | Name, columns, target table and columns, ON UPDATE, ON DELETE, DEFERRABLE, INITIALLY DEFERRED | Not offered |
| Checks | Name and expression | Not offered |
| Indexes | Name, unique, method, ordered parts (column or expression), partial predicate | Data-skipping indexes: name, expression, type, granularity, optional build for existing data |

Some existing items are richer than the form can express: a deferrable key,
an index with an operator class, ordering, INCLUDE or storage options, a NOT
VALID or NO INHERIT check, a foreign key with MATCH FULL. The backend marks
those `editable: false` and the dialog shows their server definition; they can
be renamed or dropped but not edited. ClickHouse skipping indexes have no rename operation, so existing index names are locked; replacing one requires an explicit drop and add. Exclusion constraints and constraint
triggers are listed the same way. A ClickHouse table's engine clause, sorting,
partition and primary keys are shown, not edited, in modify mode, and columns
that belong to those keys cannot be renamed, retyped or dropped.

PostgreSQL cannot reorder columns, so column order is editable only while
creating a table. A ClickHouse column the dialog adds can be placed anywhere.

## SQL generation

Generation is pure TypeScript over the structure the backend read and the
draft the user edited, so the preview updates as the user types and costs no
round trip. Its output is ordinary SQL that runs through the ordinary Run
path, so the backend never needs to trust it.

- Every identifier is quoted; comments are escaped string literals.
- Items are tracked by a stable identity, not by name, so a pure rename
  produces only `RENAME` statements. Keys, foreign keys and indexes refer to
  columns by that identity; renaming a column never drops and recreates them.
- Unchanged items produce nothing. Opening the dialog and running it without
  edits produces no statements, and the Execute and Open buttons are disabled.
- Changing a key, foreign key, check or index drops and adds it. Renaming one
  uses `RENAME CONSTRAINT` or `ALTER INDEX … RENAME TO` on PostgreSQL.
  ClickHouse existing-index name edits are refused instead of silently rebuilding index data.
- A table is never dropped and recreated. `DROP … CASCADE` is never emitted;
  a foreign key's `ON DELETE CASCADE` appears only when the user picks it.
- PostgreSQL statements are ordered: drop removed or changed foreign keys,
  keys, checks and indexes; rename items; drop columns; rename columns; add
  columns; alter columns; add keys, checks, foreign keys and indexes; set
  comments; rename the table last. The console sends the script as one simple
  query, which PostgreSQL runs in one implicit transaction, so a failure
  leaves the table as it was.
- Column renames free removed names first and order chains by their
  destinations. Swaps use an unused temporary name. PostgreSQL removes old
  defaults and a removed identity before a type conversion; it restores the
  desired default after the conversion. ClickHouse keeps unchanged default
  expressions on the server, including references updated by a rename.
- ClickHouse statements run one after another and are not atomic. The dialog
  says so before the user runs them, and orders statements so that the most
  likely failures come first.
- Free-text fields — types, defaults, expressions, predicates, codecs, engine
  clauses — are inserted as written, after validation refuses text that would
  change the shape of the statement: a top-level `;`, a comment, or an
  unbalanced quote or bracket.
- Validation refuses empty or duplicate names, PostgreSQL names longer than 63
  bytes (PostgreSQL would truncate them silently), a key or index without
  parts, a foreign key whose column counts differ, an identity column that is
  not an integer type or also has a default, a missing ORDER BY on a
  ClickHouse MergeTree table, and changes to locked columns.
- The dialog lists warnings for changes that can lose data or fail on existing
  rows: dropping a column, changing a type, setting NOT NULL, adding a NOT
  NULL column without a default, rebuilding an index, dropping a key another
  table's foreign key uses, a table the role does not own, and ClickHouse
  mutations.

## Applying

The dialog has **Cancel**, **Open in Console** and **Execute**. Both apply
buttons open a new console tab on the table's database holding the script.
Execute also runs the whole tab at once, exactly like Run All. Read-only
enforcement, the dangerous-SQL confirmation, history, cancellation, Messages
with Go to error, and the tree's refresh after DDL all apply unchanged. The
console is the only place errors are reported after the dialog closes.

Before either action, a modify dialog re-reads the table. If the structure on
the server differs from the one the dialog opened with, or the profile's route
changed, nothing opens: the dialog says the table changed and offers to
reload, which discards the edits. Closing a dialog with changes asks first.

Today the confirmation catches statements that begin with `DROP`, but not
`ALTER TABLE … DROP COLUMN`. This change adds an `alterDrop` warning for an
`ALTER TABLE` action that drops a column or, on ClickHouse, a partition, so
the dialog's most destructive output, and the same statement typed by hand,
both ask before running.

## Reading structure

Two commands serve the dialog. `metadata_table_structure(profileId, nodeId)`
reads one table's structure fresh from the catalog on the metadata
connection, never from the cache and never on the editor's session. It is
allowed on read-only profiles, like Show DDL. `metadata_column_types(profileId,
database)` lists type names the server offers, for suggestions; the dialog
still accepts any type text.

PostgreSQL reads use `pg_catalog` with bound parameters and the same relation
visibility rule as the tree. Expressions come from PostgreSQL's own
deparsers. Columns hidden from SELECT are still listed, as Show DDL lists
them, because ALTER needs ownership rather than SELECT. Queries that need
PostgreSQL 15 catalog columns choose a variant by `server_version_num`; live
acceptance runs on PostgreSQL 16. ClickHouse reads use `system.tables`,
`system.columns`, `system.data_skipping_indices` and
`system.data_type_families`, with typed parameters, on ClickHouse 26.3.

Relation capabilities gain `designTable`, set by the backend from the
relation's kind or engine. The discardable metadata cache's schema version
rises so cached nodes regain it.

## Not in this change

Tablespaces, storage parameters, UNLOGGED, owners, privileges, partition
management, inheritance, table and column statistics, exclusion constraint
editing, NOT VALID constraints, `CREATE INDEX CONCURRENTLY`, ClickHouse `ON
CLUSTER`, projections, ClickHouse constraints, column and table TTL edits in
modify mode, `MODIFY ORDER BY`, a keyboard shortcut for the dialog, and
syntax highlighting in the preview. Open in Console is the escape hatch for
all of them.

## Acceptance

1. New Table and Modify Table appear only where the backend allows them and
   never on read-only profiles; keyboard and pointer menus match.
2. The structure the backend reads round-trips: a dialog opened on every
   fixture table and applied without edits produces no SQL.
3. A golden draft for each engine produces the committed CREATE and ALTER
   scripts; the same scripts run through `execute_query` on disposable
   PostgreSQL 16 and ClickHouse 26.3, and the structure read back afterwards
   matches the committed result.
4. Renames, drops, type changes, defaults, identity, keys, foreign keys,
   checks, indexes, comments and ClickHouse skipping indexes each have a test
   that pins the statement they produce.
5. Validation refuses every input class listed above before any SQL is shown.
6. Execute runs the displayed script once, through the confirmation when it
   drops a column; a stale table or changed route opens nothing.
7. `npm run check:all`, the live runners and a native pass in the built app
   are reported separately, with anything not run named.
