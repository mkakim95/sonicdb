use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{path::Path, time::Duration};

pub const PREVIEW_BYTES: usize = 4096;
pub const MAX_FILTER: usize = 256;
pub const MAX_QUERIES: usize = 1_000;
pub const MAX_SQL_BYTES: usize = 1024 * 1024;
pub const MAX_NAME_BYTES: usize = 128;
pub const STORAGE_ERROR: &str = "Saved queries are unavailable.";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SavedQuerySummary {
    pub id: String,
    pub name: String,
    pub profile_id: Option<String>,
    pub target_key: Option<String>,
    pub database: String,
    pub sql_preview: String,
    pub sql_truncated: bool,
    #[cfg_attr(test, ts(type = "number"))]
    pub created_at_ms: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub updated_at_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SavedQueryDraft {
    pub id: Option<String>,
    pub name: String,
    pub sql: String,
    pub profile_id: Option<String>,
    pub target_key: Option<String>,
    pub database: String,
}

const SCHEMA: &str = "\
BEGIN IMMEDIATE;\
CREATE TABLE saved_queries (\
id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, sql TEXT NOT NULL, \
profile TEXT, target_key TEXT, database TEXT NOT NULL, \
created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);\
CREATE INDEX saved_queries_name ON saved_queries (name COLLATE NOCASE);\
PRAGMA user_version = 1;\
COMMIT;";
const MISSING: &str = "This saved query no longer exists.";

pub struct SavedQueryStore {
    db: Connection,
}

impl SavedQueryStore {
    pub fn open(directory: &Path) -> Result<Self, String> {
        std::fs::create_dir_all(directory).map_err(|_| STORAGE_ERROR)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| STORAGE_ERROR)?;
        }
        let path = directory.join("saved_queries.sqlite3");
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
        // Deleted SQL should not remain recoverable in SQLite's free pages.
        db.pragma_update(None, "secure_delete", "ON")
            .map_err(|_| STORAGE_ERROR)?;
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|_| STORAGE_ERROR)?;
        match version {
            0 => db.execute_batch(SCHEMA).map_err(|_| STORAGE_ERROR)?,
            1 => (),
            // A newer application's store must never be rewritten by this build.
            _ => return Err(STORAGE_ERROR.into()),
        }
        Ok(Self { db })
    }

    pub fn list(
        &self,
        profile: Option<&str>,
        filter: &str,
    ) -> Result<Vec<SavedQuerySummary>, String> {
        if filter.len() > MAX_FILTER {
            return Err(format!("Search for at most {MAX_FILTER} bytes."));
        }
        let text = if filter.is_empty() {
            "substr(sql, 1, 4097)"
        } else {
            "sql"
        };
        let statement = format!("SELECT id, name, profile, target_key, database, {text}, created_at_ms, updated_at_ms FROM saved_queries WHERE (?1 IS NULL OR profile IS NULL OR profile = ?1) ORDER BY name COLLATE NOCASE, updated_at_ms DESC");
        let mut prepared = self.db.prepare(&statement).map_err(|_| STORAGE_ERROR)?;
        let rows = prepared
            .query_map([profile], read)
            .map_err(|_| STORAGE_ERROR)?;
        let needle = filter.to_lowercase();
        let mut summaries = Vec::new();
        for row in rows {
            let row = row.map_err(|_| STORAGE_ERROR)?;
            if !needle.is_empty()
                && !row.name.to_lowercase().contains(&needle)
                && !row.sql_preview.to_lowercase().contains(&needle)
            {
                continue;
            }
            summaries.push(preview(row));
        }
        Ok(summaries)
    }

    pub fn sql(&self, id: &str) -> Result<String, String> {
        self.db
            .query_row("SELECT sql FROM saved_queries WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .optional()
            .map_err(|_| STORAGE_ERROR)?
            .ok_or_else(|| MISSING.into())
    }

    pub fn save(
        &self,
        mut draft: SavedQueryDraft,
        now_ms: u64,
    ) -> Result<SavedQuerySummary, String> {
        draft.name = draft.name.trim().to_string();
        crate::connections::model::validate_identity("Name", &draft.name, MAX_NAME_BYTES)?;
        if draft.sql.trim().is_empty() {
            return Err("Enter SQL to save.".into());
        }
        if draft.sql.len() > MAX_SQL_BYTES {
            return Err("Saved SQL must contain at most 1 MiB.".into());
        }
        if let Some(id) = &draft.profile_id {
            crate::connections::model::validate_id(id)?;
        } else {
            draft.target_key = None;
        }
        if draft.database.len() > 256 || draft.database.chars().any(char::is_control) {
            return Err(
                "Database must contain at most 256 bytes without control characters.".into(),
            );
        }
        if let Some(id) = &draft.id {
            crate::connections::model::validate_id(id)?;
        }
        let transaction = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )
        .map_err(|_| STORAGE_ERROR)?;
        let id = if let Some(id) = draft.id {
            let updated = transaction.execute("UPDATE saved_queries SET name = ?1, sql = ?2, profile = ?3, target_key = ?4, database = ?5, updated_at_ms = ?6 WHERE id = ?7", params![draft.name, draft.sql, draft.profile_id, draft.target_key, draft.database, now_ms as i64, id]).map_err(|_| STORAGE_ERROR)?;
            if updated == 0 {
                return Err(MISSING.into());
            }
            id
        } else {
            let count: usize = transaction
                .query_row("SELECT count(*) FROM saved_queries", [], |row| row.get(0))
                .map_err(|_| STORAGE_ERROR)?;
            if count >= MAX_QUERIES {
                return Err("You have 1,000 saved queries. Delete some before saving more.".into());
            }
            let id = uuid::Uuid::new_v4().to_string();
            transaction.execute("INSERT INTO saved_queries (id, name, sql, profile, target_key, database, created_at_ms, updated_at_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)", params![id, draft.name, draft.sql, draft.profile_id, draft.target_key, draft.database, now_ms as i64]).map_err(|_| STORAGE_ERROR)?;
            id
        };
        let saved = transaction.query_row("SELECT id, name, profile, target_key, database, substr(sql, 1, 4097), created_at_ms, updated_at_ms FROM saved_queries WHERE id = ?1", [&id], read).map_err(|_| STORAGE_ERROR)?;
        transaction.commit().map_err(|_| STORAGE_ERROR)?;
        Ok(preview(saved))
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        self.db
            .execute("DELETE FROM saved_queries WHERE id = ?1", [id])
            .map_err(|_| STORAGE_ERROR)?;
        Ok(())
    }
}

