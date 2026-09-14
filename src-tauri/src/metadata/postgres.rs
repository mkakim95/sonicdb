use super::model::*;
use crate::connections::model::{ConnectionDraft, TlsMode};
use std::time::Duration;
use tokio_postgres::{config::SslMode, Client, Config};

/// A tree expansion that hangs is a worse failure than one that reports a
/// timeout, so catalog reads do not inherit the profile's query timeout.
pub const QUERY_TIMEOUT: Duration = Duration::from_secs(15);

// Every statement is a fixed string. Schema, relation and search text are bound
// as parameters, so no identifier is ever formatted into SQL. Names beginning
// with pg_ are reserved by PostgreSQL for system schemas.
//
// Visibility follows what the role can actually read, which is per column:
// a table granted only some of its columns is still queryable, so a table-wide
// privilege test would hide an object the user can select from.
pub const NAMESPACES_SQL: &str = "SELECT n.nspname FROM pg_catalog.pg_namespace n \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') \
AND n.nspname NOT LIKE 'pg\\_%' \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
ORDER BY n.nspname LIMIT $1";
pub const RELATIONS_SQL: &str = "SELECT c.relname, c.relkind::text \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
ORDER BY c.relname LIMIT $2";
pub const COLUMNS_SQL: &str = "SELECT a.attname, \
pg_catalog.format_type(a.atttypid, a.atttypmod) \
FROM pg_catalog.pg_attribute a \
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
AND pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT') \
ORDER BY a.attnum LIMIT $3";
pub const SEARCH_SQL: &str = "SELECT namespace, object, field, kind FROM (\
SELECT n.nspname AS namespace, c.relname AS object, NULL::text AS field, \
c.relkind::text AS kind \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') \
AND n.nspname NOT LIKE 'pg\\_%' \
AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
AND c.relname ILIKE $1 ESCAPE '\\' \
UNION ALL \
SELECT n.nspname, c.relname, a.attname, c.relkind::text \
FROM pg_catalog.pg_attribute a \
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') \
AND n.nspname NOT LIKE 'pg\\_%' \
AND c.relkind IN ('r','p','v','m','f') \
AND a.attnum > 0 AND NOT a.attisdropped \
AND pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT') \
AND a.attname ILIKE $1 ESCAPE '\\'\
) hits ORDER BY namespace, object, field NULLS FIRST LIMIT $2";

// Dropping a JoinHandle alone would detach a running connection. This guard
// terminates it even if a catalog read times out or its future is dropped.
struct ConnectionTask(tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>);
impl Drop for ConnectionTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub struct PostgresCatalog {
    client: Client,
    _task: ConnectionTask,
    _tunnel: Option<crate::ssh::SshLease>,
}

fn relation_kind(relkind: &str) -> MetadataKind {
    if relkind == "v" || relkind == "m" {
        MetadataKind::View
    } else {
        MetadataKind::Table
    }
}

fn pg_error(error: tokio_postgres::Error) -> String {
    match error.code().map(|code| code.code()) {
        Some("28P01" | "28000") => {
            "Authentication failed. Check the username, password and server access rules."
        }
        Some("3D000") => "Database does not exist or is not accessible.",
        Some("57014") => "Reading object metadata timed out or was cancelled by the server.",
        Some("42501") => "The account is not allowed to read PostgreSQL catalog metadata.",
        Some(_) => "PostgreSQL rejected the metadata query. Check database permissions.",
        None => "Could not reach PostgreSQL to read object metadata. Check the host, network and TLS settings.",
    }
    .into()
}

impl PostgresCatalog {
    #[cfg(test)]
    pub async fn connect(draft: &ConnectionDraft, password: &str) -> Result<Self, String> {
        Self::connect_with_tunnel(draft, password, None).await
    }

