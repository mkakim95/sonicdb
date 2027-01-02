# SonicDB release notes

## 0.1.8

- Autocomplete offers common SQL keywords first: `sel` starts with SELECT and `fr` with FROM. Tables and columns keep their place in the list.
- Complete and highlight more keywords in Amazon Redshift and ClickHouse, including OFFSET, TRUNCATE, OVER and PARTITION. Redshift also gains EXPLAIN, ILIKE and MERGE, and ClickHouse gains RANGE, WINDOW and INDEX.
- The Dark and Light themes now match the blue SonicDB icon. Gold marks Run, and red marks Stop, danger and production. Umber keeps its own palette.
- Context menus use drawn icons, dropdowns line up with the fields beside them, and a running query shows how to stop it.

Profiles, Keychain service and storage formats are unchanged from 0.1.7. Save important SQL files before updating. macOS may request Keychain access again.

## 0.1.7

- Install the universal macOS app from a disk image or ZIP with a matching SHA-256 file. The app is not notarized by Apple. Device policies may block it.
- Find the version and copy a public GitHub issue link under Settings → Help and feedback. No diagnostics are sent.
- Read the [first query guide](https://github.com/mkakim95/sonicdb/blob/main/docs/quick-start.md). MIT and third-party notices are included with the app.

From 0.1.6, save important SQL files and back up local data before using Updates. Signed in-app updates use the same key. Profiles, Keychain service and storage formats are unchanged. macOS may request Keychain access again.

## 0.1.6

- Open a private SQL tab with the lock next to the new tab button. You can also make tabs private for an entire connection. Private tabs skip automatic draft recovery, Reopen Closed Tab and query history. Save important work explicitly before quitting.
- Clear local drafts in Settings without closing your editors. In History, choose how long to keep recorded statements across all connections. The default remains 90 days. Reducing this period can immediately delete older entries.
- New manual PostgreSQL and ClickHouse connections verify the server certificate and hostname by default. ClickHouse starts on HTTPS port 8443. Existing profiles keep their TLS settings. For a local server without TLS, turn off Use SSL explicitly.
- Explore relationships in ER diagrams, chart query results and inspect graphical EXPLAIN plans. Use table favorites, recent filters, SQL templates, JOIN suggestions and PostgreSQL enum completions.
- Inspect PostgreSQL blockers, table sizes, vacuum health and slow queries. Session termination requires database privileges and confirmation.

### Upgrading from 0.1.5

Save important SQL files before updating. Keep a backup of your local data with SonicDB closed. The release uses the same application data directory and Keychain service. macOS may ask for Keychain permission again. Development builds now use separate storage.

Privacy controls apply to subsequent work. Review earlier history, saved queries and files separately. Private tabs cannot prevent a database server from logging SQL. Previous versions do not enforce private profiles or custom retention periods. If an update fails, keep your backup and avoid opening newer data with an older build. A full downgrade is unsupported.
