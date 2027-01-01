# SonicDB

A free desktop SQL workbench for PostgreSQL, ClickHouse and Amazon Redshift on macOS.
Supports Apple Silicon and Intel. No SonicDB account is required.

SonicDB is not notarized by Apple. macOS or your organization may block it.
[Installation options](docs/install.md) · [Latest release](https://github.com/mkakim95/sonicdb-releases/releases/latest) · [First query](docs/quick-start.md)

![SQL editor and PostgreSQL results for a customer order query](docs/screenshots/workbench.png)

## Work with a database

- Connect directly, through SSH or through AWS and Kubernetes routes. Use read-only profiles and private tabs for sensitive work.
- Write SQL with completion, named parameters and JOIN suggestions. Keep an independent session in each tab.
- Explore relationships, edit supported PostgreSQL tables and export results to CSV, JSON, XLSX, Markdown or SQL.
- Inspect active queries, PostgreSQL blockers and graphical execution plans.

[User guide](docs/user-guide.md) · [Release notes](CHANGELOG.md) · [Build and test](docs/development.md) · [Publish a release](docs/releasing.md)

## Explore relationships

Open **ER Diagram** from a table or schema to see incoming and outgoing foreign keys.

![Orders linked to customers and line items in the ER diagram](docs/screenshots/relationships.png)

## Read a query plan

In PostgreSQL, **Run EXPLAIN ANALYZE** executes the query again. Use it only when safe. Choose **Graph** to inspect the plan.

![PostgreSQL graph with Sort and Hash Join nodes](docs/screenshots/explain.png)

## Privacy and support

Connection passwords use macOS Keychain. Ordinary SQL drafts and history can contain sensitive text. [Private tabs](docs/user-guide.md#private-sql-tabs) skip draft recovery and history. The installed app checks GitHub for updates.

[Report a bug or request a feature](https://github.com/mkakim95/sonicdb/issues/new/choose). Reports are public. Remove credentials, queries, results and identifying information before posting.

## License

Free for personal and commercial use under the [MIT license](LICENSE). [Third-party notices](THIRD_PARTY_NOTICES.md) apply to bundled components.
