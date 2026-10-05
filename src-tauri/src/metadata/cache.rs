use super::model::{Expansion, KeyGroup, MetadataKind, MetadataNode};
use crate::connections::model::ConnectionDraft;
use rusqlite::Connection;
use std::{path::Path, time::Duration};

/// One predictable lifetime for every cached node. Serving stale rows while
/// revalidating needs a second refresh path and a way to show two states at
/// once, which this block does not deliver.
pub const TTL: Duration = Duration::from_secs(15 * 60);
/// A profile nobody has browsed for a week stops occupying disk.
pub const RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);

const STORAGE_ERROR: &str = "The metadata cache is unavailable.";

pub struct MetadataCache {
    db: Connection,
}

/// A cached scope: the children of one node, and whether the server had more.
pub struct CachedScope {
    pub nodes: Vec<MetadataNode>,
    pub truncated: bool,
    pub loaded_at_ms: u64,
}

/// Raised when a stored row can no longer be read as it was written. The cache
/// is rebuilt from the server, so an older layout is dropped rather than
/// migrated: version 4 separates group names from identically named columns.
const SCHEMA_VERSION: u32 = 4;
const DROP_SCHEMA: &str = "\
DROP TABLE IF EXISTS metadata_targets;\
DROP TABLE IF EXISTS metadata_objects;\
DROP TABLE IF EXISTS metadata_columns;\
DROP TABLE IF EXISTS metadata_cache_state;";
const SCHEMA: &str = "\
CREATE TABLE IF NOT EXISTS metadata_targets (\
profile TEXT PRIMARY KEY NOT NULL, fingerprint TEXT NOT NULL);\
CREATE TABLE IF NOT EXISTS metadata_objects (\
profile TEXT NOT NULL, database TEXT NOT NULL, namespace TEXT NOT NULL, \
name TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL, \
position INTEGER NOT NULL, \
PRIMARY KEY (profile, database, namespace, name));\
CREATE TABLE IF NOT EXISTS metadata_columns (\
profile TEXT NOT NULL, database TEXT NOT NULL, namespace TEXT NOT NULL, \
relation TEXT NOT NULL, name TEXT NOT NULL, detail TEXT NOT NULL, \
kind TEXT NOT NULL, primary_key INTEGER NOT NULL, \
position INTEGER NOT NULL, \
PRIMARY KEY (profile, database, namespace, relation, kind, name));\
CREATE TABLE IF NOT EXISTS metadata_cache_state (\
profile TEXT NOT NULL, parent TEXT NOT NULL, truncated INTEGER NOT NULL, \
loaded_at_ms INTEGER NOT NULL, PRIMARY KEY (profile, parent));\
PRAGMA user_version = 4;";

/// What a cached tree belongs to: the target a role reaches, and which
/// databases the profile was told to show. The selection is part of it because
/// narrowing it changes the root listing — and only part of it here, never of
/// the credential target, so choosing databases does not disturb a saved
/// password.
pub fn fingerprint(draft: &ConnectionDraft) -> String {
    let mut chosen = draft.databases.clone();
    // Sorted, so reordering the same choice is the same tree.
    chosen.sort();
    chosen.dedup();
    let names = chosen
        .iter()
        .map(|database| format!("{}:{database}", database.len()))
        .collect::<Vec<_>>()
        .join("|");
    format!("{}|databases={names}", draft.target_key())
}

/// The scope a listing belongs to: the id of the node it hangs under. The empty
/// string is the root, so a scope record always exists for a complete listing.
fn scope(expansion: &Expansion) -> String {
    expansion.parent_id()
}

/// The database column a listing is stored under. The empty string means the
/// row belongs to no database in particular: the server's own database list,
/// and everything on an engine that browses its whole server at once.
fn database_of(expansion: &Expansion) -> &str {
    expansion.database().unwrap_or_default()
}

fn kind_name(kind: MetadataKind) -> &'static str {
    match kind {
        MetadataKind::Database => "database",
        MetadataKind::Namespace => "namespace",
        MetadataKind::Table => "table",
        MetadataKind::View => "view",
        MetadataKind::Column => "column",
        MetadataKind::Group => "group",
        MetadataKind::Key => "key",
        MetadataKind::ForeignKey => "foreignKey",
        MetadataKind::Index => "index",
        MetadataKind::Function => "function",
        MetadataKind::Procedure => "procedure",
        MetadataKind::Sequence => "sequence",
        MetadataKind::Enum => "enum",
        MetadataKind::Domain => "domain",
        MetadataKind::CompositeType => "compositeType",
        MetadataKind::RangeType => "rangeType",
        MetadataKind::Trigger => "trigger",
        MetadataKind::Constraint => "constraint",
        MetadataKind::Extension => "extension",
        MetadataKind::Role => "role",
        MetadataKind::User => "user",
        MetadataKind::Dictionary => "dictionary",
        MetadataKind::MaterializedView => "materializedView",
        MetadataKind::ForeignTable => "foreignTable",
    }
}

