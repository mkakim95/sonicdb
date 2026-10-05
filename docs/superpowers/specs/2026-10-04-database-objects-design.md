# Database object browsing and SQL actions

Date: 2026-10-04
Status: Written specification approved by the user on 2026-10-04; implementation plan awaiting review.

## Intent and approved scope

The user requested database object support comparable to the object workflows
in DataGrip, then selected explorer, search, Show DDL, and SQL-based
Create/Edit/Drop for PostgreSQL and corresponding ClickHouse objects. The user
approved the proposed design with "начинай". This approval permits recording
this specification; product implementation follows review of this document and
the subsequent implementation plan.

Success means that a user can discover supported objects, find their actual
definitions, and prepare changes in a console routed to the correct database.
The existing Run workflow executes those changes. No new execution path is
introduced.

## Supported objects

| Engine | Objects | Placement |
| --- | --- | --- |
| PostgreSQL | Functions and procedures, with overload signatures | Functions and Procedures groups inside each schema |
| PostgreSQL | Sequences | Sequences group inside each schema |
| PostgreSQL | Enums and domains | Enums and Domains groups inside each schema |
| PostgreSQL | Explicit user-defined composite and range types | Types group inside each schema; implicit table row types and generated array types excluded |
| PostgreSQL | Non-internal table and view triggers | Triggers group below their owning relation |
| PostgreSQL | Installed extensions | Extensions group below the database |
| PostgreSQL | Roles, including login roles | Roles group below the connection, listed once for the server |
| PostgreSQL | Ordinary, partitioned and foreign tables; views and materialized views | Existing relation locations, with distinct materialized-view and foreign-table kinds |
| ClickHouse | SQL user-defined functions | Functions group below the connection |
| ClickHouse | Dictionaries created through SQL | Dictionaries group below the database |
| ClickHouse | Configuration-file dictionaries | Read-only Dictionaries group below the connection, with identities distinct from database dictionaries |
| ClickHouse | Users and roles | Users and Roles groups below the connection |
| ClickHouse | Tables, views and materialized views | Existing database relation locations, with distinct materialized-view kind |

Existing PostgreSQL key, foreign-key and index groups remain supported. These
entries also receive Show DDL and suitable SQL actions where their definition
and parent are available. Check constraints receive their own Constraints
group below the relation so domain and table checks are not conflated.

Executable ClickHouse functions and configuration-file dictionaries are not
SQL-managed objects: show their available metadata, identify their origin, and
provide no SQL Edit/Drop action. Built-in functions remain completion data,
not editable explorer entries. ClickHouse enums are column types, not
independent schema objects. Adding further engines or every PostgreSQL catalog
object is outside this change.

## Explorer and navigation

Retain the current locations and node IDs of databases, schemas, relations,
columns and existing key/index entries. Append new object groups to these
locations; do not move existing tables under a new Tables folder.

Groups load lazily on expansion. Rows show an icon, object name, and a short
detail appropriate to the type: routine signature and return type, sequence
type, domain base type, extension version, role login status, or dictionary
origin. Descriptions are metadata, not editable properties forms. New text,
tooltips, accessible labels, comments and tests use English.

Double-clicking a new leaf opens its definition in a SQL tab. Relation
double-click continues to open data. Right-click and Shift+F10 expose the same
menu. Create is offered on the owning group or container. A leaf offers Show
DDL, Edit SQL, Drop SQL and Copy Name according to its capabilities. The UI
labels SQL-producing operations clearly; clicking a menu item only opens SQL.

Go to Table remains restricted to relations that support Open Data. Expanding
the sidebar's general object search must not send a role or function through
the table-data path. Materialized views and foreign tables retain their
existing read/edit eligibility; new kinds do not widen data-edit permissions.

## Object identity and IPC

Extend the existing Rust metadata model rather than building a second
explorer. Add scoped group IDs and object IDs that contain an explicit object
kind, owning scope and unambiguous identity. Function/procedure identity
includes the server-provided identity argument types. Trigger and constraint
identity includes the owning relation. Server objects have no artificial
schema or database identity.