    pub async fn connect_with_tunnel(
        draft: &ConnectionDraft,
        password: &str,
        tunnel: Option<crate::ssh::SshLease>,
    ) -> Result<Self, String> {
        draft.validate()?;
        if draft.ssh.is_some() && tunnel.is_none() {
            return Err("The SSH tunnel was not opened.".into());
        }
        let mut config = Config::new();
        config
            .host(&draft.host)
            .port(draft.port)
            .user(&draft.username)
            .password(password)
            .dbname(&draft.database)
            .application_name("NimbleDB metadata")
            .connect_timeout(Duration::from_secs(draft.connect_timeout_seconds))
            // The catalog connection never runs user SQL, so its statement
            // timeout is the metadata budget rather than the profile's.
            .options(format!(
                "-c statement_timeout={}",
                QUERY_TIMEOUT.as_millis()
            ));
        let connect = async {
            if let Some(tunnel) = &tunnel {
                let (client, task) = crate::ssh::postgres::connect(config, draft, tunnel).await?;
                return Ok((client, ConnectionTask(task)));
            }
            if draft.tls_mode == TlsMode::Disable {
                config.ssl_mode(SslMode::Disable);
                let (client, connection) = config
                    .connect(tokio_postgres::NoTls)
                    .await
                    .map_err(pg_error)?;
                Ok::<_, String>((client, ConnectionTask(tokio::spawn(connection))))
            } else {
                config.ssl_mode(SslMode::Require);
                let mut tls = native_tls::TlsConnector::builder();
                if let Some(pem) = &draft.ca_certificate_pem {
                    tls.add_root_certificate(
                        native_tls::Certificate::from_pem(pem.as_bytes())
                            .map_err(|_| "Invalid CA certificate.")?,
                    );
                }
                let tls = tls
                    .build()
                    .map_err(|_| "Could not initialize verified TLS.")?;
                let (client, connection) = config
                    .connect(postgres_native_tls::MakeTlsConnector::new(tls))
                    .await
                    .map_err(pg_error)?;
                Ok((client, ConnectionTask(tokio::spawn(connection))))
            }
        };
        let (client, task) =
            tokio::time::timeout(Duration::from_secs(draft.connect_timeout_seconds), connect)
                .await
                .map_err(|_| "Connecting to read object metadata timed out.")??;
        Ok(Self {
            client,
            _task: task,
            _tunnel: tunnel,
        })
    }

    pub async fn children(
        &self,
        expansion: &Expansion,
    ) -> Result<(Vec<MetadataNode>, bool), String> {
        // One row past the cap is requested so truncation is observed rather
        // than inferred from a full page.
        let limit = MAX_CHILDREN as i64 + 1;
        let rows = match expansion {
            Expansion::Namespaces => self.query(NAMESPACES_SQL, &[&limit]).await?,
            Expansion::Relations { namespace } => {
                self.query(RELATIONS_SQL, &[namespace, &limit]).await?
            }
            Expansion::Columns {
                namespace,
                relation,
            } => {
                self.query(COLUMNS_SQL, &[namespace, relation, &limit])
                    .await?
            }
        };
        let truncated = rows.len() > MAX_CHILDREN;
        let mut nodes = Vec::with_capacity(rows.len().min(MAX_CHILDREN));
        for row in rows.iter().take(MAX_CHILDREN) {
            let name: String = row.try_get(0).map_err(pg_error)?;
            identifier(&name)?;
            nodes.push(match expansion {
                Expansion::Namespaces => MetadataNode {
                    id: NodeId::Namespace {
                        namespace: name.clone(),
                    }
                    .encode(),
                    kind: MetadataKind::Namespace,
                    name,
                    detail: String::new(),
                    expandable: true,
                },
                Expansion::Relations { namespace } => {
                    let relkind: String = row.try_get(1).map_err(pg_error)?;
                    MetadataNode {
                        id: NodeId::Relation {
                            namespace: namespace.clone(),
                            relation: name.clone(),
                        }
                        .encode(),
                        kind: relation_kind(&relkind),
                        name,
                        detail: String::new(),
                        expandable: true,
                    }
                }
                Expansion::Columns {
                    namespace,
                    relation,
                } => MetadataNode {
                    id: NodeId::Column {
                        namespace: namespace.clone(),
                        relation: relation.clone(),
                        column: name.clone(),
                    }
                    .encode(),
                    kind: MetadataKind::Column,
                    detail: row.try_get(1).map_err(pg_error)?,
                    name,
                    expandable: false,
                },
            });
        }
        Ok((nodes, truncated))
    }

