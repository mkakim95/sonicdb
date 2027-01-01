//! Durable query history. It has its own file rather than a table inside the
//! metadata cache: that cache is discardable by design, is keyed by a
//! connection's target so a changed bastion or role drops it, and holds no SQL
//! at all. History is the opposite on every count.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::{path::Path, time::Duration};

/// History a season old is not recall, it is residue.
pub const RETENTION: Duration = Duration::from_secs(90 * 24 * 60 * 60);
/// What a page carries per entry. The full text is fetched by id on recall.
pub const PREVIEW_BYTES: usize = 4096;
/// Entries per page. One page of previews is bounded at 400 KiB by the cap above.
pub const PAGE: usize = 100;
/// A longer needle is a mistake, not a search.
pub const MAX_FILTER: usize = 256;
/// A server error kept beside the entry that caused it.
const MAX_ERROR_SUMMARY: usize = 1024;

pub const STORAGE_ERROR: &str = "Query history is unavailable.";

/// Per profile. Both bounds evict oldest-first; neither ever truncates stored
/// SQL, because a recalled query that no longer runs is worse than one the
/// store honestly forgot.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub entries: usize,
    pub sql_bytes: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            entries: 2_000,
            sql_bytes: 16 * 1024 * 1024,
        }
    }
}

/// One submission, as the session manager reported it.
#[derive(Debug)]
pub struct NewEntry {
    pub profile: String,
    pub database: String,
    pub target_key: Option<String>,
    pub sql: String,
    pub started_at_ms: u64,
    pub duration_ms: u64,
    pub status: &'static str,
    pub rows_seen: u64,
    pub error_summary: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct HistoryEntry {
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub id: i64,
    pub profile_id: String,
    pub database: String,
    pub target_key: Option<String>,
    pub sql_preview: String,
    pub sql_truncated: bool,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub started_at_ms: u64,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub duration_ms: u64,
    pub status: String,
    // Decimal text, as `QueryOutcome` already sends it: a row count must not
    // round on its way through JavaScript.
    pub rows_seen: String,
    pub error_summary: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct HistoryPage {
    pub entries: Vec<HistoryEntry>,
    /// Pass back as `before`. `None` when the end has been reached.
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub next_cursor: Option<i64>,
}

/// `id` is `AUTOINCREMENT` so it never repeats, not even after the last entry
/// is cleared: a page cursor a dialog is still holding must not address a
/// different submission than the one it saw.
const SCHEMA: &str = "\
BEGIN IMMEDIATE;\
CREATE TABLE query_history (\
id INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, \
database TEXT NOT NULL, sql TEXT NOT NULL, started_at_ms INTEGER NOT NULL, \
duration_ms INTEGER NOT NULL, status TEXT NOT NULL, rows_seen INTEGER NOT NULL, \
error_summary TEXT, target_key TEXT);\
CREATE INDEX query_history_recent ON query_history (profile, id DESC);\
PRAGMA user_version = 3;\
COMMIT;";

// Backfill once for existing databases. The covering index keeps the SQL
// bodies off the retention path on every subsequent append.
const ADD_RETENTION_INDEXES: &str = "\
BEGIN IMMEDIATE;\
ALTER TABLE query_history ADD COLUMN sql_bytes INTEGER NOT NULL DEFAULT 0;\
UPDATE query_history SET sql_bytes = LENGTH(CAST(sql AS BLOB));\
DROP INDEX IF EXISTS query_history_recent;\
CREATE INDEX query_history_recent ON query_history (profile, id DESC, sql_bytes);\
CREATE INDEX query_history_expiry ON query_history (started_at_ms);\
PRAGMA user_version = 4;\
COMMIT;";

const COLUMNS: &str =
    "id, profile, database, %TEXT%, started_at_ms, duration_ms, status, rows_seen, error_summary, target_key";

pub struct HistoryStore {
    db: Connection,
    limits: Limits,
}

impl HistoryStore {
    /// Open the store, creating it on first use, and sweep entries past the
    /// retention window. The history worker holds the connection for later use.
    pub fn open(directory: &Path, now_ms: u64) -> Result<Self, String> {
        std::fs::create_dir_all(directory).map_err(|_| STORAGE_ERROR)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| STORAGE_ERROR)?;
        }
        let path = directory.join("history.sqlite3");
        let mut options = std::fs::OpenOptions::new();
        options.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(&path).map_err(|_| STORAGE_ERROR)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
                .map_err(|_| STORAGE_ERROR)?;
        }
        let db = Connection::open(path).map_err(|_| STORAGE_ERROR)?;
        db.busy_timeout(Duration::from_secs(3))
            .map_err(|_| STORAGE_ERROR)?;
        // Deleting a row ordinarily leaves its bytes in a free page until
        // something else overwrites them. This file is nothing but the SQL a
        // user asked to be rid of, so deletion overwrites it.
        db.pragma_update(None, "secure_delete", "ON")
            .map_err(|_| STORAGE_ERROR)?;
        let mut version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|_| STORAGE_ERROR)?;
        match version {
            0 => {
                db.execute_batch(SCHEMA).map_err(|_| STORAGE_ERROR)?;
                version = 3;
            }
            1 => {
                db.execute_batch("BEGIN IMMEDIATE; ALTER TABLE query_history ADD COLUMN target_key TEXT; PRAGMA user_version = 2; COMMIT;").map_err(|_| STORAGE_ERROR)?;
                redact_stored(&db)?;
                version = 3;
            }
            2 => {
                redact_stored(&db)?;
                version = 3;
            }
            3 | 4 => (),
            // A file a later version wrote is left alone rather than rewritten
            // under a schema this build happens to expect.
            _ => return Err(STORAGE_ERROR.into()),
        }
        if version == 3 {
            db.execute_batch(ADD_RETENTION_INDEXES)
                .map_err(|_| STORAGE_ERROR)?;
        }
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS history_settings (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            days INTEGER NOT NULL CHECK (days BETWEEN 1 AND 365)
        )",
        )
        .map_err(|_| STORAGE_ERROR)?;
        let store = Self {
            db,
            limits: Limits::default(),
        };
        store.sweep(now_ms)?;
        Ok(store)
    }

    #[cfg(test)]
    pub fn with_limits(mut self, limits: Limits) -> Self {
        self.limits = limits;
        self
    }

    pub fn retention_days(&self) -> Result<u32, String> {
        self.db
            .query_row(
                "SELECT COALESCE((SELECT days FROM history_settings WHERE id=1), ?1)",
                [RETENTION.as_secs() / 86_400],
                |row| row.get(0),
            )
            .map_err(|_| STORAGE_ERROR.into())
    }

    pub fn set_retention(&self, days: u32, now_ms: u64) -> Result<(), String> {
        if !(1..=365).contains(&days) {
            return Err("Choose a history retention period from 1 to 365 days.".into());
        }
        let tx = self.db.unchecked_transaction().map_err(|_| STORAGE_ERROR)?;
        tx.execute(
            "INSERT OR REPLACE INTO history_settings (id, days) VALUES (1, ?1)",
            [days],
        )
        .map_err(|_| STORAGE_ERROR)?;
        self.sweep(now_ms)?;
        tx.commit().map_err(|_| STORAGE_ERROR.into())
    }

    pub fn sweep(&self, now_ms: u64) -> Result<(), String> {
        let cutoff = now_ms.saturating_sub(u64::from(self.retention_days()?) * 86_400_000) as i64;
        // The common case is an indexed read. Only start a write transaction
        // when there are entries to remove.
        let expired = self
            .db
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM query_history WHERE started_at_ms < ?1)")
            .and_then(|mut statement| statement.query_row([cutoff], |row| row.get::<_, bool>(0)))
            .map_err(|_| STORAGE_ERROR)?;
        if expired {
            self.db
                .execute(
                    "DELETE FROM query_history WHERE started_at_ms < ?1",
                    [cutoff],
                )
                .map_err(|_| STORAGE_ERROR)?;
        }
        Ok(())
    }

    /// Append one submission and enforce the profile's bounds.
    pub fn append(&self, entry: NewEntry) -> Result<(), String> {
        let summary = entry
            .error_summary
            .as_deref()
            .map(|text| cut(text, MAX_ERROR_SUMMARY));
        let transaction = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )
        .map_err(|_| STORAGE_ERROR)?;
        transaction
            .execute(
                "INSERT INTO query_history (profile, database, sql, started_at_ms, duration_ms, \
                 status, rows_seen, error_summary, target_key, sql_bytes) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    entry.profile,
                    entry.database,
                    entry.sql,
                    entry.started_at_ms as i64,
                    entry.duration_ms as i64,
                    entry.status,
                    // SQLite integers are 64-bit and signed. A row count round
                    // trips through the same 64 bits exactly, and nothing here
                    // orders or compares the column.
                    entry.rows_seen as i64,
                    summary,
                    entry.target_key,
                    entry.sql.len() as i64,
                ],
            )
            .map_err(|_| STORAGE_ERROR)?;
        let (mut count, mut bytes): (i64, i64) = transaction
            .query_row(
                "SELECT COUNT(*), SUM(sql_bytes) FROM query_history WHERE profile = ?1",
                [&entry.profile],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|_| STORAGE_ERROR)?;
        let entries_limit = self.limits.entries as i64;
        let bytes_limit = self.limits.sql_bytes as i64;
        if count > 1 && (count > entries_limit || bytes > bytes_limit) {
            let oldest_to_remove = {
                let mut statement = transaction
                    .prepare_cached(
                        "SELECT id, sql_bytes FROM query_history WHERE profile = ?1 ORDER BY id",
                    )
                    .map_err(|_| STORAGE_ERROR)?;
                let mut rows = statement
                    .query([&entry.profile])
                    .map_err(|_| STORAGE_ERROR)?;
                let mut last = None;
                // Keep at least the newest entry even if it exceeds the budget.
                while count > 1 && (count > entries_limit || bytes > bytes_limit) {
                    let row = rows
                        .next()
                        .map_err(|_| STORAGE_ERROR)?
                        .ok_or(STORAGE_ERROR)?;
                    last = Some(row.get::<_, i64>(0).map_err(|_| STORAGE_ERROR)?);
                    count -= 1;
                    bytes -= row.get::<_, i64>(1).map_err(|_| STORAGE_ERROR)?;
                }
                last
            };
            if let Some(id) = oldest_to_remove {
                transaction
                    .execute(
                        "DELETE FROM query_history WHERE profile = ?1 AND id <= ?2",
                        params![entry.profile, id],
                    )
                    .map_err(|_| STORAGE_ERROR)?;
            }
        }
        transaction.commit().map_err(|_| STORAGE_ERROR)?;
        Ok(())
    }

    /// One page of entries, newest first. `profile` narrows to one connection,
    /// `filter` is a case-insensitive substring of the SQL, and `before` is the
    /// cursor a previous page returned.
    #[cfg(test)]
    pub fn page(
        &self,
        profile: Option<&str>,
        filter: &str,
        before: Option<i64>,
    ) -> Result<HistoryPage, String> {
        self.filtered_page(profile, filter, before, None)
    }
    pub fn filtered_page(
        &self,
        profile: Option<&str>,
        filter: &str,
        before: Option<i64>,
        status: Option<&str>,
    ) -> Result<HistoryPage, String> {
        if filter.len() > MAX_FILTER {
            return Err(format!("Search for at most {MAX_FILTER} characters."));
        }
        let mut entries = if filter.is_empty() {
            // Only a bounded head of each statement is read. `substr` counts
            // characters and a character is at least one byte, so a head of
            // `PREVIEW_BYTES + 1` characters always covers the preview and
            // always outgrows it when the statement itself is longer — which
            // is how truncation is detected without reading the whole text.
            let sql = format!(
                "SELECT {} FROM query_history WHERE (?1 IS NULL OR profile = ?1) \
                 AND (?2 IS NULL OR id < ?2) AND (?5 IS NULL OR status = ?5) ORDER BY id DESC LIMIT ?3",
                COLUMNS.replace("%TEXT%", "substr(sql, 1, ?4)")
            );
            let mut statement = self.db.prepare(&sql).map_err(|_| STORAGE_ERROR)?;
            let rows = statement
                .query_map(
                    params![
                        profile,
                        before,
                        (PAGE + 1) as i64,
                        (PREVIEW_BYTES + 1) as i64,
                        status
                    ],
                    read,
                )
                .map_err(|_| STORAGE_ERROR)?;
            rows.map(|row| {
                row.map(Raw::into_entry)
                    .map_err(|_| STORAGE_ERROR.to_string())
            })
            .collect::<Result<Vec<_>, _>>()?
        } else {
            // SQLite folds case for ASCII alone and this build has no ICU, so
            // matching happens here, over rows the per-profile bounds keep small.
            let needle = filter.to_lowercase();
            let sql = format!(
                "SELECT {} FROM query_history WHERE (?1 IS NULL OR profile = ?1) \
                 AND (?2 IS NULL OR id < ?2) AND (?3 IS NULL OR status = ?3) ORDER BY id DESC",
                COLUMNS.replace("%TEXT%", "sql")
            );
            let mut statement = self.db.prepare(&sql).map_err(|_| STORAGE_ERROR)?;
            let rows = statement
                .query_map(params![profile, before, status], read)
                .map_err(|_| STORAGE_ERROR)?;
            let mut matched = Vec::new();
            for row in rows {
                let raw = row.map_err(|_| STORAGE_ERROR)?;
                if raw.text.to_lowercase().contains(&needle) {
                    matched.push(raw.into_entry());
                    if matched.len() > PAGE {
                        break;
                    }
                }
            }
            matched
        };
        // One entry past the page proves there is a next one; it is the cursor
        // that is returned, never the extra entry.
        let next_cursor = if entries.len() > PAGE {
            entries.truncate(PAGE);
            entries.last().map(|entry| entry.id)
        } else {
            None
        };
        Ok(HistoryPage {
            entries,
            next_cursor,
        })
    }

    /// The full SQL of one entry, for recall and copy.
    pub fn sql(&self, id: i64) -> Result<String, String> {
        self.db
            .query_row("SELECT sql FROM query_history WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .optional()
            .map_err(|_| STORAGE_ERROR)?
            .ok_or_else(|| "That history entry is no longer stored.".into())
    }

    /// Forget one profile's entries, or every entry. Returns how many went.
    pub fn clear(&self, profile: Option<&str>) -> Result<usize, String> {
        match profile {
            Some(profile) => self
                .db
                .execute("DELETE FROM query_history WHERE profile = ?1", [profile]),
            None => self.db.execute("DELETE FROM query_history", []),
        }
        .map_err(|_| STORAGE_ERROR.into())
    }
}

