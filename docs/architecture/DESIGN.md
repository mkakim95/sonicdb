# SonicDB Design

This document describes the current implementation design. Unlike ADRs, this file is expected to change frequently.

## 1. Product Scope

SonicDB is a focused desktop SQL workbench for:

- PostgreSQL;
- ClickHouse.
- Amazon RDS and Aurora PostgreSQL through the PostgreSQL adapter.
- Amazon Redshift provisioned clusters and serverless workgroups.

Primary goals:

- fast startup;
- low idle memory;
- responsive UI;
- large-schema usability;
- bounded result memory;
- safe interaction with production databases.

## 2. Core Components

```text
Frontend
  AppShell
  ConnectionSidebar
  SchemaExplorer
  SqlEditor
  ResultGrid
  ValueInspector
  MessagesPanel

Rust backend
  SessionManager
  QueryManager
  ResultManager
  MetadataManager
  HistoryManager
  ExportManager
  CredentialStore
  SshManager
```

## 3. Frontend State

Frontend state is intentionally shallow.

It may contain:

- active connection;
- active editor tab;
- editor text;
- tree expansion state;
- selected cells;
- bounded row cache;
- result column metadata;
- query status;
- transaction indicators.

It must not contain complete large result sets.

## 4. Database Adapter Interface

Conceptual interface:

```rust
trait DatabaseAdapter {
    async fn connect(...);
    async fn execute(...);
    async fn cancel(...);
    async fn load_metadata(...);
    async fn search_objects(...);
    async fn explain(...);

    fn capabilities(&self) -> DatabaseCapabilities;
}
```

Adapters are allowed to diverge internally.

## 5. Query Lifecycle

```text
Editor
  |
  v
execute(statement)
  |
  v
QueryManager
  |
  +-- allocate query_id
  +-- bind session
  +-- start timer
  |
  v
DatabaseAdapter
  |
  v
typed row stream / messages
  |
  v
ResultManager
  |
  +-- build RecordBatches
  +-- enforce thresholds
  +-- enforce global memory budget
  |
  v
Frontend ResultHandle
```

## 6. Result Access

The frontend reads rows through an offset/window API.

Conceptually:

```text
get_viewport(
  result_id,
  row_start,
  row_count,
  column_start,
  column_count
)
```

A bounded read-ahead cache avoids IPC on every scroll event.

## 7. Result Grid

v1 grid behavior:

- fixed row height;
- row virtualization;
- column virtualization;
- bounded read-ahead;
- type-derived initial widths;
- no full-result content measurement;
- read-only cells, except an Open Data grid on PostgreSQL with a row key (ADR-008);
- large values opened in a side inspector.

## 8. Metadata

Metadata is loaded in layers:

```text
L0 connection
L1 databases/schemas
L2 tables/views
L3 columns
L4 indexes/constraints
L5 detailed objects
```

PostgreSQL tables now expose L4 keys, foreign keys and indexes through ADR-008. The columns remain directly under the table; non-empty L4 groups appear first.

Expanding one tree node must not force loading sibling details.

A profile browses a server, not a database. L1 is one level or two depending on
the engine: PostgreSQL has databases holding schemas, ClickHouse has databases
holding tables, and the node id says which by naming a database or not. Only
the databases the account may open are listed — a node that could answer
nothing but a permission error is not a node.

PostgreSQL cannot read another database's catalog on the connection it is on,
so a database is browsed on a connection opened for it, and a profile holds at
most four of them with the least recently used dropped. Dropping one costs a
reconnection; holding one per database would cost a server's worth of
connections to browsing alone.

A session stays in the database it connected to. The tree therefore reaches
further than the editor does, and says so on the database the profile names
rather than leaving the reader to find out from an error.

A profile may name the databases it wants to see. Naming none means all of
them, which is what a profile that was never narrowed has. The choice narrows
the listing query itself, so the per-node cap counts what was chosen; it
belongs to the tree rather than to the credential, so changing it must reload
the tree and must not disturb a stored password.

## 9. Metadata Search

Large object searches should execute server-side metadata queries.

PostgreSQL sources include:

```text
pg_catalog
information_schema
```

ClickHouse sources include:

```text
system.databases
system.tables
system.columns
```

`pg_catalog` describes one database, so a PostgreSQL search covers the database
the profile connects to rather than every database in the tree. The result
carries the databases it covered, and the UI states them: an empty answer must
never be readable as an empty server.

A hit carries the ids of its ancestors. How many levels separate a database
from a column is a property of the engine, and the tree must not have to know
it in order to reveal a hit.

## 10. Metadata Cache

Local SQLite cache stores reusable metadata.

Suggested conceptual tables:

```text
connections
metadata_objects
metadata_columns
metadata_indexes
metadata_cache_state
query_history
```

Object and column rows are keyed by the database they belong to as well as the
schema, so one database's listing can never answer for the same schema name in
another. The fingerprint a profile's rows hang on covers the databases it chose
as well as its target: a narrower tree is a different tree.

