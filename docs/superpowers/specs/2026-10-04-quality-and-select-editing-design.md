# Data workflow correctness and contract coverage

The user approved implementation of review items 1–6 on 2026-10-04.

## Outcomes

1. Applying WHERE preserves an unapplied ORDER BY draft, and applying ORDER BY preserves an unapplied WHERE draft. Changing the owning table or tab resets both drafts.
2. Generated table pages offer ordering by a usable row key. An arbitrary ORDER BY is not presented as proof of a unique order. Key discovery is on demand, and generated SQL always shows the full order. No snapshot consistency is promised across concurrent writes.
3. Disposable database CI executes live SELECT editing, transaction, cancellation, and SSH/TLS tests. Keychain tests remain a separate macOS-only command.
4. Local checks generate IPC types before checking TypeScript, detect stale committed generated files, and provide checked command arguments and typed mock boundaries. Existing wire names and null/optional semantics remain compatible.
5. A typed edit context centralizes route, source, result ownership, and edit eligibility. Rerun, reconnect, read-only, and result changes cannot transfer a draft to another relation or silently replace its original row version.
6. Hand-written SELECT results support updates for a single ordinary or partitioned PostgreSQL table with a usable projected row key, including WHERE, ORDER BY, LIMIT, and OFFSET. JOIN, CTE, grouping, expressions in projections, aliases, DISTINCT, locking, and multiple statements remain excluded. Visible rows and hidden row versions must come from the same statement. Apply reruns exactly the original SELECT.

## Constraints

- Product UI, documentation, comments, and test descriptions use English.
- PostgreSQL and ClickHouse retain their existing transport, result limits, cancellation, transaction, and safety contracts.
- No new product dependency is required.
- Read-only profiles, views, incomplete results, and results without reliable row versions stay read-only.
- Key values remain exact strings, never JavaScript numbers.
- No push, merge, deployment, or branch deletion is part of this implementation request.

## Validation

Use focused frontend/Rust regressions and WebKit acceptance for the changed flows, then run the existing complete checks. Run live database tests against disposable services when Docker is available. Distinguish local passing checks from CI execution and native-app validation.
