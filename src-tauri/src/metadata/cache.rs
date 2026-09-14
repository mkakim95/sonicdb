use super::model::{Expansion, MetadataKind, MetadataNode};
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

const SCHEMA: &str = "\
CREATE TABLE IF NOT EXISTS metadata_targets (\
profile TEXT PRIMARY KEY NOT NULL, fingerprint TEXT NOT NULL);\
CREATE TABLE IF NOT EXISTS metadata_objects (\
profile TEXT NOT NULL, namespace TEXT NOT NULL, name TEXT NOT NULL, \
kind TEXT NOT NULL, detail TEXT NOT NULL, position INTEGER NOT NULL, \
PRIMARY KEY (profile, namespace, name));\
CREATE TABLE IF NOT EXISTS metadata_columns (\
profile TEXT NOT NULL, namespace TEXT NOT NULL, relation TEXT NOT NULL, \
name TEXT NOT NULL, detail TEXT NOT NULL, position INTEGER NOT NULL, \
PRIMARY KEY (profile, namespace, relation, name));\
CREATE TABLE IF NOT EXISTS metadata_cache_state (\
profile TEXT NOT NULL, parent TEXT NOT NULL, truncated INTEGER NOT NULL, \
loaded_at_ms INTEGER NOT NULL, PRIMARY KEY (profile, parent));\
PRAGMA user_version = 1;";

/// A name may contain any character, so parts are length-prefixed. Joining them
/// with a separator alone would let two different targets produce one string.
fn part(value: &str) -> String {
    format!("{}:{value}", value.len())
}

// FNV-1a. A CA certificate is too large to embed in the fingerprint, and this
// stays identical across toolchains, unlike the standard library's hasher.
fn digest(value: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in value.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Identify the target a cache entry belongs to. Object visibility follows the
/// role, so a different username must not read what the previous one could see.
pub fn fingerprint(draft: &ConnectionDraft) -> String {
    use crate::connections::model::{Engine, TlsMode};
    let engine = match draft.engine {
        Engine::PostgreSql => "postgresql",
        Engine::ClickHouse => "clickhouse",
    };
    let tls = match draft.tls_mode {
        TlsMode::VerifyFull => "verify-full",
        TlsMode::Disable => "disable",
    };
    let route = match &draft.ssh {
        None => "direct".to_string(),
        Some(ssh) => format!(
            "ssh|{}|{}|{}|{}",
            part(&ssh.host),
            ssh.port,
            part(&ssh.username),
            part(&ssh.private_key_path)
        ),
    };
    // The leading number is the fingerprint format itself: changing how a
    // target is described has to invalidate every entry written before it.
    format!(
        "2|{}|{}|{}|{}|{}|{}|{:016x}|{}",
        part(engine),
        part(&draft.host),
        part(&draft.port.to_string()),
        part(&draft.database),
        part(&draft.username),
        part(tls),
        digest(draft.ca_certificate_pem.as_deref().unwrap_or_default()),
        route
    )
}

/// The scope a listing belongs to. The empty string is the namespace root, so a
/// scope record always exists for a complete listing.
fn scope(expansion: &Expansion) -> String {
    match expansion {
        Expansion::Namespaces => String::new(),
        Expansion::Relations { namespace } => super::model::NodeId::Namespace {
            namespace: namespace.clone(),
        }
        .encode(),
        Expansion::Columns {
            namespace,
            relation,
        } => super::model::NodeId::Relation {
            namespace: namespace.clone(),
            relation: relation.clone(),
        }
        .encode(),
    }
}

fn kind_name(kind: MetadataKind) -> &'static str {
    match kind {
        MetadataKind::Namespace => "namespace",
        MetadataKind::Table => "table",
        MetadataKind::View => "view",
        MetadataKind::Column => "column",
    }
}