Cache invalidation sources:

- manual refresh;
- TTL expiration;
- successful DDL through SonicDB;
- connection config changes;
- a cache file written by an older layout.

Successful DDL invalidates conservatively at schema level in v1. The cache is
versioned rather than migrated: it is rebuildable from the server by
definition, so a file this build can no longer read is dropped.

## 11. Credentials and Transport Security

Connection secrets are stored in the operating system credential facility.

Do not store passwords in:

- SQLite plaintext;
- JSON;
- localStorage;
- source files.

Connection profiles must expose TLS settings from the first usable version:

```text
PostgreSQL: TLS mode, hostname verification, custom CA where needed
ClickHouse: HTTPS, certificate verification, custom CA where needed
```

Production connections must not silently disable certificate verification.

## 12. SSH

SSH support is required before production validation.

Expected capabilities:

- ssh-agent (system socket or an explicit one; ordinary public keys);
- bastion host;
- private key;
- passphrase;
- password authentication;
- known-host validation;
- keepalive;
- reconnect;
- local forwarding.

A profile logs in one way at a time, and which way is part of its identity: a
key passphrase and an account password are not interchangeable, so changing the
method invalidates the stored SSH credential exactly as changing the bastion
does. Both secrets live in the same per-profile credential slot, because only
one of them can be in use.

Password authentication sends the `password` method only. A server that has it
turned off is reported by naming the methods it does offer, rather than as a
wrong password. `keyboard-interactive` is not implemented: answering arbitrary
server prompts with a stored password is wrong for anything but a plain
password prompt, and nothing has asked for it.

The SSH transport must support opening an independent path for PostgreSQL CancelRequest.

### AWS authentication and transport

AWS settings extend the serialized connection draft. Profiles with no AWS fields retain their existing fingerprints. RDS and Aurora use the PostgreSQL engine. Redshift uses the same wire transport with a separate SQL dialect, catalog queries and capability checks. Test, editor and metadata connections load the same TLS settings and provide the remote database host to the TLS connector. SSH forwards a channel. SSM launches the official Session Manager plugin and leases its loopback endpoint per profile and network route.

The AWS client signs HTTPS calls with SigV4. It resolves shared profiles, environment credentials and temporary credentials from STS, Identity Center or a credential process. A per-profile cache serializes refreshes for each credential key. A PostgreSQL-wire login failure can trigger one fresh IAM attempt. IAM database credentials live in memory. SonicDB persists refreshed Identity Center login tokens to the AWS CLI cache with owner-only permissions. The release Keychain is used for saved database passwords and SSH credentials.

Redshift reads metadata from the system catalogs and Redshift discovery commands. Native DDL is preferred and reconstructed definitions identify their source. `SYS_QUERY_HISTORY` provides the active query list with a provisioned fallback. Full export executes a cursor in a dedicated transaction, streams bounded batches to the existing format writers and closes the connection on cancellation. The query history redacts Amazon S3 credentials in Redshift COPY and UNLOAD statements.

## 13. Query History

History stores:

```text
connection_id
database
sql
started_at
duration_ms
status
row_count
error_summary
```

Query history can contain sensitive SQL literals.

For v1, history storage must live in the application-private data directory and users must be able to disable history per connection. Advanced masking/redaction is deferred.

## 14. Export

Interactive result rendering and full export are separate workflows.

```text
Interactive
  -> bounded result

Export
  -> Rust stream
  -> CSV / JSON / Parquet
  -> file
```

Large exports must bypass JavaScript.

## 15. Messages

Each query statement may emit:

```text
tabular result
affected row count
NOTICE
WARNING
INFO
DDL success
error
cancelled
truncated
```

These events are presented in the `Messages` panel.

## 16. Error Mapping

The QueryManager stores both:

- original editor range;
- extracted statement text.

Database error positions are translated back to document offsets before CodeMirror diagnostics are rendered.

## 17. DDL Handling

v1 detects likely DDL sufficiently to trigger conservative metadata invalidation.

It does not attempt a complete semantic resolver.

## 18. Cleanup

On result-tab close:

1. detach frontend state;
2. drop `ResultHandle`;
3. release Rust result buffers;
4. release the bounded frontend viewport cache.

v1 does not create automatic spill files for interactive query results.

## 19. Observability for Development

Internal development builds should expose:

- current RSS;
- result-memory usage;
- active sessions;
- active queries;
- metadata query count;
- IPC bytes;
- result cache hit rate.

This is development instrumentation, not product telemetry.

## 20. Explicitly Deferred

- AI assistant;
- schema diagrams;
- MySQL support;
- plugin system;
- sync between machines;
- cloud connection sharing;
- auto-update;
- telemetry;
- full semantic SQL parser;
- PostgreSQL portal-based paging;
- automatic spill-to-disk for interactive results;
- ClickHouse experimental transactions.
