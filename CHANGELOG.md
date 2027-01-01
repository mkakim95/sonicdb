# SonicDB release notes

## 0.1.6

- Open a private SQL tab with the lock next to the new tab button. You can also make tabs private for an entire connection. Private tabs skip automatic draft recovery, Reopen Closed Tab and query history. Save important work explicitly before quitting.
- Clear local drafts in Settings without closing your editors. In History, choose how long to keep recorded statements across all connections. The default remains 90 days. Reducing this period can immediately delete older entries.
- New manual PostgreSQL and ClickHouse connections verify the server certificate and hostname by default. ClickHouse starts on HTTPS port 8443. Existing profiles keep their TLS settings. For a local server without TLS, turn off Use SSL explicitly.
- Explore relationships in ER diagrams, chart query results and inspect graphical EXPLAIN plans. Use table favorites, recent filters, SQL templates, JOIN suggestions and PostgreSQL enum completions.
- Inspect PostgreSQL blockers, table sizes, vacuum health and slow queries. Session termination requires database privileges and confirmation.

### Upgrading from 0.1.5

Save important SQL files before updating. Keep a backup of your local data with SonicDB closed. The release uses the same application data directory and Keychain service. macOS may ask for Keychain permission again. Development builds now use separate storage.

Privacy controls apply to subsequent work. Review earlier history, saved queries and files separately. Private tabs cannot prevent a database server from logging SQL. Previous versions do not enforce private profiles or custom retention periods. If an update fails, keep your backup and avoid opening newer data with an older build. A full downgrade is unsupported.