IDs remain opaque to action callers. Resolve them in Rust, validate their
scope and kind, and re-read the object on definition/action requests. Do not
identify overloaded routines only by display name, or use JavaScript numbers
for catalog identifiers. Preserve existing ID encodings and reject malformed
or inappropriate IDs before executing a catalog request.

Add a typed metadata_object_sql command accepting profileId, nodeId and action
(create, edit or drop). For create, nodeId names the owning group/container;
for edit/drop it names the object. The result contains SQL, tab title and the
execution database. Global objects use the profile's default database to open
their console; database-local objects use their actual owning database. The
backend validates supported actions and profile read-only status. Frontend
menus also hide mutation actions for read-only profiles.

Show DDL continues through metadata_ddl and is extended to the supported
object kinds. Generate the Rust-owned IPC contracts through the repository's
existing generator; update handwritten frontend metadata types and contract
checks to match. Unsupported actions return an explicit English error rather
than an empty SQL tab.

## Catalog reads and definitions

Catalog reads use the existing metadata connections and transport, never the
editor's transaction. PostgreSQL routines use pg_proc and native deparsers;
triggers, constraints and indexes use their corresponding native definition
functions. Other definitions are reconstructed from exact catalog attributes
with quoted identifiers and literals. Sequences include configuration and
ownership when readable; showing them must not call nextval or change state.
Enum labels retain their order; domains retain defaults, nullability and
checks; composite types retain attribute order; range types retain their
catalog configuration. Extensions retain installed version and schema.

Routine definitions include their server attributes. Edit uses CREATE OR
REPLACE where that operation preserves object identity. Objects without that
operation open a documented, object-specific ALTER template. Do not label a
CREATE statement as an edit operation when running it would fail because the
object already exists.

Role definitions reconstruct readable role attributes and direct membership.
Passwords and password hashes are never queried from PostgreSQL private
catalogs or reconstructed. Per-object grants are not implied by this role
definition; membership editing uses explicit GRANT/REVOKE templates, while
object privilege changes can be entered in the normal console. The definition
tab states these boundaries in English SQL comments.

ClickHouse definitions come from the server's SHOW CREATE or stored SQL
definition for SQL-managed objects. Use the object's origin to distinguish
SQL-managed and configuration-managed objects. Access-object capabilities use
the actual storage directory type and readonly settings rather than its name.
Read-only SQL storage retains Show DDL while disabling Edit/Drop. Dictionary-engine
tables remain relations alongside the dictionaries they reference. Users and dictionaries can
have credential-bearing definitions: request hidden secrets where supported,
otherwise redact credential fields before displaying them. An edit requiring
unavailable credentials opens an ALTER/template with an explicit placeholder
and comment; it must not silently substitute a redacted value as a real
credential. Definitions are fetched on demand and are not added to the
metadata cache.

Catalog requests bind values and quote names through engine-specific helpers.
Reads respect the connected account's catalog access and available object
privileges. PostgreSQL schema visibility continues to require appropriate
schema access, with type-specific privilege checks for routines, sequences
and types. A permission error in one optional object group must not make the
existing database/table listing unusable. Surface the error on that group;
do not silently report an empty successful listing.

## SQL actions

Create produces a syntax-valid, documented starter script for its engine,
kind and owning scope. Placeholders are obvious and require editing before
use; no server mutation occurs while generating a script.

Edit produces replacement DDL for replaceable objects, and ALTER templates
for other objects. Templates describe the supported operation and include
quoted target identity. Do not implement an implicit DROP/CREATE sequence as
Edit. Provide specialized templates for role membership, enum label changes,
domain checks, sequence settings, extension update and trigger enable/disable.

Drop targets the exact identity, including routine argument types and trigger
owner. It never adds CASCADE by default. Constraint/index actions account for
constraint-owned indexes rather than generating an invalid standalone drop.

The normal query safety check still confirms destructive SQL when Run is
pressed. Existing read-only enforcement, manual transactions, cancellation,
query history and error handling apply. Script generation does not attempt
to predict whether the connected role has all execution privileges; the
database reports execution permission failures through the existing path.