fn kind_from(name: &str) -> Result<MetadataKind, String> {
    match name {
        "database" => Ok(MetadataKind::Database),
        "namespace" => Ok(MetadataKind::Namespace),
        "table" => Ok(MetadataKind::Table),
        "view" => Ok(MetadataKind::View),
        "column" => Ok(MetadataKind::Column),
        "group" => Ok(MetadataKind::Group),
        "key" => Ok(MetadataKind::Key),
        "foreignKey" => Ok(MetadataKind::ForeignKey),
        "index" => Ok(MetadataKind::Index),
        "function" => Ok(MetadataKind::Function),
        "procedure" => Ok(MetadataKind::Procedure),
        "sequence" => Ok(MetadataKind::Sequence),
        "enum" => Ok(MetadataKind::Enum),
        "domain" => Ok(MetadataKind::Domain),
        "compositeType" => Ok(MetadataKind::CompositeType),
        "rangeType" => Ok(MetadataKind::RangeType),
        "trigger" => Ok(MetadataKind::Trigger),
        "constraint" => Ok(MetadataKind::Constraint),
        "extension" => Ok(MetadataKind::Extension),
        "role" => Ok(MetadataKind::Role),
        "user" => Ok(MetadataKind::User),
        "dictionary" => Ok(MetadataKind::Dictionary),
        "materializedView" => Ok(MetadataKind::MaterializedView),
        "foreignTable" => Ok(MetadataKind::ForeignTable),
        // A row that cannot be decoded must not become a silently wrong tree.
        _ => Err(STORAGE_ERROR.into()),
    }
}