fn kind_from(name: &str) -> Result<MetadataKind, String> {
    match name {
        "namespace" => Ok(MetadataKind::Namespace),
        "table" => Ok(MetadataKind::Table),
        "view" => Ok(MetadataKind::View),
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
        let nodes = match expansion {
            Expansion::Namespaces => self.objects(profile, "")?,
            Expansion::Relations { namespace } => self.objects(profile, namespace)?,
            Expansion::Columns {
                namespace,
                relation,
            } => self.columns(profile, namespace, relation)?,
        };
        Ok(Some(CachedScope {
            nodes,
            truncated: truncated != 0,
            loaded_at_ms,
        }))
    }

    fn objects(&self, profile: &str, namespace: &str) -> Result<Vec<MetadataNode>, String> {
        self.db
            .prepare(
                "SELECT name, kind, detail FROM metadata_objects \
                 WHERE profile = ?1 AND namespace = ?2 ORDER BY position",
            )
            .and_then(|mut statement| {
                statement
                    .query_map([profile, namespace], |row| {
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
                        MetadataKind::Namespace => super::model::NodeId::Namespace {
                            namespace: name.clone(),
                        },
                        _ => super::model::NodeId::Relation {
                            namespace: namespace.to_string(),
                            relation: name.clone(),
                        },
                    }
                    .encode(),
                    kind,
                    name,
                    detail,
                    expandable: true,
                })
            })
            .collect()
    }

    fn columns(
        &self,
        profile: &str,
        namespace: &str,
        relation: &str,
    ) -> Result<Vec<MetadataNode>, String> {
        self.db
            .prepare(
                "SELECT name, detail FROM metadata_columns \
                 WHERE profile = ?1 AND namespace = ?2 AND relation = ?3 ORDER BY position",
            )
            .and_then(|mut statement| {
                statement
                    .query_map([profile, namespace, relation], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })?
                    .collect::<Result<Vec<_>, _>>()
            })
            .map_err(|_| STORAGE_ERROR.to_string())
            .map(|rows| {
                rows.into_iter()
                    .map(|(name, detail)| MetadataNode {
                        id: super::model::NodeId::Column {
                            namespace: namespace.to_string(),
                            relation: relation.to_string(),
                            column: name.clone(),
                        }
                        .encode(),
                        kind: MetadataKind::Column,
                        name,
                        detail,
                        expandable: false,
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
        if self.target(profile).as_deref() != Some(fingerprint) {
            return Ok(false);
        }
        let scope = scope(expansion);
        let transaction = self.db.transaction().map_err(|_| STORAGE_ERROR)?;
        match expansion {
            Expansion::Namespaces | Expansion::Relations { .. } => {
                let namespace = match expansion {
                    Expansion::Relations { namespace } => namespace.as_str(),
                    _ => "",
                };
                transaction
                    .execute(
                        "DELETE FROM metadata_objects WHERE profile = ?1 AND namespace = ?2",
                        [profile, namespace],
                    )
                    .map_err(|_| STORAGE_ERROR)?;
                for (position, node) in nodes.iter().enumerate() {
                    transaction
                        .execute(
                            "INSERT OR REPLACE INTO metadata_objects \
                             (profile, namespace, name, kind, detail, position) \
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                            rusqlite::params![
                                profile,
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
            } => {
                transaction
                    .execute(
                        "DELETE FROM metadata_columns \
                         WHERE profile = ?1 AND namespace = ?2 AND relation = ?3",
                        [profile, namespace.as_str(), relation.as_str()],
                    )
                    .map_err(|_| STORAGE_ERROR)?;
                for (position, node) in nodes.iter().enumerate() {
                    transaction
                        .execute(
                            "INSERT OR REPLACE INTO metadata_columns \
                             (profile, namespace, relation, name, detail, position) \
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                            rusqlite::params![
                                profile,
                                namespace,
                                relation,
                                node.name,
                                node.detail,
                                position as i64
                            ],
                        )
                        .map_err(|_| STORAGE_ERROR)?;
                }
            }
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
        }
    }

    fn namespaces() -> Expansion {
        Expansion::Namespaces
    }
    fn relations() -> Expansion {
        Expansion::Relations {
            namespace: "public".into(),
        }
    }
    fn columns() -> Expansion {
        Expansion::Columns {
            namespace: "public".into(),
            relation: "or ders".into(),
        }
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
    fn the_cache_file_is_private_and_versioned() {
        let directory = tempfile::tempdir().unwrap();
        let cache = cache(&directory);
        assert_eq!(
            cache
                .db
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            1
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
