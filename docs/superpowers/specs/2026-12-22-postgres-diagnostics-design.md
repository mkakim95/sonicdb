# SonicDB — PostgreSQL Diagnostics

Status: design approved on 2026-12-22 (approach A). PostgreSQL behaviour below was checked against its documentation and sources, not yet against a live server.

## Purpose

The Session monitor shows who blocks whom, but it can only cancel a running query. A blocker that sits `idle in transaction` has no running query, so today the user has to leave the app to resolve it. The user also cannot see which queries cost the most or which tables are large or bloated. This work lets a PostgreSQL user go from "the database is slow" to the cause, and end a blocking session, without leaving the monitor.

## Acceptance scenarios

| ID | User action | Expected behavior |
| --- | --- | --- |
| A | In **Blocking sessions**, choose **Terminate session** on an idle blocker and confirm. | The blocker's connection closes, its transaction rolls back, and the blocked query continues. |
| B | Confirm termination after the blocker has already committed, even if the same connection has started a new transaction. | No signal is sent. The monitor says the session has changed. |
| C | Open **Slow queries** on a server with `pg_stat_statements`. | Up to 100 statements from the profile's database, by total time. Switching to mean time or calls re-ranks on the server, not only within the visible rows. |
| D | Choose **Open in console** on a slow query with `$1`. | A new console on the same connection and database holds the text. Nothing runs. Run asks for the values. |
| E | Open **Slow queries** where the extension is missing, not preloaded, or unreadable. | Each case has its own explanation. The app installs nothing. |
| F | Open **Tables** while another session holds an exclusive lock on one table. | The list appears within a few seconds with sizes marked **Estimated**. The explorer keeps working. |

## Approaches considered

- **A. Extend the Diagnostics tab. Chosen.** The connection route, row limits, visibility notices and confirmation flow already exist there.
- **B. Prepared SQL opened in a console.** Cheapest, and the grid gives sorting and export for free. Rejected because missing extensions and privileges would surface as raw server errors, and termination still needs the monitor.
- **C. A separate database health tab.** More room, but a new surface for two lists.

## Design

### Terminate session

- Offered on each blocker in **Blocking sessions** and on each row in **Long transactions**. A waiting session keeps **Cancel query** only.
- The confirmation names the user and PID and says that the connection closes and any open transaction is rolled back.
- Before the signal, the server matches PID, user, connection start and transaction start. A finished transaction no longer holds the lock, so a mismatch sends nothing.
- The request uses the monitor's open metadata connection. A server that has run out of connection slots is exactly where this is needed, and a new connection could fail there. A refusal by the server is a normal outcome, not an error, because an error closes that connection.
- Not offered, and refused by the backend, on read-only profiles. The backend reads the saved profile for this, because an open metadata connection does not track the read-only setting.
- Not offered for background processes, prepared transactions, or sessions whose details the account cannot see.

### Slow queries

- Source: `pg_stat_statements`, limited to the profile's database. Orders: **Total time** (default), **Mean time**, **Calls**.
- Each row shows user, calls, total time, mean time, rows and the SQL. The section says how long the statistics have been collected, when the server reports it.
- The extension may live in any schema, and its column names depend on the extension version, not the server version. Both are read from the catalog.
- SQL passes through the same password redaction as query history. Text is read up to 16,384 characters. **Open in console** is offered only when the text is complete, visible and not redacted.
- Without `pg_read_all_stats`, other users' text is hidden, and the section says so.

### Tables

- Ordinary tables, partitions and materialized views in the profile's database, up to 100. Orders: **Size** (default), **Dead rows**.
- Each row shows total size, index size, live and dead rows with the dead share, and the age of the last vacuum and analyze, whether manual or automatic. A table is marked when autovacuum is off for it or for the whole server.
- Exact sizes take a shared lock on every table and wait behind an exclusive one. The read allows 1 second per lock and 5 seconds in total. After that it falls back to catalog estimates, which take no table locks, and marks them **Estimated**. A table with no estimate shows **Size unknown**.
- Row counts are PostgreSQL's own statistics and are labelled as estimates.

### Refresh

**Slow queries** and **Tables** refresh only on demand. Each read of `pg_stat_statements` loads its whole query text file, and exact sizes touch every table's files. The other sections keep the five-second refresh.

## Constraints

- English for all product text, documentation, comments and test descriptions.
- At most 100 rows per section, with the existing truncation notice.
- No new dependencies. Command contracts stay generated from Rust.
- No application rows are read, and no server setting is changed.

## Not included

Running VACUUM or ANALYZE, unused indexes, transaction ID wraparound, resetting statistics, terminating from **Active queries**, and changes for ClickHouse or Redshift.