fn read(row: &rusqlite::Row) -> rusqlite::Result<SavedQuerySummary> {
    Ok(SavedQuerySummary {
        id: row.get(0)?,
        name: row.get(1)?,
        profile_id: row.get(2)?,
        target_key: row.get(3)?,
        database: row.get(4)?,
        sql_preview: row.get(5)?,
        sql_truncated: false,
        created_at_ms: row.get::<_, i64>(6)? as u64,
        updated_at_ms: row.get::<_, i64>(7)? as u64,
    })
}

fn preview(mut summary: SavedQuerySummary) -> SavedQuerySummary {
    let mut end = summary.sql_preview.len().min(PREVIEW_BYTES);
    while !summary.sql_preview.is_char_boundary(end) {
        end -= 1;
    }
    summary.sql_truncated = end < summary.sql_preview.len();
    if summary.sql_truncated {
        summary.sql_preview = summary.sql_preview[..end].to_owned();
    }
    summary
}

#[cfg(test)]
mod tests {
    use super::*;
    const A: &str = "00000000-0000-4000-8000-000000000001";
    const B: &str = "00000000-0000-4000-8000-000000000002";
    fn draft() -> SavedQueryDraft {
        SavedQueryDraft {
            id: None,
            name: "  Daily count  ".into(),
            sql: "SELECT count(*) FROM orders;".into(),
            profile_id: Some(A.into()),
            target_key: Some("original-route".into()),
            database: "reporting".into(),
        }
    }
    fn store() -> (tempfile::TempDir, SavedQueryStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = SavedQueryStore::open(dir.path()).unwrap();
        (dir, store)
    }