/// Old rows have no engine. Clean conservatively under both lexical rules,
/// keeping the migration atomic and leaving unrelated row metadata intact.
fn redact_stored(db: &Connection) -> Result<(), String> {
    use crate::{connections::model::Engine, queries::redact::for_history};
    let transaction =
        rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)
            .map_err(|_| STORAGE_ERROR)?;
    let mut changed = false;
    {
        // Do not prefilter by SQL keywords: even "password" can be split
        // across PostgreSQL continuation segments. The redactor owns that test.
        let mut statement = transaction
            .prepare("SELECT id, sql FROM query_history")
            .map_err(|_| STORAGE_ERROR)?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|_| STORAGE_ERROR)?;
        for row in rows {
            let (id, sql) = row.map_err(|_| STORAGE_ERROR)?;
            let cleaned = for_history(&for_history(&sql, &Engine::PostgreSql), &Engine::ClickHouse);
            if cleaned != sql {
                transaction
                    .execute(
                        "UPDATE query_history SET sql = ?1 WHERE id = ?2",
                        params![cleaned, id],
                    )
                    .map_err(|_| STORAGE_ERROR)?;
                changed = true;
            }
        }
    }
    transaction
        .pragma_update(None, "user_version", 3)
        .map_err(|_| STORAGE_ERROR)?;
    transaction.commit().map_err(|_| STORAGE_ERROR)?;
    if changed {
        // secure_delete is enabled before migration; vacuum also rewrites any
        // free pages rather than leaving old credential bytes in the file.
        db.execute_batch("VACUUM").map_err(|_| STORAGE_ERROR)?;
    }
    Ok(())
}

