# SonicDB 0.1.7 — SQL Productivity

## Outcome

A developer can build a parameterized query from a table or diagram, fill in a verified join, expand its output columns and refine a predicate without leaving the editor. Every operation produces editable text. Execution remains a separate user action.

## Acceptance scenarios

| ID | Action | Observable result |
| --- | --- | --- |
| A | Type `sel`, `ins`, `upd` or `cte` at a statement start and press Tab, including offline. | A built-in template expands. Tab and Shift+Tab traverse fields, Escape exits. One immediate undo restores the abbreviation. Ordinary indentation and completion still work. |
| B | Use **Generate SQL** on a table in a different database. | An independent console opens in that database with quoted identifiers and recognized parameters. The original tab and transaction are unchanged. No statement is submitted. |
| C | Request **Expand wildcard** on `o.*` or a single-source `*`. | The projection shows the visible catalog columns in order. The command preserves aliases, comments and other statements. Ambiguous or incomplete expansions leave SQL untouched and explain why. |
| D | Complete `JOIN users u ON ` after `FROM orders o`. | Suggest `o.user_id = u.id` only for a declared, readable relationship. Show distinct choices for billing and shipping references. Include every key pair in a composite constraint. |
| E | Choose **Generate JOIN** from a table or select connected relationships in an ER diagram. | A new console contains a qualified SELECT with stable, distinct table aliases. The selected constraints determine every ON predicate. No invisible intermediate tables are introduced. |
| F | Request completion after `WHERE o.status = ` for a PostgreSQL enum. | Offer catalog labels in declaration order as escaped SQL literals. No row sampling. Unknown types, ambiguous bindings and unsupported engines retain normal completion. |

## Proposed support matrix

| Capability | PostgreSQL | ClickHouse | Redshift |
| --- | --- | --- | --- |
| SELECT template and CTE, alias suggestions, column listing and COUNT | Yes | Yes | Yes on catalog-backed routes |
| INSERT and UPDATE templates | Both | INSERT only | Both |
| Generated INSERT | Writable ordinary table | Writable ordinary table with known column flags | Writable internal table with reliable flags |
| Generated SELECT, UPDATE and DELETE by primary key | Verified primary row key | Unavailable | Unavailable |
| JOIN completion and generated joins | Declared foreign keys | Unavailable | Declared relationships, labeled informational |
| Enum value completion | Direct scalar enum columns | Unavailable | Unavailable |

Use the existing engine and route capabilities. Redshift Data API profiles without catalog access retain local language features only. Read-only connections keep read actions. Generated write actions and write templates are hidden on known read-only profiles. Server permissions still apply.

## Interaction decisions

- Template expansion is explicit. Supply the four built-ins first. No custom template manager, new settings or automatic text rewrites.
- Offer aliases as an additional completion, for example `orders AS o`. Ordinary relation completion keeps its existing insertion behavior.
- **Generate SQL** contains **SELECT with columns**, **COUNT**, **SELECT by primary key**, **INSERT**, **UPDATE by primary key**, **DELETE by primary key** and **JOIN related tables…** where supported. Keep **SELECT * in console** as the fast path. Generate named placeholders, never sample values. Omit generated, identity-always and defaulted fields by default on INSERT.
- Expand a qualified star in a simple join or an unqualified star with exactly one base relation. Guard against partial metadata, derived sources, star modifiers and semantics-changing rewrites. Where engine settings or column privileges can affect `*`, describe the action as listing visible columns and preview the resulting projection.
- Support direct declared joins in either direction and explicit self-joins with distinct aliases. For multi-table diagram generation, users choose a connected, acyclic set of relationships with one edge per added table. Start with INNER JOIN. Do not infer relationships from similar names.
- Start enum completion with `=`, `<>` and `!=` before an unquoted value. Keep the editor's existing suppression inside strings, comments and dollar-quoted bodies. Use Ctrl+Space at the empty value or ON position. Typing a prefix may narrow the choices.

## Release boundaries

Reuse Everyday UX console focus, workspace restore and query safety. Only the bounded PostgreSQL enum-label lookup needs a new IPC command. Preserve existing completion limits and metadata-only connections. The plan covers development and verification. Publishing, version changes, installation and changes to external databases are separate decisions.
