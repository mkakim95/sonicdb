# SonicDB 0.1.6 — Everyday UX

## Purpose

Follow one investigation from finding a table to refining a filter, checking another query and returning to the same row. Preserve the user's place without keeping extra result sets alive or running SQL implicitly.

## Acceptance scenarios

| ID | User action | Expected behavior |
| --- | --- | --- |
| A | Select row 202 in a long table, open Inspector, draft WHERE and ORDER BY, visit another tab and return. | Both scroll axes, selection, Inspector visibility and width, and both drafts return. The applied SQL remains unchanged. A different result never inherits row coordinates. |
| B | Open a table at 1280×800, default scale, standard 500-row page. | At least 12 complete rows fit. Use **Show SQL** to inspect or edit the generated query. Open a new SQL tab while results are expanded and start typing immediately. Returning restores the table layout. |
| C | Start with `status = 'NEW' OR priority > 5`, then add a customer from a cell. | **Add to filter (AND)** groups the old condition. OR, exclusion, both NULL checks and selected-value IN are available. Replace stays explicit. Recent filters and undo work within that table tab. |
| D | Favorite a table, open another one, press the Go to table shortcut without typing. | Favorites precede recently opened objects in the selected scope. Both are reachable from the sidebar. Keyboard selection opens the correct connection and database. A renamed profile remains usable, a changed target never silently opens. |
| E | While investigating a query, choose **New console on current connection**. | A blank, focused SQL tab inherits the verified destination. First execution uses an independent session. The original transaction, SQL and results remain untouched. The ordinary new-tab command still opens unbound. |

## Proposed defaults for this release

- Keep result positions, clause drafts, the last ten distinct nonempty filters per live table tab and the last ten distinct opened relations per profile in memory. A restart keeps existing workspace persistence for applied SQL and table pages. Favorites persist locally, with up to 100 per profile. Do not write a second history of SQL or values.
- Remember layout choices per open tab. Preserve the existing reload preference for the active SQL tab. New SQL tabs show the editor, new table tabs start compact. Keep existing column width, pin and visibility behavior. Inspector restoration covers the selected cell and panel geometry. Unsaved edits remain under the existing edit protections.
- Preserve direct single-cell replacement when no draft is pending. New compound operations stage the expression for review. Undo and history restore a draft. Explicit Apply or Enter executes it. Clearing an unapplied draft must be reversible.
- Use the current session database for a connected ClickHouse console after a confirmed USE. For ClickHouse Open Data use the table's database from its qualified relation. Require an explicit destination if the connection has become ambiguous.
- Use English for product text, documentation, code comments and test descriptions. Keep existing read-only checks, pending-edit guards, metadata permissions and explicit Load data after workspace restore.

## Boundaries

The target is the existing Vue workbench and Tauri commands. No new database engine, global SQL history, column drag-and-drop, shared session, cloud sync or workspace format migration is needed. Delivery here means a tested implementation ready for release review. Version changes, signing, installation and publication are separate operations.