/// One stored row, before its text is cut down to a preview.
struct Raw {
    id: i64,
    profile: String,
    database: String,
    text: String,
    started_at_ms: i64,
    duration_ms: i64,
    status: String,
    rows_seen: i64,
    error_summary: Option<String>,
    target_key: Option<String>,
}

fn read(row: &rusqlite::Row) -> rusqlite::Result<Raw> {
    Ok(Raw {
        id: row.get(0)?,
        profile: row.get(1)?,
        database: row.get(2)?,
        text: row.get(3)?,
        started_at_ms: row.get(4)?,
        duration_ms: row.get(5)?,
        status: row.get(6)?,
        rows_seen: row.get(7)?,
        error_summary: row.get(8)?,
        target_key: row.get(9)?,
    })
}

impl Raw {
    fn into_entry(self) -> HistoryEntry {
        let sql_preview = cut(&self.text, PREVIEW_BYTES);
        HistoryEntry {
            id: self.id,
            profile_id: self.profile,
            sql_truncated: sql_preview.len() < self.text.len(),
            sql_preview,
            database: self.database,
            started_at_ms: self.started_at_ms as u64,
            duration_ms: self.duration_ms as u64,
            status: self.status,
            rows_seen: (self.rows_seen as u64).to_string(),
            error_summary: self.error_summary,
            target_key: self.target_key,
        }
    }
}