    pub async fn search(&self, term: &str) -> Result<MetadataSearchResult, String> {
        let limit = MAX_SEARCH_HITS as i64 + 1;
        let pattern = like_pattern(term);
        let rows = self.query(SEARCH_SQL, &[&pattern, &limit]).await?;
        let truncated = rows.len() > MAX_SEARCH_HITS;
        let mut hits = Vec::with_capacity(rows.len().min(MAX_SEARCH_HITS));
        for row in rows.iter().take(MAX_SEARCH_HITS) {
            let namespace: String = row.try_get(0).map_err(pg_error)?;
            let object: String = row.try_get(1).map_err(pg_error)?;
            let field: Option<String> = row.try_get(2).map_err(pg_error)?;
            let relkind: String = row.try_get(3).map_err(pg_error)?;
            identifier(&namespace)?;
            identifier(&object)?;
            if let Some(field) = &field {
                identifier(field)?;
            }
            hits.push(MetadataSearchHit {
                namespace,
                object,
                kind: match &field {
                    Some(_) => MetadataKind::Column,
                    None => relation_kind(&relkind),
                },
                column: field,
            });
        }
        Ok(MetadataSearchResult { hits, truncated })
    }

    async fn query(
        &self,
        sql: &'static str,
        params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
    ) -> Result<Vec<tokio_postgres::Row>, String> {
        tokio::time::timeout(QUERY_TIMEOUT, self.client.query(sql, params))
            .await
            .map_err(|_| "Reading object metadata from PostgreSQL timed out.")?
            .map_err(pg_error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STATEMENTS: [&str; 4] = [NAMESPACES_SQL, RELATIONS_SQL, COLUMNS_SQL, SEARCH_SQL];
    // Held here so a statement that drifts away from the shared predicates
    // fails a test rather than silently widening what the tree exposes.
    const VISIBLE_SCHEMA: &str = "n.nspname NOT IN ('pg_catalog','information_schema') \
AND n.nspname NOT LIKE 'pg\\_%'";
    const BROWSABLE: &str = "c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT')";
    const READABLE_COLUMN: &str = "pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT')";

    #[test]
    fn statements_are_fixed_text_that_binds_every_variable_part() {
        for sql in STATEMENTS {
            // A format placeholder would mean a name is interpolated somewhere.
            assert!(!sql.contains('{') && !sql.contains('}'), "{sql}");
            assert!(sql.contains("LIMIT $"), "{sql}");
            assert!(sql.contains("pg_catalog."), "{sql}");
            // A table-wide test hides a table whose columns are granted one by
            // one, which the role can still query. Visibility is per column.
            assert!(!sql.contains("has_table_privilege"), "{sql}");
        }
        // The unused composition constants document the shared predicates; keep
        // them identical to what the statements actually contain.
        assert!(SEARCH_SQL.contains(VISIBLE_SCHEMA));
        assert!(SEARCH_SQL.contains(BROWSABLE));
        assert!(RELATIONS_SQL.contains(BROWSABLE));
        assert!(COLUMNS_SQL.contains(READABLE_COLUMN));
        assert!(SEARCH_SQL.contains(READABLE_COLUMN));
        // Every level that takes an identifier binds it rather than embedding it.
        assert!(RELATIONS_SQL.contains("n.nspname = $1"));
        assert!(COLUMNS_SQL.contains("n.nspname = $1") && COLUMNS_SQL.contains("c.relname = $2"));
        // A bound LIKE pattern still needs its escape character declared.
        assert_eq!(SEARCH_SQL.matches("ILIKE $1 ESCAPE").count(), 2);
    }

    #[test]
    fn views_and_tables_are_told_apart_by_relkind() {
        for relkind in ["v", "m"] {
            assert_eq!(relation_kind(relkind), MetadataKind::View);
        }
        for relkind in ["r", "p", "f"] {
            assert_eq!(relation_kind(relkind), MetadataKind::Table);
        }
    }

    fn live_draft() -> ConnectionDraft {
        let mut draft = crate::connections::model::example();
        draft.host = "127.0.0.1".into();
        draft.port = std::env::var("NIMBLEDB_TEST_PG_PORT")
            .unwrap()
            .parse()
            .unwrap();
        draft.username = "nimbledb".into();
        draft.database = "nimbledb".into();
        draft.tls_mode = TlsMode::Disable;
        draft
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on NIMBLEDB_TEST_PG_PORT"]
    async fn live_tree_is_lazy_exact_and_bound() {
        let catalog = PostgresCatalog::connect(&live_draft(), "nimbledb-test-only")
            .await
            .unwrap();
        catalog
            .client
            .batch_execute(
                "DROP SCHEMA IF EXISTS meta_probe CASCADE; \
                 CREATE SCHEMA meta_probe; \
                 CREATE TABLE meta_probe.\"or ders\" (id bigint, total numeric(20,4)); \
                 CREATE VIEW meta_probe.recent AS SELECT 1 AS one;",
            )
            .await
            .unwrap();

        let (namespaces, truncated) = catalog.children(&Expansion::Namespaces).await.unwrap();
        assert!(!truncated);
        assert!(namespaces.iter().all(|node| !node.name.starts_with("pg_")
            && node.name != "information_schema"
            && node.kind == MetadataKind::Namespace));
        assert!(namespaces.iter().any(|node| node.name == "meta_probe"));

        let (relations, _) = catalog
            .children(&Expansion::Relations {
                namespace: "meta_probe".into(),
            })
            .await
            .unwrap();
        let kinds: Vec<_> = relations
            .iter()
            .map(|node| (node.name.as_str(), node.kind))
            .collect();
        assert_eq!(
            kinds,
            vec![
                ("or ders", MetadataKind::Table),
                ("recent", MetadataKind::View)
            ]
        );

        let (columns, _) = catalog
            .children(&Expansion::Columns {
                namespace: "meta_probe".into(),
                relation: "or ders".into(),
            })
            .await
            .unwrap();
        assert_eq!(
            columns
                .iter()
                .map(|node| (node.name.as_str(), node.detail.as_str()))
                .collect::<Vec<_>>(),
            vec![("id", "bigint"), ("total", "numeric(20,4)")]
        );
        assert!(columns.iter().all(|node| !node.expandable));

        // A hostile name is data, so it simply matches nothing.
        let (none, _) = catalog
            .children(&Expansion::Relations {
                namespace: "meta_probe'; DROP SCHEMA meta_probe CASCADE; --".into(),
            })
            .await
            .unwrap();
        assert!(none.is_empty());
        assert!(!catalog
            .children(&Expansion::Relations {
                namespace: "meta_probe".into()
            })
            .await
            .unwrap()
            .0
            .is_empty());

        catalog
            .client
            .batch_execute("DROP SCHEMA meta_probe CASCADE;")
            .await
            .unwrap();
    }

    /// Fixture DDL runs on its own connection: the catalog connection caps every
    /// statement at the metadata budget, which building and dropping thousands
    /// of tables exceeds, and it is meant to read rather than write anyway.
    async fn fixture_client(draft: &ConnectionDraft) -> (Client, ConnectionTask) {
        let mut config = Config::new();
        config
            .host(&draft.host)
            .port(draft.port)
            .user(&draft.username)
            .password("nimbledb-test-only")
            .dbname(&draft.database)
            .application_name("NimbleDB metadata fixture")
            .ssl_mode(SslMode::Disable);
        let (client, connection) = config.connect(tokio_postgres::NoTls).await.unwrap();
        (client, ConnectionTask(tokio::spawn(connection)))
    }

    /// Timings are evidence, not a UI latency gate: they come from a debug test
    /// process. What is asserted is that every level stays bounded no matter how
    /// large the schema is, which is what keeps the tree usable.
    fn report(engine: &str, body: serde_json::Value) {
        if let Ok(directory) = std::env::var("NIMBLEDB_METADATA_OUTPUT") {
            std::fs::create_dir_all(&directory).unwrap();
            std::fs::write(
                std::path::Path::new(&directory).join(format!("{engine}.json")),
                serde_json::to_vec_pretty(&body).unwrap(),
            )
            .unwrap();
        }
        println!(
            "NIMBLEDB_METADATA {}",
            serde_json::to_string(&body).unwrap()
        );
    }

    /// Milliseconds for five repetitions, as median and worst case.
    fn timings(samples: &mut [f64]) -> serde_json::Value {
        samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let max = samples[samples.len() - 1];
        assert!(max < 5_000.0, "an expansion took {max} ms");
        serde_json::json!({ "p50": samples[samples.len() / 2], "max": max })
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on NIMBLEDB_TEST_PG_PORT"]
    async fn live_large_schema_expansion_stays_bounded() {
        let Ok(scale) = std::env::var("NIMBLEDB_METADATA_SCALE") else {
            return;
        };
        let tables: usize = scale.parse().unwrap_or(4_000);
        const CHUNK: usize = 500;
        let draft = live_draft();
        let catalog = PostgresCatalog::connect(&draft, "nimbledb-test-only")
            .await
            .unwrap();
        // Building the fixture is not measured; only reading it is.
        let (fixture, _task) = fixture_client(&draft).await;
        fixture
            .batch_execute("DROP SCHEMA IF EXISTS scale_probe CASCADE; CREATE SCHEMA scale_probe;")
            .await
            .unwrap();
        // In chunks, because one transaction touching every table exhausts the
        // lock table long before the catalog notices. That is a property of the
        // fixture, not of reading it.
        for start in (1..=tables).step_by(CHUNK) {
            let end = (start + CHUNK - 1).min(tables);
            fixture
                .batch_execute(&format!(
                    "DO $$ BEGIN FOR i IN {start}..{end} LOOP EXECUTE format(\
                     'CREATE TABLE scale_probe.t_%s (id bigint, label text, amount numeric, \
                     created_at timestamptz)', i); END LOOP; END $$;"
                ))
                .await
                .unwrap();
        }
        fixture
            .batch_execute(
                "DO $$ DECLARE cols text; BEGIN \
                 SELECT string_agg(format('c_%s integer', g), ', ') INTO cols \
                 FROM generate_series(1, 1500) g; \
                 EXECUTE format('CREATE TABLE scale_probe.wide (%s)', cols); END $$;",
            )
            .await
            .unwrap();
        fixture
            .batch_execute(
                "DO $$ BEGIN FOR i IN 1..40 LOOP \
                 EXECUTE format('DROP SCHEMA IF EXISTS scale_ns_%s CASCADE', i); \
                 EXECUTE format('CREATE SCHEMA scale_ns_%s', i); END LOOP; END $$;",
            )
            .await
            .unwrap();

        let mut namespaces = Vec::new();
        let mut relations = Vec::new();
        let mut columns = Vec::new();
        let mut search = Vec::new();
        let mut namespace_count = 0;
        for _ in 0..5 {
            let start = std::time::Instant::now();
            let (nodes, truncated) = catalog.children(&Expansion::Namespaces).await.unwrap();
            namespaces.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(!truncated);
            namespace_count = nodes.len();

            let start = std::time::Instant::now();
            let (nodes, truncated) = catalog
                .children(&Expansion::Relations {
                    namespace: "scale_probe".into(),
                })
                .await
                .unwrap();
            relations.push(start.elapsed().as_secs_f64() * 1000.0);
            // The cap is what bounds the tree, not the size of the schema.
            assert_eq!(nodes.len(), MAX_CHILDREN);
            assert!(truncated);

            let start = std::time::Instant::now();
            let (nodes, truncated) = catalog
                .children(&Expansion::Columns {
                    namespace: "scale_probe".into(),
                    relation: "wide".into(),
                })
                .await
                .unwrap();
            columns.push(start.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(nodes.len(), MAX_CHILDREN);
            assert!(truncated);

            let start = std::time::Instant::now();
            let found = catalog.search("c_1").await.unwrap();
            search.push(start.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(found.hits.len(), MAX_SEARCH_HITS);
            assert!(found.truncated);
        }
        // Expanding the root reads namespaces alone: thousands of tables exist,
        // and none of them is in the reply.
        assert!((41..MAX_CHILDREN).contains(&namespace_count));

        report(
            "postgres",
            serde_json::json!({
                "engine": "postgresql",
                "namespaces": namespace_count,
                "tablesInLargestNamespace": tables + 1,
                "columnsInWidestTable": 1500,
                "perNodeCap": MAX_CHILDREN,
                "searchHitCap": MAX_SEARCH_HITS,
                "namespacesMs": timings(&mut namespaces),
                "relationsMs": timings(&mut relations),
                "columnsMs": timings(&mut columns),
                "searchMs": timings(&mut search),
            }),
        );

        for start in (1..=tables).step_by(CHUNK) {
            let end = (start + CHUNK - 1).min(tables);
            fixture
                .batch_execute(&format!(
                    "DO $$ BEGIN FOR i IN {start}..{end} LOOP \
                     EXECUTE format('DROP TABLE scale_probe.t_%s', i); END LOOP; END $$;"
                ))
                .await
                .unwrap();
        }
        fixture
            .batch_execute(
                "DROP SCHEMA scale_probe CASCADE; \
                 DO $$ BEGIN FOR i IN 1..40 LOOP \
                 EXECUTE format('DROP SCHEMA scale_ns_%s CASCADE', i); END LOOP; END $$;",
            )
            .await
            .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on NIMBLEDB_TEST_PG_PORT"]
    async fn live_column_grants_keep_their_table_and_only_granted_columns_visible() {
        let admin = PostgresCatalog::connect(&live_draft(), "nimbledb-test-only")
            .await
            .unwrap();
        admin
            .client
            .batch_execute(
                "DROP SCHEMA IF EXISTS grant_probe CASCADE; \
                 DROP ROLE IF EXISTS nimbledb_column_reader; \
                 CREATE SCHEMA grant_probe; \
                 CREATE TABLE grant_probe.payroll (id bigint, salary numeric, note text); \
                 CREATE TABLE grant_probe.ungranted (id bigint); \
                 CREATE ROLE nimbledb_column_reader LOGIN PASSWORD 'nimbledb-test-only'; \
                 GRANT USAGE ON SCHEMA grant_probe TO nimbledb_column_reader; \
                 GRANT SELECT (id, salary) ON grant_probe.payroll TO nimbledb_column_reader;",
            )
            .await
            .unwrap();

        let mut draft = live_draft();
        draft.username = "nimbledb_column_reader".into();
        let reader = PostgresCatalog::connect(&draft, "nimbledb-test-only")
            .await
            .unwrap();

        // A column grant makes the table readable, so hiding it would hide an
        // object this role can query.
        let (relations, _) = reader
            .children(&Expansion::Relations {
                namespace: "grant_probe".into(),
            })
            .await
            .unwrap();
        assert_eq!(
            relations
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            vec!["payroll"],
            "a table granted by column must be listed, and one granted nothing must not"
        );

        // The columns it cannot read stay hidden.
        let (columns, _) = reader
            .children(&Expansion::Columns {
                namespace: "grant_probe".into(),
                relation: "payroll".into(),
            })
            .await
            .unwrap();
        assert_eq!(
            columns
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            vec!["id", "salary"]
        );

        let found = reader.search("payroll").await.unwrap();
        assert!(found.hits.iter().any(|hit| hit.object == "payroll"));
        let hidden = reader.search("ungranted").await.unwrap();
        assert!(hidden.hits.is_empty());
        let note = reader.search("note").await.unwrap();
        assert!(note
            .hits
            .iter()
            .all(|hit| hit.column.as_deref() != Some("note")));

        drop(reader);
        admin
            .client
            .batch_execute("DROP SCHEMA grant_probe CASCADE; DROP ROLE nimbledb_column_reader;")
            .await
            .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on NIMBLEDB_TEST_PG_PORT"]
    async fn live_search_matches_objects_and_columns_and_keeps_wildcards_literal() {
        let catalog = PostgresCatalog::connect(&live_draft(), "nimbledb-test-only")
            .await
            .unwrap();
        catalog
            .client
            .batch_execute(
                "DROP SCHEMA IF EXISTS meta_search CASCADE; \
                 CREATE SCHEMA meta_search; \
                 CREATE TABLE meta_search.orders (order_ref text); \
                 CREATE TABLE meta_search.\"100%_rate\" (value int);",
            )
            .await
            .unwrap();

        let result = catalog.search("order").await.unwrap();
        assert!(!result.truncated);
        assert!(result.hits.iter().any(|hit| hit.object == "orders"
            && hit.column.is_none()
            && hit.kind == MetadataKind::Table));
        assert!(result
            .hits
            .iter()
            .any(|hit| hit.column.as_deref() == Some("order_ref")
                && hit.kind == MetadataKind::Column));

        // Escaped wildcards match the literal name, not everything.
        let literal = catalog.search("100%_rate").await.unwrap();
        assert_eq!(literal.hits.len(), 1);
        assert_eq!(literal.hits[0].object, "100%_rate");
        // The same characters unescaped would match far more than one object.
        assert!(!catalog.search("100").await.unwrap().hits.is_empty());

        catalog
            .client
            .batch_execute("DROP SCHEMA meta_search CASCADE;")
            .await
            .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on NIMBLEDB_TEST_PG_PORT"]
    async fn live_listing_is_capped_and_reports_truncation() {
        let catalog = PostgresCatalog::connect(&live_draft(), "nimbledb-test-only")
            .await
            .unwrap();
        let mut ddl = String::from(
            "DROP SCHEMA IF EXISTS meta_wide CASCADE; CREATE SCHEMA meta_wide; \
             CREATE TABLE meta_wide.base ();",
        );
        for index in 0..=MAX_CHILDREN {
            ddl.push_str(&format!(
                "CREATE VIEW meta_wide.v{index} AS SELECT {index} AS n;"
            ));
        }
        catalog.client.batch_execute(&ddl).await.unwrap();

        let (nodes, truncated) = catalog
            .children(&Expansion::Relations {
                namespace: "meta_wide".into(),
            })
            .await
            .unwrap();
        assert!(truncated);
        assert_eq!(nodes.len(), MAX_CHILDREN);

        catalog
            .client
            .batch_execute("DROP SCHEMA meta_wide CASCADE;")
            .await
            .unwrap();
    }
}

#[cfg(test)]
mod ssh_guard_tests {
    use super::*;
    #[tokio::test]
    async fn ssh_connections_cannot_fall_back_to_direct_transport() {
        let mut draft = crate::connections::model::example();
        draft.ssh = Some(crate::ssh::model::example());
        draft.host = "127.0.0.1".into();
        draft.port = 1;
        let error = PostgresCatalog::connect(&draft, "secret")
            .await
            .err()
            .expect("An SSH profile without its tunnel must be refused");
        assert!(error.contains("SSH"), "{error}");
    }
}