impl MetadataCache {
    pub fn open(directory: &Path, now_ms: u64) -> Result<Self, String> {
        std::fs::create_dir_all(directory).map_err(|_| STORAGE_ERROR)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| STORAGE_ERROR)?;
        }
        let path = directory.join("metadata.sqlite3");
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
        // A file written by an older layout is dropped rather than read with a
        // column missing: every row in it can be fetched again from the server.
        let version: u32 = db
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap_or(0);
        if version != SCHEMA_VERSION {
            db.execute_batch(DROP_SCHEMA).map_err(|_| STORAGE_ERROR)?;
        }
        db.execute_batch(SCHEMA).map_err(|_| STORAGE_ERROR)?;
        let mut cache = Self { db };
        cache.sweep(now_ms)?;
        Ok(cache)
    }

    /// Drop profiles nobody has browsed within the retention window. Whole
    /// profiles are swept so no scope record can outlive its rows.
    fn sweep(&mut self, now_ms: u64) -> Result<(), String> {
        let cutoff = now_ms.saturating_sub(RETENTION.as_millis() as u64);
        let stale: Vec<String> = self
            .db
            .prepare(
                "SELECT profile FROM metadata_cache_state GROUP BY profile \
                 HAVING MAX(loaded_at_ms) < ?1",
            )
            .and_then(|mut statement| {
                statement
                    .query_map([cutoff], |row| row.get::<_, String>(0))?
                    .collect()
            })
            .map_err(|_| STORAGE_ERROR)?;
        for profile in stale {
            self.discard(&profile)?;
        }
        Ok(())
    }

    /// Drop everything cached for a profile whose target changed. Returns true
    /// when the cache was discarded, which also retires every read already in
    /// flight against the previous target.
    pub fn align(&mut self, profile: &str, fingerprint: &str) -> Result<bool, String> {
        let stored: Option<String> = self.target(profile);
        if stored.as_deref() == Some(fingerprint) {
            return Ok(false);
        }
        self.discard(profile)?;
        self.db
            .execute(
                "INSERT OR REPLACE INTO metadata_targets (profile, fingerprint) VALUES (?1, ?2)",
                [profile, fingerprint],
            )
            .map_err(|_| STORAGE_ERROR)?;
        Ok(true)
    }

    /// The fingerprint the cached tree belongs to, absent once discarded.
    fn target(&self, profile: &str) -> Option<String> {
        self.db
            .query_row(
                "SELECT fingerprint FROM metadata_targets WHERE profile = ?1",
                [profile],
                |row| row.get(0),
            )
            .ok()
    }

    pub fn children(
        &self,
        profile: &str,
        expansion: &Expansion,
        now_ms: u64,
    ) -> Result<Option<CachedScope>, String> {
        // Group entries are small and must reflect an ALTER immediately.
        if matches!(
            expansion,
            Expansion::Group { .. } | Expansion::ObjectGroup { .. }
        ) {
            return Ok(None);
        }
        let scope = scope(expansion);
        // The scope record is the authority: without it, whatever rows exist
        // are a fragment, not a listing.
        let record: Option<(i64, i64)> = self
            .db
            .query_row(
                "SELECT truncated, loaded_at_ms FROM metadata_cache_state \
                 WHERE profile = ?1 AND parent = ?2",
                [profile, scope.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .ok();
        let Some((truncated, loaded_at_ms)) = record else {
            return Ok(None);
        };
        let loaded_at_ms = loaded_at_ms.max(0) as u64;
        // A record stamped ahead of the reader comes from a clock that has since
        // moved backwards. Its age would be zero for as long as the skew lasts,
        // so the TTL would never expire it; treat it as a miss instead.
        if loaded_at_ms > now_ms || now_ms - loaded_at_ms >= TTL.as_millis() as u64 {
            return Ok(None);
        }
        let database = database_of(expansion);
        let nodes = match expansion {
            Expansion::Databases | Expansion::Namespaces { .. } => {
                self.objects(profile, database, "")?
            }
            Expansion::Relations { namespace, .. } => self.objects(profile, database, namespace)?,
            Expansion::Columns {
                namespace,
                relation,
                ..
            } => self.columns(profile, database, namespace, relation)?,
            Expansion::Group { .. } | Expansion::ObjectGroup { .. } => unreachable!(),
        };
        Ok(Some(CachedScope {
            nodes,
            truncated: truncated != 0,
            loaded_at_ms,
        }))
    }

    fn objects(
        &self,
        profile: &str,
        database: &str,
        namespace: &str,
    ) -> Result<Vec<MetadataNode>, String> {
        let owner = (!database.is_empty()).then(|| database.to_string());
        self.db
            .prepare(
                "SELECT name, kind, detail FROM metadata_objects \
                 WHERE profile = ?1 AND database = ?2 AND namespace = ?3 ORDER BY position",
            )
            .and_then(|mut statement| {
                statement
                    .query_map([profile, database, namespace], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()
            })
            .map_err(|_| STORAGE_ERROR.to_string())?
            .into_iter()
            .map(|(name, kind, detail)| {
                let kind = kind_from(&kind)?;
                Ok(MetadataNode {
                    id: match kind {
                        MetadataKind::Database => super::model::NodeId::Database {
                            database: name.clone(),
                        },
                        MetadataKind::Namespace => super::model::NodeId::Namespace {
                            database: owner.clone(),
                            namespace: name.clone(),
                        },
                        _ => super::model::NodeId::Relation {
                            database: owner.clone(),
                            namespace: namespace.to_string(),
                            relation: name.clone(),
                        },
                    }
                    .encode(),
                    kind,
                    name,
                    detail,
                    expandable: true,
                    primary_key: false,
                    capabilities: None,
                })
            })
            .collect()
    }

    fn columns(
        &self,
        profile: &str,
        database: &str,
        namespace: &str,
        relation: &str,
    ) -> Result<Vec<MetadataNode>, String> {
        let owner = (!database.is_empty()).then(|| database.to_string());
        self.db
            .prepare(
                "SELECT name, detail, kind, primary_key FROM metadata_columns \
                 WHERE profile = ?1 AND database = ?2 AND namespace = ?3 AND relation = ?4 \
                 ORDER BY position",
            )
            .and_then(|mut statement| {
                statement
                    .query_map([profile, database, namespace, relation], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, i64>(3)?,
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()
            })
            .map_err(|_| STORAGE_ERROR.to_string())
            .and_then(|rows| {
                rows.into_iter()
                    .map(|(name, detail, kind, primary_key)| {
                        let kind = kind_from(&kind)?;
                        let id = match kind {
                            MetadataKind::Group => super::model::NodeId::Group {
                                database: owner.clone(),
                                namespace: namespace.into(),
                                relation: relation.into(),
                                group: KeyGroup::from_label(&name).ok_or(STORAGE_ERROR)?,
                            },
                            MetadataKind::Column => super::model::NodeId::Column {
                                database: owner.clone(),
                                namespace: namespace.into(),
                                relation: relation.into(),
                                column: name.clone(),
                            },
                            _ => return Err(STORAGE_ERROR.into()),
                        };
                        Ok(MetadataNode {
                            id: id.encode(),
                            kind,
                            name,
                            detail,
                            expandable: kind == MetadataKind::Group,
                            primary_key: primary_key != 0,
                            capabilities: None,
                        })
                    })
                    .collect()
            })
    }

    /// Replace a scope and its record together, so a reader never sees rows
    /// from two different loads. The listing is kept only while the profile
    /// still points at the target it was read from: a read that outlived a
    /// discard would otherwise reappear as fresh, and after a profile edit it
    /// would reappear under a target whose role may see less.
    /// Returns whether the listing was kept.
    pub fn store(
        &mut self,
        profile: &str,
        expansion: &Expansion,
        nodes: &[MetadataNode],
        truncated: bool,
        now_ms: u64,
        fingerprint: &str,
    ) -> Result<bool, String> {
        // Group entries are uncached so an ALTER is visible on next expansion.
        if matches!(
            expansion,
            Expansion::Group { .. } | Expansion::ObjectGroup { .. }
        ) {
            return Ok(false);
        }
        if self.target(profile).as_deref() != Some(fingerprint) {
            return Ok(false);
        }
        let scope = scope(expansion);
        let database = database_of(expansion);
        let transaction = self.db.transaction().map_err(|_| STORAGE_ERROR)?;
        match expansion {
            Expansion::Databases | Expansion::Namespaces { .. } | Expansion::Relations { .. } => {
                let namespace = match expansion {
                    Expansion::Relations { namespace, .. } => namespace.as_str(),
                    _ => "",
                };
                transaction
                    .execute(
                        "DELETE FROM metadata_objects \
                         WHERE profile = ?1 AND database = ?2 AND namespace = ?3",
                        [profile, database, namespace],
                    )
                    .map_err(|_| STORAGE_ERROR)?;
                for (position, node) in nodes.iter().enumerate() {
                    transaction
                        .execute(
                            "INSERT OR REPLACE INTO metadata_objects \
                             (profile, database, namespace, name, kind, detail, position) \
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                            rusqlite::params![
                                profile,
                                database,
                                namespace,
                                node.name,
                                kind_name(node.kind),
                                node.detail,
                                position as i64
                            ],
                        )
                        .map_err(|_| STORAGE_ERROR)?;
                }
            }
            Expansion::Columns {
                namespace,
                relation,
                ..
            } => {
                transaction
                    .execute(
                        "DELETE FROM metadata_columns \
                         WHERE profile = ?1 AND database = ?2 AND namespace = ?3 AND relation = ?4",
                        [profile, database, namespace.as_str(), relation.as_str()],
                    )
                    .map_err(|_| STORAGE_ERROR)?;
                for (position, node) in nodes.iter().enumerate() {
                    transaction
                        .execute(
                            "INSERT OR REPLACE INTO metadata_columns \
                             (profile, database, namespace, relation, name, detail, kind, primary_key, position) \
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                            rusqlite::params![
                                profile,
                                database,
                                namespace,
                                relation,
                                node.name,
                                node.detail,
                                kind_name(node.kind),
                                node.primary_key as i64,
                                position as i64
                            ],
                        )
                        .map_err(|_| STORAGE_ERROR)?;
                }
            }
            Expansion::Group { .. } | Expansion::ObjectGroup { .. } => unreachable!(),
        }
        transaction
            .execute(
                "INSERT OR REPLACE INTO metadata_cache_state \
                 (profile, parent, truncated, loaded_at_ms) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![profile, scope, truncated as i64, now_ms as i64],
            )
            .map_err(|_| STORAGE_ERROR)?;
        transaction.commit().map_err(|_| STORAGE_ERROR)?;
        Ok(true)
    }

    pub fn discard(&mut self, profile: &str) -> Result<(), String> {
        let transaction = self.db.transaction().map_err(|_| STORAGE_ERROR)?;
        for table in [
            "metadata_cache_state",
            "metadata_objects",
            "metadata_columns",
            "metadata_targets",
        ] {
            transaction
                .execute(
                    &format!("DELETE FROM {table} WHERE profile = ?1"),
                    [profile],
                )
                .map_err(|_| STORAGE_ERROR)?;
        }
        transaction.commit().map_err(|_| STORAGE_ERROR)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connections::model::{example, Engine, TlsMode};

    const PROFILE: &str = "00000000-0000-4000-8000-000000000001";
    const OTHER: &str = "00000000-0000-4000-8000-000000000002";
    const NOW: u64 = 1_700_000_000_000;
    const TARGET: &str = "target";

    fn cache(directory: &tempfile::TempDir) -> MetadataCache {
        MetadataCache::open(directory.path(), NOW).unwrap()
    }

    fn node(name: &str, kind: MetadataKind, detail: &str) -> MetadataNode {
        MetadataNode {
            id: format!("x-{name}"),
            kind,
            name: name.into(),
            detail: detail.into(),
            expandable: kind != MetadataKind::Column,
            primary_key: false,
            capabilities: None,
        }
    }

    fn databases() -> Expansion {
        Expansion::Databases
    }
    fn namespaces() -> Expansion {
        Expansion::Namespaces {
            database: "shop".into(),
        }
    }
    fn relations() -> Expansion {
        Expansion::Relations {
            database: Some("shop".into()),
            namespace: "public".into(),
        }
    }
    fn columns() -> Expansion {
        Expansion::Columns {
            database: Some("shop".into()),
            namespace: "public".into(),
            relation: "or ders".into(),
        }
    }

    #[test]
    fn group_names_do_not_replace_columns_with_the_same_name() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = cache(&directory);
        cache.align(PROFILE, TARGET).unwrap();
        let listing = [
            node("keys", MetadataKind::Group, "1"),
            node("indexes", MetadataKind::Group, "1"),
            node("keys", MetadataKind::Column, "text"),
            node("indexes", MetadataKind::Column, "text"),
        ];
        cache
            .store(PROFILE, &columns(), &listing, false, NOW, TARGET)
            .unwrap();
        let loaded = cache.children(PROFILE, &columns(), NOW).unwrap().unwrap();
        assert_eq!(loaded.nodes.len(), 4);
        assert_eq!(
            loaded
                .nodes
                .iter()
                .map(|node| node.kind)
                .collect::<Vec<_>>(),
            vec![
                MetadataKind::Group,
                MetadataKind::Group,
                MetadataKind::Column,
                MetadataKind::Column
            ]
        );
    }

    #[test]
    fn ssh_target_changes_discard_cached_metadata() {
        let mut original = example();
        original.ssh = Some(crate::ssh::model::example());
        for change in [
            (|d: &mut ConnectionDraft| d.ssh = None) as fn(&mut ConnectionDraft),
            |d| d.ssh.as_mut().unwrap().host = "other-bastion".into(),
            |d| d.ssh.as_mut().unwrap().port = 2222,
            |d| d.ssh.as_mut().unwrap().username = "other-user".into(),
            |d| d.ssh.as_mut().unwrap().private_key_path = "/tmp/other-key".into(),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let mut cache = cache(&directory);
            let target = fingerprint(&original);
            cache.align(PROFILE, &target).unwrap();
            cache
                .store(
                    PROFILE,
                    &namespaces(),
                    &[node("public", MetadataKind::Namespace, "")],
                    false,
                    NOW,
                    &target,
                )
                .unwrap();
            let mut changed = original.clone();
            change(&mut changed);
            assert!(cache.align(PROFILE, &fingerprint(&changed)).unwrap());
            assert!(cache
                .children(PROFILE, &namespaces(), NOW)
                .unwrap()
                .is_none());
        }
    }

    #[test]
    fn the_fingerprint_covers_every_part_of_the_target() {
        let base = example();
        assert_eq!(fingerprint(&base), fingerprint(&example()));
        // A renamed profile is the same target and must keep its cache.
        let mut renamed = example();
        renamed.name = "Renamed".into();
        assert_eq!(fingerprint(&base), fingerprint(&renamed));

        let mut variants = Vec::new();
        for change in [
            (|d: &mut ConnectionDraft| d.engine = Engine::ClickHouse) as fn(&mut ConnectionDraft),
            |d| d.host = "elsewhere".into(),
            |d| d.port = 5433,
            |d| d.database = "other".into(),
            |d| d.username = "reader".into(),
            |d| d.tls_mode = TlsMode::Disable,
        ] {
            let mut draft = example();
            change(&mut draft);
            let value = fingerprint(&draft);
            assert_ne!(value, fingerprint(&base));
            variants.push(value);
        }
        variants.sort();
        variants.dedup();
        assert_eq!(
            variants.len(),
            6,
            "two different targets share a fingerprint"
        );

        // A separator inside a name must not let two targets collide.
        let mut piped = example();
        piped.database = "a|5432".into();
        let mut split = example();
        split.database = "a".into();
        split.username = "5432".into();
        assert_ne!(fingerprint(&piped), fingerprint(&split));
    }

    #[test]
    fn choosing_databases_moves_the_tree_a_cache_belongs_to() {
        let all = example();
        let mut chosen = example();
        chosen.databases = vec!["analytics".into(), "warehouse".into()];
        let mut reordered = example();
        reordered.databases = vec!["warehouse".into(), "analytics".into()];
        let mut narrowed = example();
        narrowed.databases = vec!["analytics".into()];

        // A narrower tree is a different tree: the root listing it cached is
        // not the one this profile now asks for.
        assert_ne!(fingerprint(&all), fingerprint(&chosen));
        assert_ne!(fingerprint(&chosen), fingerprint(&narrowed));
        // The same choice in another order is the same tree.
        assert_eq!(fingerprint(&chosen), fingerprint(&reordered));
        // A separator inside a name must not let two choices collide.
        let mut piped = example();
        piped.databases = vec!["a|4:b".into()];
        let mut split = example();
        split.databases = vec!["a".into(), "b".into()];
        assert_ne!(fingerprint(&piped), fingerprint(&split));
    }

    #[test]
    fn a_changed_target_discards_what_the_previous_role_could_see() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = cache(&directory);
        cache.align(PROFILE, "target-a").unwrap();
        assert!(cache
            .store(
                PROFILE,
                &namespaces(),
                &[node("public", MetadataKind::Namespace, "")],
                false,
                NOW,
                "target-a",
            )
            .unwrap());
        assert!(cache
            .children(PROFILE, &namespaces(), NOW)
            .unwrap()
            .is_some());

        assert!(
            !cache.align(PROFILE, "target-a").unwrap(),
            "an unchanged target reported a discard"
        );
        assert!(
            cache
                .children(PROFILE, &namespaces(), NOW)
                .unwrap()
                .is_some(),
            "an unchanged target lost its cache"
        );
        assert!(cache.align(PROFILE, "target-b").unwrap());
        assert!(cache
            .children(PROFILE, &namespaces(), NOW)
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_listing_read_before_its_target_moved_is_not_written_back() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = cache(&directory);
        cache.align(PROFILE, "target-a").unwrap();
        let listing = [node("public", MetadataKind::Namespace, "")];

        // The profile was edited while this listing was being read: keeping it
        // would file one role's objects under another role's target.
        cache.align(PROFILE, "target-b").unwrap();
        assert!(!cache
            .store(PROFILE, &namespaces(), &listing, false, NOW, "target-a")
            .unwrap());
        assert!(cache
            .children(PROFILE, &namespaces(), NOW)
            .unwrap()
            .is_none());

        // A refresh or a DDL statement discards the target outright, and a read
        // that started before it must not put the old tree back.
        cache.discard(PROFILE).unwrap();
        assert!(!cache
            .store(PROFILE, &namespaces(), &listing, false, NOW, "target-b")
            .unwrap());
        assert!(cache
            .children(PROFILE, &namespaces(), NOW)
            .unwrap()
            .is_none());

        // A read of the target the profile still points at is kept.
        cache.align(PROFILE, "target-b").unwrap();
        assert!(cache
            .store(PROFILE, &namespaces(), &listing, false, NOW, "target-b")
            .unwrap());
        assert!(cache
            .children(PROFILE, &namespaces(), NOW)
            .unwrap()
            .is_some());
    }

    #[test]
    fn entries_expire_once_the_ttl_has_passed() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = cache(&directory);
        cache.align(PROFILE, TARGET).unwrap();
        cache
            .store(
                PROFILE,
                &relations(),
                &[node("orders", MetadataKind::Table, "")],
                false,
                NOW,
                TARGET,
            )
            .unwrap();
        let ttl = TTL.as_millis() as u64;
        assert!(cache
            .children(PROFILE, &relations(), NOW + ttl - 1)
            .unwrap()
            .is_some());
        assert!(cache
            .children(PROFILE, &relations(), NOW + ttl)
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_record_dated_in_the_future_is_a_miss_rather_than_permanently_fresh() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = cache(&directory);
        cache.align(PROFILE, TARGET).unwrap();
        cache
            .store(
                PROFILE,
                &relations(),
                &[node("orders", MetadataKind::Table, "")],
                false,
                NOW,
                TARGET,
            )
            .unwrap();
        // A clock moved backwards leaves entries stamped ahead of the reader.
        // Age would then be zero forever, so the TTL would never expire them.
        assert!(cache
            .children(PROFILE, &relations(), NOW - 1)
            .unwrap()
            .is_none());
        assert!(cache
            .children(PROFILE, &relations(), NOW)
            .unwrap()
            .is_some());
    }

    #[test]
    fn scopes_round_trip_with_their_order_kind_and_truncation() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = cache(&directory);
        cache.align(PROFILE, TARGET).unwrap();
        cache
            .store(
                PROFILE,
                &relations(),
                &[
                    node("zeta", MetadataKind::Table, "MergeTree"),
                    node("alpha", MetadataKind::View, ""),
                ],
                true,
                NOW,
                TARGET,
            )
            .unwrap();
        let scope = cache.children(PROFILE, &relations(), NOW).unwrap().unwrap();
        assert!(scope.truncated);
        assert_eq!(scope.loaded_at_ms, NOW);
        // Server order is preserved rather than re-sorted locally.
        assert_eq!(
            scope
                .nodes
                .iter()
                .map(|n| (n.name.as_str(), n.kind, n.detail.as_str(), n.expandable))
                .collect::<Vec<_>>(),
            vec![
                ("zeta", MetadataKind::Table, "MergeTree", true),
                ("alpha", MetadataKind::View, "", true)
            ]
        );

        cache
            .store(
                PROFILE,
                &columns(),
                &[node("id", MetadataKind::Column, "bigint")],
                false,
                NOW,
                TARGET,
            )
            .unwrap();
        let scope = cache.children(PROFILE, &columns(), NOW).unwrap().unwrap();
        assert_eq!(scope.nodes.len(), 1);
        assert_eq!(scope.nodes[0].kind, MetadataKind::Column);
        assert_eq!(scope.nodes[0].detail, "bigint");
        assert!(!scope.nodes[0].expandable);
        // Sibling scopes stay independent.
        assert_eq!(
            cache
                .children(PROFILE, &relations(), NOW)
                .unwrap()
                .unwrap()
                .nodes
                .len(),
            2
        );
    }

    #[test]
    fn storing_replaces_a_scope_instead_of_merging_into_it() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = cache(&directory);
        cache.align(PROFILE, TARGET).unwrap();
        for names in [vec!["a", "b", "c"], vec!["b"]] {
            let nodes: Vec<_> = names
                .iter()
                .map(|name| node(name, MetadataKind::Table, ""))
                .collect();
            cache
                .store(PROFILE, &relations(), &nodes, false, NOW, TARGET)
                .unwrap();
        }
        let scope = cache.children(PROFILE, &relations(), NOW).unwrap().unwrap();
        assert_eq!(
            scope
                .nodes
                .iter()
                .map(|n| n.name.as_str())
                .collect::<Vec<_>>(),
            vec!["b"],
            "a dropped object survived a refresh"
        );
    }

    #[test]
    fn rows_without_their_scope_record_are_a_miss_not_a_partial_answer() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = cache(&directory);
        cache.align(PROFILE, TARGET).unwrap();
        cache
            .store(
                PROFILE,
                &relations(),
                &[node("orders", MetadataKind::Table, "")],
                false,
                NOW,
                TARGET,
            )
            .unwrap();
        // Losing only the scope record must not expose the rows beneath it as a
        // complete listing.
        cache
            .db
            .execute("DELETE FROM metadata_cache_state", [])
            .unwrap();
        assert!(cache
            .children(PROFILE, &relations(), NOW)
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_row_the_cache_cannot_decode_is_a_miss_rather_than_a_wrong_tree() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = cache(&directory);
        cache.align(PROFILE, TARGET).unwrap();
        cache
            .store(
                PROFILE,
                &relations(),
                &[node("orders", MetadataKind::Table, "")],
                false,
                NOW,
                TARGET,
            )
            .unwrap();
        cache
            .db
            .execute("UPDATE metadata_objects SET kind = 'nonsense'", [])
            .unwrap();
        assert!(cache.children(PROFILE, &relations(), NOW).is_err());
    }

    #[test]
    fn discarding_clears_one_profile_and_leaves_the_others_alone() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = cache(&directory);
        for profile in [PROFILE, OTHER] {
            cache.align(profile, TARGET).unwrap();
            cache
                .store(
                    profile,
                    &namespaces(),
                    &[node("public", MetadataKind::Namespace, "")],
                    false,
                    NOW,
                    TARGET,
                )
                .unwrap();
        }
        cache.discard(PROFILE).unwrap();
        assert!(cache
            .children(PROFILE, &namespaces(), NOW)
            .unwrap()
            .is_none());
        assert!(cache.children(OTHER, &namespaces(), NOW).unwrap().is_some());
    }

    #[test]
    fn a_profile_untouched_for_the_retention_window_is_dropped_when_the_cache_opens() {
        let directory = tempfile::tempdir().unwrap();
        {
            let mut cache = cache(&directory);
            for profile in [PROFILE, OTHER] {
                cache.align(profile, TARGET).unwrap();
            }
            cache
                .store(
                    PROFILE,
                    &namespaces(),
                    &[node("public", MetadataKind::Namespace, "")],
                    false,
                    NOW,
                    TARGET,
                )
                .unwrap();
            cache
                .store(
                    OTHER,
                    &namespaces(),
                    &[node("public", MetadataKind::Namespace, "")],
                    false,
                    NOW + RETENTION.as_millis() as u64,
                    TARGET,
                )
                .unwrap();
        }
        let later = NOW + RETENTION.as_millis() as u64 + 1;
        let cache = MetadataCache::open(directory.path(), later).unwrap();
        assert_eq!(
            cache
                .db
                .query_row(
                    "SELECT count(*) FROM metadata_objects WHERE profile = ?1",
                    [PROFILE],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            0,
            "a stale profile kept its rows"
        );
        // The recently used profile survives the sweep and still serves.
        assert!(cache
            .children(OTHER, &namespaces(), later)
            .unwrap()
            .is_some());
        assert_eq!(
            cache
                .db
                .query_row(
                    "SELECT count(*) FROM metadata_objects WHERE profile = ?1",
                    [OTHER],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            1,
            "a recently used profile was swept"
        );
    }

    #[test]
    fn a_damaged_cache_refuses_to_open_so_the_tree_falls_back_to_the_server() {
        let directory = tempfile::tempdir().unwrap();
        {
            let mut cache = cache(&directory);
            cache.align(PROFILE, TARGET).unwrap();
            cache
                .store(
                    PROFILE,
                    &namespaces(),
                    &[node("public", MetadataKind::Namespace, "")],
                    false,
                    NOW,
                    TARGET,
                )
                .unwrap();
        }
        let path = directory.path().join("metadata.sqlite3");
        std::fs::write(&path, b"this is not a database").unwrap();
        assert!(
            MetadataCache::open(directory.path(), NOW).is_err(),
            "a damaged cache pretended to work"
        );

        // Deleting the file is always safe: the next open rebuilds it empty.
        std::fs::remove_file(&path).unwrap();
        let cache = MetadataCache::open(directory.path(), NOW).unwrap();
        assert!(cache
            .children(PROFILE, &namespaces(), NOW)
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_file_written_by_an_older_layout_is_dropped_rather_than_read() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("metadata.sqlite3");
        // Version 1: objects with no database column, which this build's reads
        // and writes both name. Answering from it would mean a wrong tree.
        let old = Connection::open(&path).unwrap();
        old.execute_batch(
            "CREATE TABLE metadata_objects (\
             profile TEXT NOT NULL, namespace TEXT NOT NULL, name TEXT NOT NULL, \
             kind TEXT NOT NULL, detail TEXT NOT NULL, position INTEGER NOT NULL, \
             PRIMARY KEY (profile, namespace, name));\
             INSERT INTO metadata_objects VALUES ('p','','public','namespace','',0);\
             PRAGMA user_version = 1;",
        )
        .unwrap();
        drop(old);

        let mut cache = MetadataCache::open(directory.path(), NOW).unwrap();
        assert_eq!(
            cache
                .db
                .query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))
                .unwrap(),
            SCHEMA_VERSION
        );
        assert_eq!(
            cache
                .db
                .query_row("SELECT COUNT(*) FROM metadata_objects", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0,
            "rows from the previous layout survived the upgrade"
        );
        // And the rebuilt file works, rather than merely being empty.
        cache.align(PROFILE, TARGET).unwrap();
        assert!(cache
            .store(
                PROFILE,
                &databases(),
                &[node("shop", MetadataKind::Database, "queries run here")],
                false,
                NOW,
                TARGET,
            )
            .unwrap());
        assert_eq!(
            cache
                .children(PROFILE, &databases(), NOW)
                .unwrap()
                .unwrap()
                .nodes[0]
                .name,
            "shop"
        );
    }

    #[test]
    fn a_database_is_its_own_scope_so_two_of_them_never_answer_for_each_other() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = cache(&directory);
        cache.align(PROFILE, TARGET).unwrap();
        let other = Expansion::Namespaces {
            database: "warehouse".into(),
        };
        cache
            .store(
                PROFILE,
                &namespaces(),
                &[node("public", MetadataKind::Namespace, "")],
                false,
                NOW,
                TARGET,
            )
            .unwrap();
        // The same schema name in another database is a different listing, and
        // one that was never read must stay a miss rather than borrow it.
        assert!(cache.children(PROFILE, &other, NOW).unwrap().is_none());
        cache
            .store(
                PROFILE,
                &other,
                &[node("public", MetadataKind::Namespace, "")],
                false,
                NOW,
                TARGET,
            )
            .unwrap();
        let shop = cache
            .children(PROFILE, &namespaces(), NOW)
            .unwrap()
            .unwrap();
        let warehouse = cache.children(PROFILE, &other, NOW).unwrap().unwrap();
        assert_eq!(shop.nodes[0].id, "n\u{1f}shop\u{1f}public");
        assert_eq!(warehouse.nodes[0].id, "n\u{1f}warehouse\u{1f}public");
        // A database node addresses the database itself, not a schema in it.
        cache
            .store(
                PROFILE,
                &databases(),
                &[node("shop", MetadataKind::Database, "")],
                false,
                NOW,
                TARGET,
            )
            .unwrap();
        assert_eq!(
            cache
                .children(PROFILE, &databases(), NOW)
                .unwrap()
                .unwrap()
                .nodes[0]
                .id,
            "d\u{1f}shop"
        );
    }

    #[test]
    fn the_cache_file_is_private_and_versioned() {
        let directory = tempfile::tempdir().unwrap();
        let cache = cache(&directory);
        assert_eq!(
            cache
                .db
                .query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))
                .unwrap(),
            SCHEMA_VERSION
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = directory.path().join("metadata.sqlite3");
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "cache file is readable by others");
        }
    }
}