/// At most `limit` bytes, moved back to a character boundary rather than
/// splitting one.
fn cut(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.into();
    }
    let mut end = limit;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].into()
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_757_000_000_000;
    const PROFILE: &str = "11111111-1111-4111-8111-111111111111";
    const OTHER: &str = "22222222-2222-4222-8222-222222222222";

    fn store(directory: &tempfile::TempDir) -> HistoryStore {
        HistoryStore::open(directory.path(), NOW).unwrap()
    }

    fn entry(profile: &str, sql: &str) -> NewEntry {
        NewEntry {
            profile: profile.into(),
            database: "sonicdb".into(),
            target_key: None,
            sql: sql.into(),
            started_at_ms: NOW,
            duration_ms: 12,
            status: "completed",
            rows_seen: 3,
            error_summary: None,
        }
    }

    #[test]
    fn a_new_file_opens_at_version_four_and_a_later_version_is_refused() {
        let directory = tempfile::tempdir().unwrap();
        let store = store(&directory);
        let version: i64 = store
            .db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 4);
        store.db.execute_batch("PRAGMA user_version = 5").unwrap();
        drop(store);
        assert!(
            HistoryStore::open(directory.path(), NOW).is_err(),
            "a file written by a later version must be refused, not rewritten"
        );
    }

    #[test]
    fn upgrading_old_history_removes_passwords_and_preserves_other_fields() {
        for version in [1, 2] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("history.sqlite3");
            let db = Connection::open(&path).unwrap();
            db.execute_batch(SCHEMA).unwrap();
            if version == 1 {
                db.execute_batch("ALTER TABLE query_history DROP COLUMN target_key")
                    .unwrap();
            }
            db.pragma_update(None, "user_version", version).unwrap();
            let cases = [
                ("CREATE ROLE a PASSWORD 'old-secret'", "old-secret"),
                ("CREATE USER b IDENTIFIED BY 'old\\'secret'", "old\\'secret"),
                ("ALTER ROLE a PASSWORD E'escape-secret'", "escape-secret"),
                (
                    "ALTER ROLE a PASSWORD 'prefix'\n'suffix-secret'",
                    "suffix-secret",
                ),
                ("SELECT 'host=h password = conn-secret'", "conn-secret"),
                ("SELECT 42", ""),
            ];
            for (index, (sql, _)) in cases.iter().enumerate() {
                db.execute("INSERT INTO query_history (id, profile, database, sql, started_at_ms, duration_ms, status, rows_seen, error_summary) VALUES (?1, ?2, 'analytics', ?3, ?4, 17, 'completed', 9, NULL)", params![index + 1, PROFILE, sql, NOW as i64]).unwrap();
            }
            if version == 2 {
                db.execute("UPDATE query_history SET target_key = 'original-route'", [])
                    .unwrap();
            }
            drop(db);

            let store = store(&directory);
            assert_eq!(
                store
                    .db
                    .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                4
            );
            let page = store.page(None, "", None).unwrap();
            assert_eq!(page.entries.len(), cases.len());
            for (index, (original, secret)) in cases.iter().enumerate() {
                let id = index as i64 + 1;
                let cleaned = store.sql(id).unwrap();
                if secret.is_empty() {
                    assert_eq!(cleaned, *original);
                } else {
                    assert!(!cleaned.contains(secret), "{cleaned}");
                    assert!(
                        cleaned.contains(crate::queries::redact::REMOVED)
                            || cleaned == crate::queries::redact::UNREADABLE
                    );
                }
                let entry = page.entries.iter().find(|entry| entry.id == id).unwrap();
                assert_eq!(entry.profile_id, PROFILE);
                assert_eq!(entry.database, "analytics");
                assert_eq!(entry.duration_ms, 17);
                assert_eq!(entry.rows_seen, "9");
                assert_eq!(
                    entry.target_key.as_deref(),
                    (version == 2).then_some("original-route")
                );
            }
            drop(store);
            let bytes = std::fs::read(&path).unwrap();
            for (_, secret) in &cases {
                if !secret.is_empty() {
                    assert!(
                        !bytes
                            .windows(secret.len())
                            .any(|window| window == secret.as_bytes()),
                        "the old password survived in SQLite pages"
                    );
                }
            }
            // A second open has no migration left to run and preserves the result.
            assert_eq!(
                HistoryStore::open(directory.path(), NOW)
                    .unwrap()
                    .page(None, "", None)
                    .unwrap()
                    .entries
                    .len(),
                cases.len()
            );
        }
    }

    #[test]
    fn upgrading_legacy_history_preserves_sql_without_inventing_a_target() {
        let directory = tempfile::tempdir().unwrap();
        let db = Connection::open(directory.path().join("history.sqlite3")).unwrap();
        db.execute_batch("CREATE TABLE query_history (id INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, database TEXT NOT NULL, sql TEXT NOT NULL, started_at_ms INTEGER NOT NULL, duration_ms INTEGER NOT NULL, status TEXT NOT NULL, rows_seen INTEGER NOT NULL, error_summary TEXT); PRAGMA user_version = 1;").unwrap();
        db.execute("INSERT INTO query_history VALUES(1, ?1, 'analytics', 'SELECT 42', ?2, 1, 'completed', 1, NULL)", params![PROFILE, NOW as i64]).unwrap();
        drop(db);
        let store = store(&directory);
        let page = store.page(Some(PROFILE), "", None).unwrap();
        assert_eq!(page.entries.len(), 1);
        assert_eq!(store.sql(page.entries[0].id).unwrap(), "SELECT 42");
        assert!(page.entries[0].target_key.is_none());
        let mut fresh = entry(PROFILE, "SELECT 43");
        fresh.target_key = Some("actual-session-route".into());
        store.append(fresh).unwrap();
        assert_eq!(
            store.page(None, "43", None).unwrap().entries[0]
                .target_key
                .as_deref(),
            Some("actual-session-route")
        );
    }

    #[test]
    fn an_append_round_trips_every_recorded_field() {
        let directory = tempfile::tempdir().unwrap();
        let store = store(&directory);
        store
            .append(NewEntry {
                profile: PROFILE.into(),
                database: "analytics".into(),
                target_key: None,
                sql: "SELECT 1".into(),
                started_at_ms: NOW,
                duration_ms: 42,
                status: "failed",
                rows_seen: 18_446_744_073_709_551_615,
                error_summary: Some("relation \"t\" does not exist".into()),
            })
            .unwrap();
        let page = store.page(None, "", None).unwrap();
        assert_eq!(page.next_cursor, None);
        let [entry] = &page.entries[..] else {
            panic!("expected exactly one entry, got {}", page.entries.len())
        };
        assert_eq!(entry.profile_id, PROFILE);
        assert_eq!(entry.database, "analytics");
        assert_eq!(entry.sql_preview, "SELECT 1");
        assert!(!entry.sql_truncated);
        assert_eq!(entry.started_at_ms, NOW);
        assert_eq!(entry.duration_ms, 42);
        assert_eq!(entry.status, "failed");
        assert_eq!(entry.rows_seen, "18446744073709551615");
        assert_eq!(
            entry.error_summary.as_deref(),
            Some("relation \"t\" does not exist")
        );
        assert_eq!(store.sql(entry.id).unwrap(), "SELECT 1");
    }

    #[test]
    fn the_entry_bound_evicts_oldest_first_and_the_byte_bound_evicts_on_one_huge_statement() {
        let directory = tempfile::tempdir().unwrap();
        let store = store(&directory).with_limits(Limits {
            entries: 3,
            sql_bytes: 4096,
        });
        for index in 0..5 {
            store
                .append(entry(PROFILE, &format!("SELECT {index}")))
                .unwrap();
        }
        let kept: Vec<String> = store
            .page(Some(PROFILE), "", None)
            .unwrap()
            .entries
            .into_iter()
            .map(|entry| entry.sql_preview)
            .collect();
        assert_eq!(kept, ["SELECT 4", "SELECT 3", "SELECT 2"]);

        // One statement larger than the byte bound takes the rest with it, and
        // survives itself: an entry is never dropped by the append that made it.
        store.append(entry(PROFILE, &"x".repeat(5000))).unwrap();
        let page = store.page(Some(PROFILE), "", None).unwrap();
        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.entries[0].sql_preview.len(), PREVIEW_BYTES);
        assert!(page.entries[0].sql_truncated);
    }

    #[test]
    fn retention_changes_are_persistent_and_purge_only_expired_entries() {
        let directory = tempfile::tempdir().unwrap();
        let history = store(&directory);
        history
            .append(NewEntry {
                started_at_ms: NOW - 2 * 86_400_000,
                ..entry(PROFILE, "old")
            })
            .unwrap();
        history.append(entry(PROFILE, "fresh")).unwrap();
        // The v4 history database in 0.1.5 had no settings table.
        history
            .db
            .execute_batch("DROP TABLE history_settings")
            .unwrap();
        drop(history);
        let history = store(&directory);
        assert_eq!(history.retention_days().unwrap(), 90);
        assert!(history.set_retention(0, NOW).is_err());
        assert!(history.set_retention(366, NOW).is_err());
        assert_eq!(history.page(None, "", None).unwrap().entries.len(), 2);
        history.set_retention(1, NOW).unwrap();
        assert_eq!(history.page(None, "", None).unwrap().entries.len(), 1);
        drop(history);
        let reopened = store(&directory);
        assert_eq!(reopened.retention_days().unwrap(), 1);
        assert_eq!(
            reopened.page(None, "", None).unwrap().entries[0].sql_preview,
            "fresh"
        );
    }

    #[test]
    fn entries_past_the_retention_window_go_when_the_store_opens() {
        let directory = tempfile::tempdir().unwrap();
        let store = store(&directory);
        let old = RETENTION.as_millis() as u64 + 60_000;
        store
            .append(NewEntry {
                started_at_ms: NOW - old,
                ..entry(PROFILE, "SELECT 'ancient'")
            })
            .unwrap();
        store.append(entry(PROFILE, "SELECT 'fresh'")).unwrap();
        assert_eq!(store.page(None, "", None).unwrap().entries.len(), 2);
        drop(store);

        let reopened = HistoryStore::open(directory.path(), NOW).unwrap();
        let kept = reopened.page(None, "", None).unwrap().entries;
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].sql_preview, "SELECT 'fresh'");
    }

    #[test]
    fn status_filter_searches_older_pages_and_combines_with_text_search() {
        let directory = tempfile::tempdir().unwrap();
        let store = store(&directory);
        store
            .append(NewEntry {
                status: "failed",
                ..entry(PROFILE, "SELECT older_failure")
            })
            .unwrap();
        for _ in 0..=PAGE {
            store.append(entry(PROFILE, "SELECT recent")).unwrap();
        }
        for text in ["", "OLDER"] {
            let page = store
                .filtered_page(Some(PROFILE), text, None, Some("failed"))
                .unwrap();
            assert_eq!(page.entries.len(), 1);
            assert_eq!(page.entries[0].sql_preview, "SELECT older_failure");
            assert!(page.next_cursor.is_none());
        }
    }
    #[test]
    fn paging_is_stable_when_an_entry_arrives_between_two_pages() {
        let directory = tempfile::tempdir().unwrap();
        let store = store(&directory);
        for index in 0..PAGE + 5 {
            store
                .append(entry(PROFILE, &format!("SELECT {index}")))
                .unwrap();
        }
        let first = store.page(Some(PROFILE), "", None).unwrap();
        assert_eq!(first.entries.len(), PAGE);
        assert_eq!(first.entries[0].sql_preview, format!("SELECT {}", PAGE + 4));
        let cursor = first.next_cursor.expect("more entries remain");
        assert_eq!(cursor, first.entries.last().unwrap().id);

        // A query finishes while the dialog is open. The next page must carry
        // on where the first stopped, with nothing shifted and nothing lost.
        store.append(entry(PROFILE, "SELECT 'newest'")).unwrap();
        let second = store.page(Some(PROFILE), "", Some(cursor)).unwrap();
        assert_eq!(second.next_cursor, None);
        let tail: Vec<String> = second
            .entries
            .into_iter()
            .map(|entry| entry.sql_preview)
            .collect();
        assert_eq!(
            tail,
            ["SELECT 4", "SELECT 3", "SELECT 2", "SELECT 1", "SELECT 0"]
        );
    }

    #[test]
    fn a_preview_is_cut_on_a_utf8_boundary_and_says_so() {
        let directory = tempfile::tempdir().unwrap();
        let store = store(&directory);
        // Four bytes each, so the cut lands inside a character unless it is
        // moved back to a boundary.
        let sql = "🙂".repeat(PREVIEW_BYTES);
        store.append(entry(PROFILE, &sql)).unwrap();
        store.append(entry(PROFILE, "SELECT 'short'")).unwrap();
        let entries = store.page(Some(PROFILE), "", None).unwrap().entries;
        assert!(!entries[0].sql_truncated);
        assert_eq!(entries[0].sql_preview, "SELECT 'short'");
        let preview = &entries[1].sql_preview;
        assert!(entries[1].sql_truncated);
        assert!(preview.len() <= PREVIEW_BYTES);
        assert!(
            preview.len() > PREVIEW_BYTES - 4,
            "cut back a whole character"
        );
        assert!(preview.chars().all(|c| c == '🙂'));
        assert_eq!(store.sql(entries[1].id).unwrap(), sql);
    }

    #[test]
    fn the_filter_folds_case_beyond_ascii_and_narrows_to_one_profile() {
        let directory = tempfile::tempdir().unwrap();
        let store = store(&directory);
        store
            .append(entry(PROFILE, "SELECT * FROM ÄPFEL WHERE x"))
            .unwrap();
        store.append(entry(PROFILE, "SELECT * FROM pears")).unwrap();
        store.append(entry(OTHER, "SELECT * FROM äpfel")).unwrap();

        // Why the fold is Rust's job, asserted against the SQLite this build
        // links rather than against its manual.
        let sql_side: i64 = store
            .db
            .query_row(
                "SELECT instr(lower('SELECT * FROM ÄPFEL'), lower('äpfel'))",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(sql_side, 0, "a SQL-side filter would miss this match");

        let found = store.page(None, "äpfel", None).unwrap().entries;
        assert_eq!(found.len(), 2);
        let mine = store.page(Some(PROFILE), "ÄpFeL", None).unwrap().entries;
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].profile_id, PROFILE);
        assert!(store.page(None, "pears", None).unwrap().entries.len() == 1);
        assert!(store.page(None, &"x".repeat(MAX_FILTER + 1), None).is_err());
    }

    #[test]
    fn clearing_one_profile_leaves_the_others_alone_and_a_missing_entry_is_an_error() {
        let directory = tempfile::tempdir().unwrap();
        let store = store(&directory);
        store.append(entry(PROFILE, "SELECT 1")).unwrap();
        store.append(entry(PROFILE, "SELECT 2")).unwrap();
        store.append(entry(OTHER, "SELECT 3")).unwrap();
        assert_eq!(store.clear(Some(PROFILE)).unwrap(), 2);
        assert!(store
            .page(Some(PROFILE), "", None)
            .unwrap()
            .entries
            .is_empty());
        let survivors = store.page(Some(OTHER), "", None).unwrap().entries;
        assert_eq!(survivors.len(), 1);
        assert!(store.sql(survivors[0].id + 500).is_err());
        assert_eq!(store.clear(None).unwrap(), 1);
        assert!(store.page(None, "", None).unwrap().entries.is_empty());
    }

    #[test]
    fn clearing_takes_the_statement_out_of_the_file_itself() {
        let directory = tempfile::tempdir().unwrap();
        let store = store(&directory);
        let secure: i64 = store
            .db
            .query_row("PRAGMA secure_delete", [], |row| row.get(0))
            .unwrap();
        assert_eq!(secure, 1, "deleted rows must not be left in free pages");
        let marker = "SELECT 'zx81-marker-not-to-survive-deletion'";
        store.append(entry(PROFILE, marker)).unwrap();
        let path = directory.path().join("history.sqlite3");
        assert!(
            String::from_utf8_lossy(&std::fs::read(&path).unwrap()).contains(marker),
            "the statement should be in the file before it is cleared"
        );
        store.clear(Some(PROFILE)).unwrap();
        drop(store);
        assert!(
            !String::from_utf8_lossy(&std::fs::read(&path).unwrap()).contains(marker),
            "a cleared statement must not stay readable in the file"
        );
    }

    #[test]
    #[cfg(unix)]
    fn the_file_holding_a_user_s_sql_is_private_to_them() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let nested = directory.path().join("history");
        let store = HistoryStore::open(&nested, NOW).unwrap();
        store
            .append(entry(PROFILE, "SELECT 'secret literal'"))
            .unwrap();
        let mode =
            |path: &std::path::Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&nested), 0o700, "the directory is readable by others");
        assert_eq!(
            mode(&nested.join("history.sqlite3")),
            0o600,
            "the file is readable by others"
        );
    }

    #[test]
    fn the_shipped_bounds_are_the_documented_ones() {
        let limits = Limits::default();
        assert_eq!(limits.entries, 2_000);
        assert_eq!(limits.sql_bytes, 16 * 1024 * 1024);
        assert_eq!(RETENTION.as_secs(), 90 * 24 * 60 * 60);
    }
}