    #[test]
    fn filtering_full_sql_retains_only_preview_sized_allocations() {
        let (_dir, store) = store();
        let saved = store
            .save(
                SavedQueryDraft {
                    sql: format!("SELECT '{} Needle'", "é".repeat(300_000)),
                    ..draft()
                },
                1,
            )
            .unwrap();
        let matches = store.list(None, "needle").unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].sql_preview, saved.sql_preview);
        assert!(matches[0].sql_truncated);
        assert!(matches[0].sql_preview.capacity() <= PREVIEW_BYTES);
    }
    #[test]
    fn every_field_round_trips_and_survives_reopen() {
        let (dir, store) = store();
        let saved = store.save(draft(), 1000).unwrap();
        assert!(uuid::Uuid::parse_str(&saved.id).is_ok());
        assert_eq!(saved.name, "Daily count");
        assert_eq!(saved.profile_id.as_deref(), Some(A));
        assert_eq!(saved.target_key.as_deref(), Some("original-route"));
        assert_eq!(saved.database, "reporting");
        assert_eq!(saved.sql_preview, "SELECT count(*) FROM orders;");
        assert!(!saved.sql_truncated);
        assert_eq!((saved.created_at_ms, saved.updated_at_ms), (1000, 1000));
        drop(store);
        let reopened = SavedQueryStore::open(dir.path()).unwrap();
        assert_eq!(
            reopened.list(None, "").unwrap(),
            std::slice::from_ref(&saved)
        );
        assert_eq!(
            reopened.sql(&saved.id).unwrap(),
            "SELECT count(*) FROM orders;"
        );
    }
    #[test]
    fn updating_preserves_creation_time_and_original_target() {
        let (_dir, store) = store();
        let saved = store.save(draft(), 1000).unwrap();
        let update = SavedQueryDraft {
            id: Some(saved.id.clone()),
            name: "Renamed".into(),
            ..draft()
        };
        let renamed = store.save(update, 2000).unwrap();
        assert_eq!((renamed.created_at_ms, renamed.updated_at_ms), (1000, 2000));
        assert_eq!(renamed.target_key, saved.target_key);
        assert_eq!(store.list(None, "").unwrap()[0].name, "Renamed");
    }
    #[test]
    fn unknown_ids_cannot_update_or_read_a_different_query() {
        let (_dir, store) = store();
        let mut missing = draft();
        missing.id = Some(B.into());
        assert_eq!(
            store.save(missing, 1).unwrap_err(),
            "This saved query no longer exists."
        );
        assert_eq!(
            store.sql(B).unwrap_err(),
            "This saved query no longer exists."
        );
        assert!(store.list(None, "").unwrap().is_empty());
    }
    #[test]
    fn connection_scope_always_includes_any_connection_queries() {
        let (_dir, store) = store();
        let bound = store.save(draft(), 1).unwrap();
        let any = store
            .save(
                SavedQueryDraft {
                    profile_id: None,
                    target_key: Some("discard-me".into()),
                    name: "Any".into(),
                    ..draft()
                },
                2,
            )
            .unwrap();
        assert_eq!(any.target_key, None);
        assert_eq!(store.list(Some(A), "").unwrap().len(), 2);
        assert_eq!(store.list(Some(B), "").unwrap(), [any]);
        assert_eq!(store.list(None, "").unwrap().len(), 2);
        assert_eq!(bound.profile_id.as_deref(), Some(A));
    }
    #[test]
    fn search_matches_unicode_names_or_sql_and_treats_wildcards_literally() {
        let (_dir, store) = store();
        let a = store
            .save(
                SavedQueryDraft {
                    name: "ÄPFEL 100%".into(),
                    sql: "SELECT special_value".into(),
                    ..draft()
                },
                1,
            )
            .unwrap();
        let b = store
            .save(
                SavedQueryDraft {
                    name: "Other".into(),
                    sql: "SELECT ordinary".into(),
                    ..draft()
                },
                2,
            )
            .unwrap();
        for needle in ["äpfel", "SPECIAL", "%", "_"] {
            assert_eq!(store.list(None, needle).unwrap(), std::slice::from_ref(&a));
        }
        assert_eq!(store.list(None, "ORDINARY").unwrap(), [b]);
        assert!(store.list(None, &"x".repeat(MAX_FILTER + 1)).is_err());
    }
    #[test]
    fn previews_do_not_split_unicode_and_full_sql_remains_available() {
        let (_dir, store) = store();
        let sql = format!("{}é remainder", "a".repeat(PREVIEW_BYTES - 1));
        let saved = store
            .save(
                SavedQueryDraft {
                    sql: sql.clone(),
                    ..draft()
                },
                1,
            )
            .unwrap();
        assert!(saved.sql_truncated);
        assert_eq!(saved.sql_preview.len(), PREVIEW_BYTES - 1);
        assert_eq!(store.sql(&saved.id).unwrap(), sql);
    }
    #[test]
    fn empty_oversized_and_control_names_are_refused() {
        let (_dir, store) = store();
        for name in ["".into(), "  ".into(), "a\nb".into(), "x".repeat(129)] {
            assert!(store.save(SavedQueryDraft { name, ..draft() }, 1).is_err());
        }
        assert!(store
            .save(
                SavedQueryDraft {
                    name: "x".repeat(128),
                    ..draft()
                },
                1
            )
            .is_ok());
    }
    #[test]
    fn empty_and_oversized_sql_are_refused_without_changing_saved_queries() {
        let (_dir, store) = store();
        for sql in ["".into(), " \n\t".into(), "x".repeat(MAX_SQL_BYTES + 1)] {
            assert!(store.save(SavedQueryDraft { sql, ..draft() }, 1).is_err());
        }
        assert!(store.list(None, "").unwrap().is_empty());
        assert!(store
            .save(
                SavedQueryDraft {
                    sql: "x".repeat(MAX_SQL_BYTES),
                    ..draft()
                },
                1
            )
            .is_ok());
    }
    #[test]
    fn invalid_profile_and_database_values_are_refused() {
        let (_dir, store) = store();
        assert!(store
            .save(
                SavedQueryDraft {
                    profile_id: Some("bad-id".into()),
                    ..draft()
                },
                1
            )
            .is_err());
        for database in ["x".repeat(257), "db\nname".into()] {
            assert!(store
                .save(
                    SavedQueryDraft {
                        database,
                        ..draft()
                    },
                    1
                )
                .is_err());
        }
        assert!(store
            .save(
                SavedQueryDraft {
                    database: "".into(),
                    target_key: None,
                    ..draft()
                },
                1
            )
            .is_ok());
        assert_eq!(store.list(None, "").unwrap()[0].target_key, None);
    }
    #[test]
    fn capacity_refuses_insert_but_still_allows_update() {
        let (_dir, store) = store();
        let mut last = String::new();
        for _ in 0..MAX_QUERIES {
            last = store.save(draft(), 1).unwrap().id;
        }
        assert_eq!(
            store.save(draft(), 2).unwrap_err(),
            "You have 1,000 saved queries. Delete some before saving more."
        );
        assert!(store
            .save(
                SavedQueryDraft {
                    id: Some(last),
                    ..draft()
                },
                3
            )
            .is_ok());
        assert_eq!(store.list(None, "").unwrap().len(), 1000);
    }
    #[test]
    fn delete_is_idempotent_and_removes_full_sql() {
        let (_dir, store) = store();
        let saved = store.save(draft(), 1).unwrap();
        store.delete(&saved.id).unwrap();
        store.delete(&saved.id).unwrap();
        assert!(store.list(None, "").unwrap().is_empty());
        assert!(store.sql(&saved.id).is_err());
    }
    #[test]
    fn later_schema_is_refused_without_rewriting_its_version() {
        let dir = tempfile::tempdir().unwrap();
        let db = Connection::open(dir.path().join("saved_queries.sqlite3")).unwrap();
        db.pragma_update(None, "user_version", 2).unwrap();
        assert!(SavedQueryStore::open(dir.path()).is_err());
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            2
        );
    }
    #[cfg(unix)]
    #[test]
    fn store_directory_and_file_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, _store) = store();
        assert_eq!(
            std::fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::metadata(dir.path().join("saved_queries.sqlite3"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
}