## Search, caching and invalidation

General sidebar search includes the supported object kinds and routine
signatures. Every hit supplies its exact leaf ID and ancestor path. Server
objects are searched once per profile; database-local objects follow the
existing database search scope. Go to Table requests relation-only search,
with its old objectsOnly behavior preserved for existing callers.

Retain existing caps, timeouts, TTL, connection limits and stale-response
guards. Object groups are bounded independently and report truncation. Search
keeps the shared hit cap and reports which databases it covered. Preserve
partial results and report failed scopes instead of silently treating failed
groups as successfully searched.

Replace the cache's relation-specific storage assumptions with node records
keyed by profile, parent ID and full node ID. This prevents collisions between
routine overloads, object kinds and identically named groups or columns.
Increment the discardable cache schema version and rebuild old metadata from
the server. Connection profiles, credentials, history and workspace files do
not migrate as part of this cache rebuild. Cache only names, IDs, kinds and
bounded summary details; never definitions or credential-bearing SQL.

Existing DDL commit invalidation continues to refresh affected open groups.
Role and membership changes invalidate server-level metadata as well. Refresh
re-reads vanished or recreated objects; errors leave the user's SQL intact.

## Implementation boundaries

Keep engine-specific catalog SQL, definition reconstruction and action
generation in focused metadata modules. Keep scope/identity and action
capability logic shared within the metadata subsystem. Avoid growing the
already large engine files with all object types in one block.

No new runtime dependency, GUI property editor, ER diagram, schema diff,
backup tool, new database engine, push or deployment is required. Existing
table browsing, completion and edit behavior must remain compatible.

## Acceptance and validation

1. Supported objects appear at the specified scopes and load on demand;
   two overloads or objects with the same name remain distinct across cached
   reads, search, refresh and SQL actions.
2. General search reveals every new object type. Go to Table returns only
   data-opening relations. Keyboard and pointer menus provide equivalent
   actions and correct icons/labels.
3. Definitions accurately describe the supported catalog attributes. Valid
   reconstructed DDL is exercised against a disposable compatible database;
   role secrets, unavailable fields and configuration-managed objects are
   explicitly identified rather than presented as a complete restore script.
4. Create/Edit/Drop opens a new tab on the correct route and does not execute
   SQL. Drop scripts target the exact overload/owner and omit implicit CASCADE.
   Read-only profiles cannot request mutation scripts through IPC.
5. Representative object scripts execute successfully through the ordinary
   Run path on disposable PostgreSQL 16 and ClickHouse 26.3, covering every
   supported object kind and each distinct action-generation strategy.
6. Live fixtures cover quoted names, duplicate names across schemas,
   overloaded routines, role membership, sequence ownership, enum ordering,
   domain checks, composite/range definitions, triggers and denied catalog
   access. Definition reads leave sequence values and database objects intact.
7. Cache tests cover an old schema rebuild, all new kinds, object identity
   collisions, caps and target changes. Frontend/Rust tests cover routing,
   stale replies, search paths and unsupported actions. WebKit tests cover
   expanded groups, menus, generated tabs and read-only behavior.
8. Run focused regressions, then the existing full repository checks and live
   tests. Report separately local checks, live database checks and native-app
   checks, and any unavailable validation. Update the README with delivered
   object coverage and actual limits.

## References

- Existing metadata implementation: src-tauri/src/metadata and src/metadata.
- Existing explorer/menu implementation: src/components/SchemaExplorer.vue.
- PostgreSQL catalog deparsers: https://www.postgresql.org/docs/current/functions-info.html
- PostgreSQL routine identities: https://www.postgresql.org/docs/current/catalog-pg-proc.html
- PostgreSQL public role metadata: https://www.postgresql.org/docs/current/view-pg-roles.html
- ClickHouse SHOW definitions: https://clickhouse.com/docs/reference/statements/show
- ClickHouse function origins: https://clickhouse.com/docs/reference/system-tables/functions