/// Measurements, not assertions: `cargo test --lib history_cost -- --ignored
/// --nocapture` prints one JSON line for `docs/benchmarks/`.
#[cfg(test)]
mod history_cost {
    use super::*;
    use std::time::Instant;

    const ROUNDS: usize = 10;

    fn timings(samples: &mut [f64]) -> serde_json::Value {
        samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
        serde_json::json!({
            "p50": (samples[samples.len() / 2] * 100.0).round() / 100.0,
            "max": (samples[samples.len() - 1] * 100.0).round() / 100.0,
        })
    }

    #[test]
    #[ignore = "measurement; run with --ignored --nocapture"]
    fn what_a_full_history_costs() {
        let profile = "11111111-1111-4111-8111-111111111111";
        let other = "22222222-2222-4222-8222-222222222222";
        let now = 1_757_000_000_000;
        let directory = tempfile::tempdir().unwrap();
        let store = HistoryStore::open(directory.path(), now).unwrap();
        let limits = Limits::default();

        let statement = |index: usize| {
            format!(
                "SELECT o.id, o.total, c.name FROM orders o JOIN customers c ON c.id = o.customer_id \
                 WHERE o.placed_at > now() - interval '{index} days' AND c.segment = 'retail' \
                 ORDER BY o.total DESC LIMIT 500"
            )
        };
        let mut fill = Vec::new();
        for index in 0..limits.entries + ROUNDS {
            let entry = NewEntry {
                profile: profile.into(),
                database: "analytics".into(),
                target_key: None,
                sql: statement(index),
                started_at_ms: now,
                duration_ms: 12,
                status: "completed",
                rows_seen: 500,
                error_summary: None,
            };
            let started = Instant::now();
            store.append(entry).unwrap();
            // Only the appends made at the cap pay for eviction.
            if index >= limits.entries {
                fill.push(started.elapsed().as_secs_f64() * 1000.0);
            }
        }
        // A second profile, so every read has rows it must not return.
        for index in 0..100 {
            store
                .append(NewEntry {
                    profile: other.into(),
                    database: "other".into(),
                    target_key: None,
                    sql: statement(index),
                    started_at_ms: now,
                    duration_ms: 12,
                    status: "completed",
                    rows_seen: 1,
                    error_summary: None,
                })
                .unwrap();
        }

        let mut first = Vec::new();
        let mut older = Vec::new();
        let mut hit = Vec::new();
        let mut miss = Vec::new();
        let mut everything = Vec::new();
        for _ in 0..ROUNDS {
            let started = Instant::now();
            let page = store.page(Some(profile), "", None).unwrap();
            first.push(started.elapsed().as_secs_f64() * 1000.0);

            let cursor = page.next_cursor;
            let started = Instant::now();
            store.page(Some(profile), "", cursor).unwrap();
            older.push(started.elapsed().as_secs_f64() * 1000.0);

            let started = Instant::now();
            store.page(Some(profile), "segment", None).unwrap();
            hit.push(started.elapsed().as_secs_f64() * 1000.0);

            // The worst case: every stored statement folded and scanned.
            let started = Instant::now();
            let empty = store.page(Some(profile), "ÄPFEL-NOWHERE", None).unwrap();
            miss.push(started.elapsed().as_secs_f64() * 1000.0);
            assert!(empty.entries.is_empty());

            let started = Instant::now();
            store.page(None, "", None).unwrap();
            everything.push(started.elapsed().as_secs_f64() * 1000.0);
        }
        // Every operation opens the store, so an open is part of what a
        // submission and a page each pay.
        let mut opens = Vec::new();
        for _ in 0..ROUNDS {
            let started = Instant::now();
            let reopened = HistoryStore::open(directory.path(), now).unwrap();
            opens.push(started.elapsed().as_secs_f64() * 1000.0);
            drop(reopened);
        }
        let bytes = std::fs::metadata(directory.path().join("history.sqlite3"))
            .unwrap()
            .len();
        let report = serde_json::json!({
            "entries_per_profile": limits.entries,
            "profiles": 2,
            "page_size": PAGE,
            "rounds": ROUNDS,
            "file_bytes": bytes,
            "open_ms": timings(&mut opens),
            "append_at_cap_ms": timings(&mut fill),
            "first_page_ms": timings(&mut first),
            "older_page_ms": timings(&mut older),
            "filter_hit_ms": timings(&mut hit),
            "filter_no_match_ms": timings(&mut miss),
            "all_connections_page_ms": timings(&mut everything),
        });
        println!("SONICDB_HISTORY_COST {report}");
    }
}
