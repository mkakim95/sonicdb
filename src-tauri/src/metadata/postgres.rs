use super::model::*;
use super::objects::{
    postgres_actions, postgres_catalog, postgres_definition, search, ObjectAction, ObjectGroup,
    ObjectScope, ObjectSql,
};
#[cfg(test)]
use super::objects::{postgres_catalog::PgObject, ObjectIdentity};
#[cfg(test)]
use crate::connections::model::TlsMode;
use crate::connections::model::{ConnectionDraft, Engine};
use std::time::Duration;
use tokio_postgres::Client;
#[cfg(test)]
use tokio_postgres::{config::SslMode, Config};

/// A tree expansion that hangs is a worse failure than one that reports a
/// timeout, so catalog reads do not inherit the profile's query timeout.
pub const QUERY_TIMEOUT: Duration = Duration::from_secs(15);
/// How many of a server's databases one profile browses at a time. PostgreSQL
/// cannot read another database's catalog on the connection it is on, so each
/// database costs a connection of its own; this bound is what keeps a server
/// with dozens of them from being held open all at once. The least recently
/// used is dropped, which costs one reconnection rather than a wrong tree.
pub const MAX_OPEN_DATABASES: usize = 4;

// Every statement is a fixed string. Schema, relation and search text are bound
// as parameters, so no identifier is ever formatted into SQL. Names beginning
// with pg_ are reserved by PostgreSQL for system schemas.
//
// Visibility follows what the role can actually read, which is per column:
// a table granted only some of its columns is still queryable, so a table-wide
// privilege test would hide an object the user can select from. Databases
// follow the same rule with CONNECT: one the role cannot open would be a node
// that only ever answers with a permission error.
// The chosen databases are bound as one array, so narrowing the tree narrows
// the query: `LIMIT` then counts what was chosen rather than cutting the
// server's alphabet short of it. An empty array means every one of them.
pub const DATABASES_SQL: &str = "SELECT d.datname FROM pg_catalog.pg_database d \
WHERE d.datallowconn AND NOT d.datistemplate \
AND pg_catalog.has_database_privilege(d.oid,'CONNECT') \
AND (cardinality($2::text[]) = 0 OR d.datname = ANY($2::text[])) \
ORDER BY d.datname LIMIT $1";
pub const NAMESPACES_SQL: &str = "SELECT n.nspname FROM pg_catalog.pg_namespace n \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') \
AND n.nspname NOT LIKE 'pg\\_%' \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
ORDER BY n.nspname LIMIT $1";
pub const RELATIONS_SQL: &str = "SELECT c.relname, c.relkind::text, c.relispartition \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
ORDER BY c.relname LIMIT $2";
pub const COLUMNS_SQL: &str = "SELECT a.attname, \
pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, \
EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid \
AND k.contype = 'p' AND a.attnum = ANY(k.conkey)) \
FROM pg_catalog.pg_attribute a \
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
AND pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT') \
ORDER BY a.attnum LIMIT $3";
pub const GROUPS_SQL: &str = "SELECT \
(SELECT count(*) FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('p','u')), \
(SELECT count(*) FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f'), \
(SELECT count(*) FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid) \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 \
AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT $3";
const TRIGGER_COUNT_SQL: &str = "SELECT \
(SELECT count(*) FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal) \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT $3";
const CONSTRAINT_COUNT_SQL: &str = "SELECT \
(SELECT count(*) FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('c','x')) \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT $3";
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

/// The first half of `SEARCH_SQL` alone: what Go to Table asks for, where a
/// column named like the term would only crowd the tables out of the cap.
pub const OBJECT_SEARCH_SQL: &str = "SELECT n.nspname, c.relname, NULL::text, c.relkind::text \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') \
AND n.nspname NOT LIKE 'pg\\_%' \
AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
AND c.relname ILIKE $1 ESCAPE '\\' \
ORDER BY n.nspname, c.relname LIMIT $2";
/// A relation's definition, assembled by the server from its own catalog so
/// types, defaults and constraints read exactly as PostgreSQL prints them. A
/// view is its stored query; a table is its columns, constraints, partition
/// key and the indexes no constraint already owns. Needs PostgreSQL 12 for
/// `attgenerated`.
pub const DDL_SQL: &str = "SELECT CASE WHEN c.relkind IN ('v','m') THEN \
'CREATE ' || CASE WHEN c.relkind = 'm' THEN 'MATERIALIZED ' ELSE '' END || 'VIEW ' \
|| pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(c.relname) \
|| E' AS\\n' || pg_catalog.pg_get_viewdef(c.oid, true) \
ELSE \
'CREATE ' || CASE WHEN c.relkind = 'f' THEN 'FOREIGN ' ELSE '' END || 'TABLE ' \
|| pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(c.relname) || E' (\\n' \
|| pg_catalog.array_to_string(ARRAY(\
SELECT '    ' || pg_catalog.quote_ident(a.attname) || ' ' \
|| pg_catalog.format_type(a.atttypid, a.atttypmod) \
|| CASE WHEN a.attidentity = 'a' THEN ' GENERATED ALWAYS AS IDENTITY' \
WHEN a.attidentity = 'd' THEN ' GENERATED BY DEFAULT AS IDENTITY' \
WHEN a.attgenerated = 's' THEN ' GENERATED ALWAYS AS (' || pg_catalog.pg_get_expr(d.adbin, d.adrelid) || ') STORED' \
WHEN d.adbin IS NOT NULL THEN ' DEFAULT ' || pg_catalog.pg_get_expr(d.adbin, d.adrelid) \
ELSE '' END \
|| CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END \
FROM pg_catalog.pg_attribute a \
LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
ORDER BY a.attnum) \
|| ARRAY(\
SELECT '    CONSTRAINT ' || pg_catalog.quote_ident(k.conname) || ' ' \
|| pg_catalog.pg_get_constraintdef(k.oid, true) \
FROM pg_catalog.pg_constraint k \
WHERE k.conrelid = c.oid AND k.contype IN ('p','u','f','c','x') \
ORDER BY CASE k.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'f' THEN 2 ELSE 3 END, k.conname), \
E',\\n') || E'\\n)' \
|| CASE WHEN c.relkind = 'p' THEN E'\\nPARTITION BY ' || pg_catalog.pg_get_partkeydef(c.oid) ELSE '' END \
|| COALESCE((SELECT E'\\nSERVER ' || pg_catalog.quote_ident(fs.srvname) \
|| CASE WHEN ft.ftoptions IS NULL THEN '' ELSE E'\\nOPTIONS (' || pg_catalog.array_to_string(ARRAY(\
SELECT pg_catalog.quote_ident(pg_catalog.split_part(o, '=', 1)) || ' ' \
|| pg_catalog.quote_literal(pg_catalog.substr(o, pg_catalog.strpos(o, '=') + 1)) \
FROM pg_catalog.unnest(ft.ftoptions) AS o), ', ') || ')' END \
FROM pg_catalog.pg_foreign_table ft JOIN pg_catalog.pg_foreign_server fs ON fs.oid = ft.ftserver \
WHERE ft.ftrelid = c.oid AND c.relkind = 'f'), '') \
|| ';' \
|| COALESCE((SELECT E'\\n\\n' || pg_catalog.string_agg(pg_catalog.pg_get_indexdef(i.indexrelid) || ';', E'\\n' \
ORDER BY i.indexrelid) \
FROM pg_catalog.pg_index i \
WHERE i.indrelid = c.oid AND NOT EXISTS (\
SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conindid = i.indexrelid AND k.conrelid = c.oid)), '') \
END \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 \
AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
LIMIT $3";
/// How many databases one search reads. Each costs a catalog query on a
/// connection of its own, and at most `MAX_OPEN_DATABASES` stay open.
pub const MAX_SEARCH_DATABASES: usize = 16;

// Dropping a JoinHandle alone would detach a running connection. This guard
// terminates it even if a catalog read times out or its future is dropped.
#[cfg(test)]
struct ConnectionTask(tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>);
#[cfg(test)]
impl Drop for ConnectionTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// One database's catalog connection.
struct Connected {
    database: String,
    client: Client,
    _task: crate::connections::postgres_wire::Task,
    _route: crate::connections::postgres_wire::Route,
}

pub struct PostgresCatalog {
    pub(super) draft: ConnectionDraft,
    /// The databases the profile chose to see, empty for all of them. Held
    /// apart from the draft because listing the choices themselves — what the
    /// connection form's picker does — is the same read with no choice made.
    pub(super) chosen: Vec<String>,
    password: zeroize::Zeroizing<String>,
    tunnel: Option<crate::ssh::SshLease>,
    /// Open connections, least recently used first.
    open: Vec<Connected>,
}

/// The relation kinds keep their node ids; a materialized view and a foreign
/// table are told apart so menus and icons can name them, without widening
/// what the data editor accepts.
fn relation_kind(relkind: &str) -> MetadataKind {
    match relkind {
        "v" => MetadataKind::View,
        "m" => MetadataKind::MaterializedView,
        "f" => MetadataKind::ForeignTable,
        _ => MetadataKind::Table,
    }
}

pub(super) fn search_result(
    hits: Vec<MetadataSearchHit>,
    truncated: bool,
    scope: Vec<String>,
    mut failures: Vec<MetadataSearchFailure>,
    database_failures: Vec<MetadataSearchFailure>,
) -> Result<MetadataSearchResult, String> {
    if scope.is_empty() && hits.is_empty() {
        if let Some(failure) = database_failures.first() {
            return Err(failure.message.clone());
        }
    }
    failures.extend(database_failures);
    Ok(MetadataSearchResult {
        hits,
        truncated,
        scope,
        failures,
    })
}

/// Count each optional catalog independently. A failed count leaves an
/// expandable group marked unavailable, so its own read can report and retry
/// the error without discarding columns or other groups.
async fn relation_groups<F, Fut>(
    database: &Option<String>,
    namespace: &str,
    relation: &str,
    mut read: F,
) -> Result<Vec<MetadataNode>, String>
where
    F: FnMut(&'static str) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<i64>, String>>,
{
    let counts = read(GROUPS_SQL).await;
    if matches!(&counts, Ok(values) if values.is_empty()) {
        return Ok(Vec::new());
    }
    let mut groups = Vec::new();
    for (index, group) in KeyGroup::ALL.into_iter().enumerate() {
        let count = counts
            .as_ref()
            .ok()
            .and_then(|values| values.get(index))
            .copied();
        if count == Some(0) {
            continue;
        }
        groups.push(MetadataNode {
            id: NodeId::Group {
                database: database.clone(),
                namespace: namespace.to_string(),
                relation: relation.to_string(),
                group,
            }
            .encode(),
            kind: MetadataKind::Group,
            name: group.label().into(),
            detail: count
                .map(|n| n.to_string())
                .unwrap_or_else(|| "Unavailable".into()),
            expandable: true,
            primary_key: false,
            capabilities: None,
        });
    }
    if let Some(database) = database {
        for (sql, group) in [
            (TRIGGER_COUNT_SQL, ObjectGroup::Triggers),
            (CONSTRAINT_COUNT_SQL, ObjectGroup::Constraints),
        ] {
            let counts = read(sql).await;
            if matches!(&counts, Ok(values) if values.is_empty()) {
                continue;
            }
            let count = counts
                .as_ref()
                .ok()
                .and_then(|values| values.first())
                .copied();
            if count == Some(0) {
                continue;
            }
            let mut node = postgres_catalog::relation_group(
                database,
                namespace,
                relation,
                group,
                count.unwrap_or(0),
            );
            if count.is_none() {
                node.detail = "Unavailable".into();
            }
            groups.push(node);
        }
    }
    Ok(groups)
}

pub(in crate::metadata) fn catalog_error(error: tokio_postgres::Error) -> String {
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

pub(in crate::metadata) async fn query(
    client: &Client,
    sql: &'static str,
    params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
) -> Result<Vec<tokio_postgres::Row>, String> {
    tokio::time::timeout(QUERY_TIMEOUT, client.query(sql, params))
        .await
        .map_err(|_| "Reading object metadata from PostgreSQL timed out.")?
        .map_err(catalog_error)
}

/// Submit a query whose client-side inactivity budget is owned by `pipeline`.
/// The connection also enforces PostgreSQL's per-statement timeout.
pub(in crate::metadata) async fn query_for_pipeline(
    client: &Client,
    sql: &'static str,
    params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
) -> Result<Vec<tokio_postgres::Row>, String> {
    client.query(sql, params).await.map_err(catalog_error)
}

/// Pipeline a bounded batch without spawning detached work. A reply resets
/// the inactivity budget for queued statements; result order stays stable.
pub(in crate::metadata) async fn pipeline<F, T, const N: usize>(
    requests: [F; N],
    timeout_message: &str,
) -> [Result<T, String>; N]
where
    F: std::future::Future<Output = Result<T, String>>,
{
    pipeline_with_timeout(requests, QUERY_TIMEOUT, timeout_message).await
}

async fn pipeline_with_timeout<F, T, const N: usize>(
    requests: [F; N],
    budget: Duration,
    timeout_message: &str,
) -> [Result<T, String>; N]
where
    F: std::future::Future<Output = Result<T, String>>,
{
    use futures_util::{stream::FuturesUnordered, StreamExt};
    let mut pending: FuturesUnordered<_> = requests
        .into_iter()
        .enumerate()
        .map(|(index, request)| async move { (index, request.await) })
        .collect();
    let mut results: [Option<Result<T, String>>; N] = std::array::from_fn(|_| None);
    while !pending.is_empty() {
        match tokio::time::timeout(budget, pending.next()).await {
            Ok(Some((index, result))) => results[index] = Some(result),
            _ => break,
        }
    }
    results.map(|result| result.unwrap_or_else(|| Err(timeout_message.to_string())))
}

impl PostgresCatalog {
    pub async fn column_types(&mut self, database: &str) -> Result<Vec<String>, String> {
        if self.draft.engine == Engine::Redshift {
            return Err("The Table Designer is available for PostgreSQL and ClickHouse.".into());
        }
        super::structure::postgres::column_types(self.client(Some(database)).await?).await
    }

    /// One table's structure for the designer, read uncached in its own database.
    pub async fn table_structure(
        &mut self,
        id: &NodeId,
    ) -> Result<super::structure::TableStructure, String> {
        if self.draft.engine == Engine::Redshift {
            return Err("The Table Designer is available for PostgreSQL and ClickHouse.".into());
        }
        let NodeId::Relation {
            database,
            namespace,
            relation,
        } = id
        else {
            return Err("Only a table can be opened in the table designer.".into());
        };
        let name = database
            .clone()
            .unwrap_or_else(|| self.draft.database.clone());
        let client = self.client(database.as_deref()).await?;
        super::structure::postgres::read(client, &name, namespace, relation).await
    }
    /// The monitor uses its own catalog connection, so it can inspect a busy
    /// editor tab without waiting for that tab's connection to become idle.
    pub(super) async fn active_queries(
        &mut self,
    ) -> Result<Vec<super::monitor::ActiveQuery>, String> {
        if self.draft.engine == Engine::Redshift {
            return super::redshift::active_queries(self.client(None).await?).await;
        }
        const SQL: &str = "SELECT pid, query_start::text, \
COALESCE(usename::text,''), COALESCE(datname::text,''), \
GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - query_start)) * 1000)::bigint), \
COALESCE(application_name,''), COALESCE(client_addr::text,''), \
COALESCE(left(query,4096),''), COALESCE(client_port,0) \
FROM pg_catalog.pg_stat_activity \
WHERE state = 'active' AND backend_type = 'client backend' \
AND query_start IS NOT NULL AND pid <> pg_catalog.pg_backend_pid() \
ORDER BY query_start LIMIT 200";
        let rows = query(self.client(None).await?, SQL, &[]).await?;
        Ok(rows
            .into_iter()
            .map(|row| super::monitor::ActiveQuery {
                id: row.get::<_, i32>(0).to_string(),
                started_at: row.get(1),
                user: row.get(2),
                database: row.get(3),
                elapsed_ms: row.get::<_, i64>(4).max(0) as u64,
                application: row.get(5),
                client: row.get(6),
                client_port: row.get::<_, i32>(8).clamp(0, u16::MAX as i32) as u16,
                query: row.get(7),
            })
            .collect())
    }

    pub(super) async fn cancel_active_query(
        &mut self,
        id: &str,
        started_at: &str,
        user: &str,
    ) -> Result<bool, String> {
        if self.draft.engine == Engine::Redshift {
            return super::redshift::cancel(self.client(None).await?, id, started_at, user).await;
        }
        let pid = id
            .parse::<i32>()
            .ok()
            .filter(|pid| *pid > 0)
            .ok_or("Invalid PostgreSQL process ID.")?;
        // A backend can run another statement after the listed one finishes.
        // The start time and role must still match before a signal is sent.
        let sql = "SELECT pg_catalog.pg_cancel_backend(pid) \
FROM pg_catalog.pg_stat_activity \
WHERE pid = $1 AND query_start::text = $2 AND usename::text = $3 \
AND state = 'active' AND pid <> pg_catalog.pg_backend_pid()";
        let row = tokio::time::timeout(
            QUERY_TIMEOUT,
            self.client(None)
                .await?
                .query_opt(sql, &[&pid, &started_at, &user]),
        )
        .await
        .map_err(|_| "Cancelling the PostgreSQL query timed out.")?
        .map_err(|error| {
            if error.code().is_some_and(|code| code.code() == "42501") {
                "This account cannot cancel that PostgreSQL query.".to_string()
            } else {
                catalog_error(error)
            }
        })?;
        Ok(row.map(|row| row.get(0)).unwrap_or(false))
    }

    /// PostgreSQL resolves `$user` and drops inaccessible or absent schemas.
    pub async fn search_path(&mut self, database: &str) -> Result<Vec<String>, String> {
        if self.draft.engine == Engine::Redshift {
            return tokio::time::timeout(
                QUERY_TIMEOUT,
                crate::connections::postgres_wire::redshift_search_path(
                    self.client(Some(database)).await?,
                ),
            )
            .await
            .map_err(|_| "Reading search_path timed out.")?
            .map_err(catalog_error);
        }
        let client = self.client(Some(database)).await?;
        let row = tokio::time::timeout(
            QUERY_TIMEOUT,
            client.query_one("SELECT pg_catalog.current_schemas(false)", &[]),
        )
        .await
        .map_err(|_| "Reading search_path timed out.".to_string())?
        .map_err(catalog_error)?;
        Ok(row.get(0))
    }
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
        let mut catalog = Self {
            chosen: draft.databases.clone(),
            draft: draft.clone(),
            password: zeroize::Zeroizing::new(password.to_owned()),
            tunnel,
            open: Vec::new(),
        };
        // The profile's own database is opened here rather than on the first
        // expansion, so a wrong password or an unreachable server is reported
        // when the connection is made, as it was before other databases could
        // be browsed at all.
        catalog.client(None).await?;
        Ok(catalog)
    }

    /// Ignore the profile's choice of databases, so the root listing reports
    /// every one the account can open. The connection form's picker needs the
    /// whole list to offer it; nothing else does.
    pub fn list_every_database(&mut self) {
        self.chosen.clear();
    }

    /// The connection to one database, opening it if this profile does not
    /// already hold one. `None` means the database the profile itself names.
    pub(in crate::metadata) async fn client(
        &mut self,
        database: Option<&str>,
    ) -> Result<&Client, String> {
        let wanted = database.unwrap_or(self.draft.database.as_str()).to_string();
        identifier(&wanted)?;
        match self.open.iter().position(|open| open.database == wanted) {
            // Moving it to the end is what makes the front least recently used.
            Some(index) => {
                let connection = self.open.remove(index);
                self.open.push(connection);
            }
            None => {
                let connection = self.connect_database(&wanted).await?;
                // Evicted after the new connection is made, so a failure to
                // open one does not also close the one being browsed.
                if self.open.len() >= MAX_OPEN_DATABASES {
                    self.open.remove(0);
                }
                self.open.push(connection);
            }
        }
        Ok(&self
            .open
            .last()
            .expect("a connection was just recorded")
            .client)
    }

    async fn connect_database(&self, database: &str) -> Result<Connected, String> {
        let mut draft = self.draft.clone();
        draft.database = database.to_owned();
        let (client, task, route) = tokio::time::timeout(
            Duration::from_secs(draft.connect_timeout_seconds),
            crate::connections::postgres_wire::connect_catalog(
                &draft,
                &self.password,
                self.tunnel.as_ref(),
                "SonicDB metadata",
                QUERY_TIMEOUT,
            ),
        )
        .await
        .map_err(|_| "Connecting to read object metadata timed out.")??;
        Ok(Connected {
            database: database.to_owned(),
            client,
            _task: task,
            _route: route,
        })
    }

    /// Read a relation's columns and keys uncached in its own database.
    pub async fn relation(&mut self, id: &NodeId) -> Result<super::relation::RelationInfo, String> {
        if self.draft.engine == Engine::Redshift {
            return super::redshift::relation(self, id).await;
        }
        let NodeId::Relation {
            database,
            namespace,
            relation,
        } = id
        else {
            return Err("Only a table or a view has keys to read.".into());
        };
        let client = self.client(database.as_deref()).await?;
        super::relation::read_relation(client, namespace, relation).await
    }

    pub async fn children(
        &mut self,
        expansion: &Expansion,
    ) -> Result<(Vec<MetadataNode>, bool), String> {
        if self.draft.engine == Engine::Redshift {
            return super::redshift::children(self, expansion).await;
        }
        if let Expansion::Group {
            database,
            namespace,
            relation,
            group,
        } = expansion
        {
            let client = self.client(database.as_deref()).await?;
            let info = super::relation::read_relation(client, namespace, relation).await?;
            return Ok((
                super::relation::group_nodes(&info, database, namespace, relation, *group),
                false,
            ));
        }
        if let Expansion::ObjectGroup { scope, group } = expansion {
            return self.object_children(scope, *group).await;
        }
        // One row past the cap is requested so truncation is observed rather
        // than inferred from a full page.
        let limit = MAX_CHILDREN as i64 + 1;
        // Read before the connection is borrowed: it is what tells the user
        // which database their statements will actually run in.
        let session_database = self.draft.database.clone();
        let chosen = self.chosen.clone();
        let client = self.client(expansion.database()).await?;
        let rows = match expansion {
            Expansion::Databases => query(client, DATABASES_SQL, &[&limit, &chosen]).await?,
            Expansion::Namespaces { .. } => query(client, NAMESPACES_SQL, &[&limit]).await?,
            Expansion::Relations { namespace, .. } => {
                query(client, RELATIONS_SQL, &[namespace, &limit]).await?
            }
            Expansion::Columns {
                namespace,
                relation,
                ..
            } => query(client, COLUMNS_SQL, &[namespace, relation, &limit]).await?,
            Expansion::Group { .. } | Expansion::ObjectGroup { .. } => unreachable!(),
        };
        let truncated = rows.len() > MAX_CHILDREN;
        let mut nodes = Vec::with_capacity(rows.len().min(MAX_CHILDREN));
        for row in rows.iter().take(MAX_CHILDREN) {
            let name: String = row.try_get(0).map_err(catalog_error)?;
            identifier(&name)?;
            nodes.push(match expansion {
                Expansion::Databases => MetadataNode {
                    id: NodeId::Database {
                        database: name.clone(),
                    }
                    .encode(),
                    kind: MetadataKind::Database,
                    // A PostgreSQL session stays in the database it connected
                    // to, so browsing another one here does not move it.
                    detail: if name == session_database {
                        "queries run here".into()
                    } else {
                        String::new()
                    },
                    name,
                    expandable: true,
                    primary_key: false,
                    capabilities: None,
                },
                Expansion::Namespaces { database } => MetadataNode {
                    id: NodeId::Namespace {
                        database: Some(database.clone()),
                        namespace: name.clone(),
                    }
                    .encode(),
                    kind: MetadataKind::Namespace,
                    name,
                    detail: String::new(),
                    expandable: true,
                    primary_key: false,
                    capabilities: None,
                },
                Expansion::Relations {
                    database,
                    namespace,
                } => {
                    let relkind: String = row.try_get(1).map_err(catalog_error)?;
                    MetadataNode {
                        id: NodeId::Relation {
                            database: database.clone(),
                            namespace: namespace.clone(),
                            relation: name.clone(),
                        }
                        .encode(),
                        kind: relation_kind(&relkind),
                        name,
                        detail: String::new(),
                        expandable: true,
                        primary_key: false,
                        capabilities: Some(postgres_actions::relation_capabilities(
                            &relkind,
                            row.try_get(2).map_err(catalog_error)?,
                        )),
                    }
                }
                Expansion::Columns {
                    database,
                    namespace,
                    relation,
                } => {
                    let data_type: String = row.try_get(1).map_err(catalog_error)?;
                    let not_null: bool = row.try_get(2).map_err(catalog_error)?;
                    MetadataNode {
                        id: NodeId::Column {
                            database: database.clone(),
                            namespace: namespace.clone(),
                            relation: relation.clone(),
                            column: name.clone(),
                        }
                        .encode(),
                        kind: MetadataKind::Column,
                        detail: if not_null {
                            format!("{data_type} NOT NULL")
                        } else {
                            data_type
                        },
                        name,
                        expandable: false,
                        primary_key: row.try_get(3).map_err(catalog_error)?,
                        capabilities: None,
                    }
                }
                Expansion::Group { .. } | Expansion::ObjectGroup { .. } => unreachable!(),
            });
        }
        if let Expansion::Columns {
            database,
            namespace,
            relation,
        } = expansion
        {
            let client = self.client(expansion.database()).await?;
            let groups = relation_groups(database, namespace, relation, |sql| async move {
                let rows = query(client, sql, &[namespace, relation, &1i64]).await?;
                let Some(row) = rows.first() else {
                    return Ok(Vec::new());
                };
                (0..row.len())
                    .map(|index| row.try_get(index).map_err(catalog_error))
                    .collect()
            })
            .await?;
            nodes.splice(0..0, groups);
        }
        Ok((nodes, truncated))
    }

    /// A listing plus the lazy object groups that hang off it, placed first so
    /// a full listing of tables can never push them out of reach. Truncation
    /// describes the listing itself, not the fixed rows.
    pub async fn children_with_groups(
        &mut self,
        expansion: &Expansion,
    ) -> Result<(Vec<MetadataNode>, bool), String> {
        if self.draft.engine == Engine::Redshift {
            let (nodes, truncated) = self.children(expansion).await?;
            let mut grouped = super::redshift::groups(expansion);
            grouped.extend(nodes);
            return Ok((grouped, truncated));
        }
        let (nodes, truncated) = self.children(expansion).await?;
        let mut grouped = postgres_catalog::groups(expansion);
        grouped.extend(nodes);
        Ok((grouped, truncated))
    }

    fn object_database<'a>(&self, scope: &'a ObjectScope) -> Option<&'a str> {
        scope.database.as_deref()
    }

    /// One object group's members, read in the database the scope names; a
    /// server-level group such as roles reads from the profile's own database.
    pub(in crate::metadata) async fn object_children(
        &mut self,
        scope: &ObjectScope,
        group: ObjectGroup,
    ) -> Result<(Vec<MetadataNode>, bool), String> {
        let database = self.object_database(scope).map(str::to_string);
        let client = self.client(database.as_deref()).await?;
        postgres_catalog::children(client, scope, group).await
    }

    /// Resolve an object afresh, as the server sees it now.
    #[cfg(test)]
    pub(in crate::metadata) async fn object(
        &mut self,
        scope: &ObjectScope,
        identity: &ObjectIdentity,
    ) -> Result<PgObject, String> {
        let database = self.object_database(scope).map(str::to_string);
        let client = self.client(database.as_deref()).await?;
        postgres_catalog::resolve(client, scope, identity).await
    }

    /// Search covers the databases it is given — the ones open in the tree —
    /// or, given none, the one the profile connects to. PostgreSQL's catalogs
    /// are per database, so each costs a query on a connection of its own;
    /// the result names what it covered instead of letting an empty answer
    /// stand for the whole server. A database that cannot be read is left
    /// out of that list rather than failing the others, unless it is the only
    /// one.
    pub async fn search(
        &mut self,
        term: &str,
        databases: &[String],
        objects_only: bool,
        relations_only: bool,
    ) -> Result<MetadataSearchResult, String> {
        if self.draft.engine == Engine::Redshift {
            return super::redshift::search(self, term, databases, objects_only || relations_only)
                .await;
        }
        let pattern = like_pattern(term);
        let mut wanted: Vec<String> = Vec::new();
        for database in databases {
            if !wanted.contains(database) && wanted.len() < MAX_SEARCH_DATABASES {
                wanted.push(database.clone());
            }
        }
        if wanted.is_empty() {
            wanted.push(self.draft.database.clone());
        }
        // Tables and views alone, with no columns and no other objects, for
        // Go to Table and for callers that predate object search.
        let relations = objects_only || relations_only;
        let sql = if relations {
            OBJECT_SEARCH_SQL
        } else {
            SEARCH_SQL
        };
        let mut hits = Vec::new();
        let mut scope = Vec::new();
        let mut failures = Vec::new();
        let mut truncated = false;
        let mut database_failures = Vec::new();
        // Roles belong to the server, so they are searched with the first
        // database that can be read and not again for the others.
        let mut roles_searched = false;
        for database in wanted {
            if hits.len() >= MAX_SEARCH_HITS {
                truncated = true;
                break;
            }
            // One row past what is left is how truncation is observed.
            let limit = (MAX_SEARCH_HITS - hits.len()) as i64 + 1;
            let client = match self.client(Some(&database)).await {
                Ok(client) => client,
                Err(error) => {
                    database_failures.push(MetadataSearchFailure {
                        database: Some(database.clone()),
                        group: "database".into(),
                        message: error,
                    });
                    continue;
                }
            };
            let rows = match query(client, sql, &[&pattern, &limit]).await {
                Ok(rows) => rows,
                Err(error) => {
                    failures.push(MetadataSearchFailure {
                        database: Some(database.clone()),
                        group: "relations".into(),
                        message: error,
                    });
                    Vec::new()
                }
            };
            scope.push(database.clone());
            for row in &rows {
                if hits.len() >= MAX_SEARCH_HITS {
                    truncated = true;
                    break;
                }
                let namespace: String = row.try_get(0).map_err(catalog_error)?;
                let object: String = row.try_get(1).map_err(catalog_error)?;
                let field: Option<String> = row.try_get(2).map_err(catalog_error)?;
                let relkind: String = row.try_get(3).map_err(catalog_error)?;
                identifier(&namespace)?;
                identifier(&object)?;
                if let Some(field) = &field {
                    identifier(field)?;
                }
                let kind = match &field {
                    Some(_) => MetadataKind::Column,
                    None => relation_kind(&relkind),
                };
                hits.push(MetadataSearchHit::new(
                    Some(database.clone()),
                    namespace,
                    object,
                    field,
                    kind,
                ));
            }
            if !relations {
                let found = search::postgres_objects(
                    client,
                    &database,
                    &pattern,
                    MAX_SEARCH_HITS.saturating_sub(hits.len()),
                    !roles_searched,
                )
                .await;
                roles_searched = true;
                truncated |= found.truncated;
                hits.extend(found.hits);
                failures.extend(found.failures);
            }
        }
        search_result(hits, truncated, scope, failures, database_failures)
    }

    /// The definition of one relation, key, index or object, read afresh in
    /// its own database. Containers and columns have none.
    pub async fn ddl(&mut self, id: &NodeId) -> Result<String, String> {
        if self.draft.engine == Engine::Redshift {
            return super::redshift::definition(self, id)
                .await
                .map(|definition| definition.sql);
        }
        let database = match id {
            NodeId::Relation { database, .. } | NodeId::Entry { database, .. } => database.clone(),
            NodeId::Object { scope, .. } => scope.database.clone(),
            _ => {
                return Err(
                    "Only a table, a view or a database object has a definition to show.".into(),
                )
            }
        };
        let client = self.client(database.as_deref()).await?;
        let object = postgres_catalog::resolve_node(client, id).await?;
        postgres_definition::read(client, &object).await
    }

    /// The definition of one node as a tab's worth of SQL, with the database
    /// whose console should open it and a title.
    pub(in crate::metadata) async fn object_definition(
        &mut self,
        id: &NodeId,
    ) -> Result<ObjectSql, String> {
        if self.draft.engine == Engine::Redshift {
            return super::redshift::definition(self, id).await;
        }
        let default_database = self.draft.database.clone();
        let database = match id {
            NodeId::Relation { database, .. } | NodeId::Entry { database, .. } => database.clone(),
            NodeId::Object { scope, .. } => scope.database.clone(),
            _ => {
                return Err(
                    "Only a table, a view or a database object has a definition to show.".into(),
                )
            }
        };
        let client = self.client(database.as_deref()).await?;
        let object = postgres_catalog::resolve_node(client, id).await?;
        let sql = postgres_definition::read(client, &object).await?;
        Ok(ObjectSql {
            sql,
            title: format!("{} DDL", object.identity().name),
            database: database.unwrap_or(default_database),
        })
    }

    /// The Create, Edit or Drop script for one node. Create names the owning
    /// group or container; Edit and Drop re-resolve the object first, so a
    /// renamed or dropped one is an error rather than a script for something
    /// else. Nothing here executes the script.
    pub(in crate::metadata) async fn object_sql(
        &mut self,
        id: &NodeId,
        action: ObjectAction,
        create_kind: Option<MetadataKind>,
    ) -> Result<ObjectSql, String> {
        if self.draft.engine == Engine::Redshift {
            return super::redshift::action(self, id, action, create_kind).await;
        }
        let default_database = self.draft.database.clone();
        if action == ObjectAction::Create {
            return super::objects::create_sql(
                &crate::connections::model::Engine::PostgreSql,
                id,
                create_kind,
                &default_database,
            );
        }
        let database = match id {
            NodeId::Relation { database, .. } | NodeId::Entry { database, .. } => database.clone(),
            NodeId::Object { scope, .. } => scope.database.clone(),
            _ => return Err("This node has no object to edit or drop.".into()),
        };
        let client = self.client(database.as_deref()).await?;
        let object = postgres_catalog::resolve_node(client, id).await?;
        let sql = match action {
            ObjectAction::Drop => postgres_actions::drop_sql(&object)?,
            _ => {
                let definition = postgres_definition::read_for_edit(client, &object).await?;
                postgres_actions::edit_definition(&object, &definition)?
            }
        };
        let identity = object.identity();
        Ok(ObjectSql {
            sql,
            title: postgres_actions::title(action, identity.kind, Some(&identity.name)),
            database: database.unwrap_or(default_database),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn catalog_pipeline_starts_every_request_before_any_reply() {
        use std::cell::Cell;
        let started = Cell::new(0);
        let mut replies = Vec::new();
        let requests = std::array::from_fn::<_, 4, _>(|value| {
            let (send, receive) = tokio::sync::oneshot::channel::<()>();
            replies.push(send);
            let started = &started;
            async move {
                started.set(started.get() + 1);
                receive.await.unwrap();
                Ok(value)
            }
        });
        let batch = pipeline(requests, "Timed out");
        tokio::pin!(batch);
        assert!(futures_util::poll!(&mut batch).is_pending());
        assert_eq!(
            started.get(),
            4,
            "an independent query waits for an earlier reply"
        );
        for reply in replies.into_iter().rev() {
            reply.send(()).unwrap();
        }
        assert_eq!(batch.await, [Ok(0), Ok(1), Ok(2), Ok(3)]);
    }

    #[tokio::test]
    async fn catalog_pipeline_retains_errors_and_waits_for_remaining_replies() {
        let (send, receive) = tokio::sync::oneshot::channel();
        let mut receive = Some(receive);
        let requests = std::array::from_fn::<_, 3, _>(|index| {
            let reply = if index == 1 { receive.take() } else { None };
            async move {
                if let Some(reply) = reply {
                    reply.await.unwrap()
                } else if index == 0 {
                    Err("denied".into())
                } else {
                    Ok(30)
                }
            }
        });
        let batch = pipeline(requests, "Timed out");
        tokio::pin!(batch);
        assert!(futures_util::poll!(&mut batch).is_pending());
        send.send(Ok(20)).unwrap();
        assert_eq!(batch.await, [Err("denied".into()), Ok(20), Ok(30)]);
    }

    #[tokio::test]
    async fn dropping_catalog_pipeline_drops_pending_requests() {
        let mut replies = Vec::new();
        let requests = std::array::from_fn::<_, 3, _>(|_| {
            let (send, receive) = tokio::sync::oneshot::channel::<()>();
            replies.push(send);
            async move {
                let _ = receive.await;
                Ok(())
            }
        });
        {
            let batch = pipeline(requests, "Timed out");
            tokio::pin!(batch);
            assert!(futures_util::poll!(&mut batch).is_pending());
        }
        assert!(replies.iter().all(tokio::sync::oneshot::Sender::is_closed));
    }

    #[tokio::test]
    async fn catalog_pipeline_allows_serial_replies_within_each_inactivity_budget() {
        let mut replies = Vec::new();
        let requests = std::array::from_fn::<_, 3, _>(|_| {
            let (send, receive) = tokio::sync::oneshot::channel::<Result<usize, String>>();
            replies.push(send);
            async move { receive.await.unwrap() }
        });
        let batch = pipeline_with_timeout(requests, Duration::from_millis(100), "Timed out");
        tokio::pin!(batch);
        assert!(futures_util::poll!(&mut batch).is_pending());
        // Three replies span 180 ms, with only 60 ms of silence between them.
        for (index, reply) in replies.into_iter().enumerate() {
            tokio::time::sleep(Duration::from_millis(60)).await;
            reply.send(Ok(index)).unwrap();
            let result = futures_util::poll!(&mut batch);
            if index < 2 {
                assert!(
                    result.is_pending(),
                    "queued requests lost their inactivity budget"
                );
            } else {
                assert_eq!(result, std::task::Poll::Ready([Ok(0), Ok(1), Ok(2)]));
            }
        }
    }

    #[tokio::test]
    async fn catalog_pipeline_times_out_silent_requests_and_keeps_completed_replies() {
        let mut replies = Vec::new();
        let requests = std::array::from_fn::<_, 8, _>(|_| {
            let (send, receive) = tokio::sync::oneshot::channel::<Result<usize, String>>();
            replies.push(send);
            async move { receive.await.unwrap() }
        });
        replies.remove(0).send(Ok(10)).unwrap();
        let results = tokio::time::timeout(
            Duration::from_millis(200),
            pipeline_with_timeout(requests, Duration::from_millis(50), "Timed out"),
        )
        .await
        .expect("a silent batch must stop within one inactivity budget");
        assert_eq!(results[0], Ok(10));
        assert!(results[1..]
            .iter()
            .all(|result| result == &Err("Timed out".into())));
        assert!(replies.iter().all(tokio::sync::oneshot::Sender::is_closed));
    }

    #[tokio::test]
    async fn catalog_regression_trigger_denial_preserves_other_relation_groups() {
        let groups = relation_groups(
            &Some("shop".into()),
            "public",
            "tickets",
            |sql| async move {
                if sql.contains("pg_trigger") {
                    Err("Catalog access denied".into())
                } else if sql.contains("contype IN ('c','x')") {
                    Ok(vec![1])
                } else {
                    Ok(vec![1, 0, 1])
                }
            },
        )
        .await
        .expect("an optional catalog failure must not abort expansion");
        assert_eq!(
            groups.iter().map(|n| n.name.as_str()).collect::<Vec<_>>(),
            ["keys", "indexes", "triggers", "constraints"]
        );
        assert_eq!(groups[0].detail, "1");
        assert_eq!(groups[2].detail, "Unavailable");
        assert!(groups[2].expandable);
    }

    #[test]
    fn catalog_regression_partial_database_failure_remains_visible() {
        let reply = search_result(
            Vec::new(),
            false,
            vec!["shop".into()],
            Vec::new(),
            vec![MetadataSearchFailure {
                database: Some("missing".into()),
                group: "database".into(),
                message: "Database does not exist or is not accessible.".into(),
            }],
        )
        .unwrap();
        assert_eq!(reply.failures.len(), 1);
        assert_eq!(reply.failures[0].database.as_deref(), Some("missing"));
        assert_eq!(reply.failures[0].group, "database");
    }

    const STATEMENTS: [&str; 7] = [
        DATABASES_SQL,
        NAMESPACES_SQL,
        RELATIONS_SQL,
        COLUMNS_SQL,
        SEARCH_SQL,
        OBJECT_SEARCH_SQL,
        DDL_SQL,
    ];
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
        // Go to Table and the definition expose nothing search would not.
        assert!(OBJECT_SEARCH_SQL.contains(VISIBLE_SCHEMA));
        assert!(OBJECT_SEARCH_SQL.contains(BROWSABLE));
        assert!(DDL_SQL.contains(BROWSABLE));
        assert!(RELATIONS_SQL.contains(BROWSABLE));
        assert!(COLUMNS_SQL.contains(READABLE_COLUMN));
        assert!(SEARCH_SQL.contains(READABLE_COLUMN));
        // Every level that takes an identifier binds it rather than embedding it.
        assert!(RELATIONS_SQL.contains("n.nspname = $1"));
        assert!(COLUMNS_SQL.contains("n.nspname = $1") && COLUMNS_SQL.contains("c.relname = $2"));
        // A bound LIKE pattern still needs its escape character declared.
        assert_eq!(SEARCH_SQL.matches("ILIKE $1 ESCAPE").count(), 2);
        // A database the role cannot open, or cannot connect to at all, would
        // be a node in the tree that only ever answers with an error.
        assert!(DATABASES_SQL.contains("pg_catalog.has_database_privilege(d.oid,'CONNECT')"));
        assert!(DATABASES_SQL.contains("d.datallowconn AND NOT d.datistemplate"));
        // The chosen databases narrow the query rather than its reply, so the
        // cap counts what was chosen; and they are bound, like every other name.
        assert!(
            DATABASES_SQL.contains("(cardinality($2::text[]) = 0 OR d.datname = ANY($2::text[]))")
        );
        assert!(
            DATABASES_SQL.find("AND (cardinality").unwrap()
                < DATABASES_SQL.find("LIMIT $1").unwrap()
        );
    }

    #[test]
    fn views_tables_and_their_variants_are_told_apart_by_relkind() {
        assert_eq!(relation_kind("v"), MetadataKind::View);
        assert_eq!(relation_kind("m"), MetadataKind::MaterializedView);
        assert_eq!(relation_kind("f"), MetadataKind::ForeignTable);
        for relkind in ["r", "p"] {
            assert_eq!(relation_kind(relkind), MetadataKind::Table);
        }
    }

    fn live_draft() -> ConnectionDraft {
        let mut draft = crate::connections::model::example();
        draft.host = "127.0.0.1".into();
        draft.port = std::env::var("SONICDB_TEST_PG_PORT")
            .unwrap()
            .parse()
            .unwrap();
        draft.username = "sonicdb".into();
        draft.database = "sonicdb".into();
        draft.tls_mode = TlsMode::Disable;
        draft
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
    async fn live_root_lists_the_servers_databases_and_each_one_is_browsed_on_its_own_connection() {
        let draft = live_draft();
        let mut catalog = PostgresCatalog::connect(&draft, "sonicdb-test-only")
            .await
            .unwrap();
        // CREATE/DROP DATABASE cannot run inside a transaction block, and the
        // simple protocol wraps a multi-statement batch in one, so each
        // statement is sent on its own.
        let mut ddl = vec![
            "DROP DATABASE IF EXISTS meta_other WITH (FORCE)".to_string(),
            "DROP ROLE IF EXISTS sonicdb_db_reader".to_string(),
            "CREATE DATABASE meta_other".to_string(),
            // A role that is not a superuser: every privilege test passes for
            // one, so only a plain role can show what CONNECT filters out.
            "CREATE ROLE sonicdb_db_reader LOGIN PASSWORD 'sonicdb-test-only'".to_string(),
            "REVOKE CONNECT ON DATABASE meta_other FROM PUBLIC".to_string(),
        ];
        // More databases than one profile keeps connections to.
        for index in 1..=MAX_OPEN_DATABASES {
            ddl.push(format!(
                "DROP DATABASE IF EXISTS meta_pool_{index} WITH (FORCE)"
            ));
            ddl.push(format!("CREATE DATABASE meta_pool_{index}"));
        }
        for statement in &ddl {
            catalog
                .client(None)
                .await
                .unwrap()
                .batch_execute(statement)
                .await
                .unwrap();
        }

        let (databases, truncated) = catalog.children(&Expansion::Databases).await.unwrap();
        assert!(!truncated);
        assert!(databases
            .iter()
            .all(|node| node.kind == MetadataKind::Database && node.expandable));
        let names: Vec<&str> = databases.iter().map(|node| node.name.as_str()).collect();
        assert!(names.contains(&"sonicdb") && names.contains(&"meta_other"));
        // A template is not a database to browse, and one that refuses
        // connections cannot be read at all.
        assert!(
            !names.contains(&"template0") && !names.contains(&"template1"),
            "listed a template database: {names:?}"
        );
        // The one the session is in is named, because browsing another does
        // not move where statements run.
        assert_eq!(
            databases
                .iter()
                .filter(|node| !node.detail.is_empty())
                .map(|node| (node.name.as_str(), node.detail.as_str()))
                .collect::<Vec<_>>(),
            vec![("sonicdb", "queries run here")]
        );

        // A role without CONNECT does not get a node it could never open.
        let mut reader_draft = draft.clone();
        reader_draft.username = "sonicdb_db_reader".into();
        let mut reader = PostgresCatalog::connect(&reader_draft, "sonicdb-test-only")
            .await
            .unwrap();
        let (visible, _) = reader.children(&Expansion::Databases).await.unwrap();
        let visible: Vec<&str> = visible.iter().map(|node| node.name.as_str()).collect();
        assert!(
            visible.contains(&"sonicdb") && !visible.contains(&"meta_other"),
            "a database this role cannot open was listed: {visible:?}"
        );
        drop(reader);

        // Objects in another database are only reachable on a connection to
        // it, which the catalog opens for the expansion that asks.
        let (fixture, _task) = fixture_client(&ConnectionDraft {
            database: "meta_other".into(),
            ..draft.clone()
        })
        .await;
        fixture
            .batch_execute("CREATE SCHEMA elsewhere; CREATE TABLE elsewhere.parcels (id bigint);")
            .await
            .unwrap();

        let (schemas, _) = catalog
            .children(&Expansion::Namespaces {
                database: "meta_other".into(),
            })
            .await
            .unwrap();
        assert!(schemas
            .iter()
            .any(|node| node.name == "elsewhere" && node.kind == MetadataKind::Namespace));
        let (relations, _) = catalog
            .children(&Expansion::Relations {
                database: Some("meta_other".into()),
                namespace: "elsewhere".into(),
            })
            .await
            .unwrap();
        assert_eq!(
            relations
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            vec!["parcels"]
        );
        assert_eq!(
            relations[0].id,
            NodeId::Relation {
                database: Some("meta_other".into()),
                namespace: "elsewhere".into(),
                relation: "parcels".into(),
            }
            .encode()
        );
        // The same schema name in the profile's own database is a different
        // listing, and the tree must not answer one with the other.
        let (own, _) = catalog
            .children(&Expansion::Namespaces {
                database: "sonicdb".into(),
            })
            .await
            .unwrap();
        assert!(own.iter().all(|node| node.name != "elsewhere"));

        // Browsing past the bound drops the least recently used connection
        // rather than holding one per database on a server full of them.
        for index in 1..=MAX_OPEN_DATABASES {
            catalog
                .children(&Expansion::Namespaces {
                    database: format!("meta_pool_{index}"),
                })
                .await
                .unwrap();
        }
        assert_eq!(catalog.open.len(), MAX_OPEN_DATABASES);
        assert_eq!(
            catalog
                .open
                .iter()
                .map(|open| open.database.as_str())
                .collect::<Vec<_>>(),
            (1..=MAX_OPEN_DATABASES)
                .map(|index| format!("meta_pool_{index}"))
                .collect::<Vec<_>>(),
            "the oldest connections must be the ones that were dropped"
        );
        // The profile's own database was dropped with them and simply opens
        // again when it is asked for.
        let (own, _) = catalog
            .children(&Expansion::Namespaces {
                database: "sonicdb".into(),
            })
            .await
            .unwrap();
        assert!(own.iter().any(|node| node.name == "public"));

        // A profile that chose its databases sees those and nothing else, and
        // a name that is no longer on the server is simply not a row.
        let mut narrowed = draft.clone();
        narrowed.databases = vec![
            "meta_other".into(),
            "meta_pool_1".into(),
            "meta_gone".into(),
        ];
        let mut picker = PostgresCatalog::connect(&narrowed, "sonicdb-test-only")
            .await
            .unwrap();
        let (chosen, truncated) = picker.children(&Expansion::Databases).await.unwrap();
        assert!(!truncated);
        assert_eq!(
            chosen
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            vec!["meta_other", "meta_pool_1"],
            "the tree must show the chosen databases, and only those that exist"
        );
        // The picker itself asks the same connection for everything, because a
        // choice cannot be made from a list narrowed by the previous choice.
        picker.list_every_database();
        let (offered, _) = picker.children(&Expansion::Databases).await.unwrap();
        assert!(offered.len() > chosen.len());
        assert!(offered.iter().any(|node| node.name == "sonicdb"));
        drop(picker);

        drop(fixture);
        let mut cleanup = vec![
            "DROP DATABASE meta_other WITH (FORCE)".to_string(),
            "DROP ROLE sonicdb_db_reader".to_string(),
        ];
        for index in 1..=MAX_OPEN_DATABASES {
            cleanup.push(format!("DROP DATABASE meta_pool_{index} WITH (FORCE)"));
        }
        for statement in &cleanup {
            catalog
                .client(None)
                .await
                .unwrap()
                .batch_execute(statement)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
    async fn live_tree_is_lazy_exact_and_bound() {
        let mut catalog = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
            .await
            .unwrap();
        catalog
            .client(None)
            .await
            .unwrap()
            .batch_execute(
                "DROP SCHEMA IF EXISTS meta_probe CASCADE; \
                 CREATE SCHEMA meta_probe; \
                 CREATE TABLE meta_probe.\"or ders\" (id bigint, total numeric(20,4)); \
                 CREATE VIEW meta_probe.recent AS SELECT 1 AS one;",
            )
            .await
            .unwrap();

        let (namespaces, truncated) = catalog
            .children(&Expansion::Namespaces {
                database: "sonicdb".into(),
            })
            .await
            .unwrap();
        assert!(!truncated);
        assert!(namespaces.iter().all(|node| !node.name.starts_with("pg_")
            && node.name != "information_schema"
            && node.kind == MetadataKind::Namespace));
        assert!(namespaces.iter().any(|node| node.name == "meta_probe"));

        let (relations, _) = catalog
            .children(&Expansion::Relations {
                database: Some("sonicdb".into()),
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
                database: Some("sonicdb".into()),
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
                database: Some("sonicdb".into()),
                namespace: "meta_probe'; DROP SCHEMA meta_probe CASCADE; --".into(),
            })
            .await
            .unwrap();
        assert!(none.is_empty());
        assert!(!catalog
            .children(&Expansion::Relations {
                database: Some("sonicdb".into()),
                namespace: "meta_probe".into()
            })
            .await
            .unwrap()
            .0
            .is_empty());

        catalog
            .client(None)
            .await
            .unwrap()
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
            .password("sonicdb-test-only")
            .dbname(&draft.database)
            .application_name("SonicDB metadata fixture")
            .ssl_mode(SslMode::Disable);
        let (client, connection) = config.connect(tokio_postgres::NoTls).await.unwrap();
        (client, ConnectionTask(tokio::spawn(connection)))
    }

    /// Timings are evidence, not a UI latency gate: they come from a debug test
    /// process. What is asserted is that every level stays bounded no matter how
    /// large the schema is, which is what keeps the tree usable.
    fn report(engine: &str, body: serde_json::Value) {
        if let Ok(directory) = std::env::var("SONICDB_METADATA_OUTPUT") {
            std::fs::create_dir_all(&directory).unwrap();
            std::fs::write(
                std::path::Path::new(&directory).join(format!("{engine}.json")),
                serde_json::to_vec_pretty(&body).unwrap(),
            )
            .unwrap();
        }
        println!("SONICDB_METADATA {}", serde_json::to_string(&body).unwrap());
    }

    /// Milliseconds for five repetitions, as median and worst case.
    fn timings(samples: &mut [f64]) -> serde_json::Value {
        samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let max = samples[samples.len() - 1];
        assert!(max < 5_000.0, "an expansion took {max} ms");
        serde_json::json!({ "p50": samples[samples.len() / 2], "max": max })
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
    async fn live_large_schema_expansion_stays_bounded() {
        let Ok(scale) = std::env::var("SONICDB_METADATA_SCALE") else {
            return;
        };
        let tables: usize = scale.parse().unwrap_or(4_000);
        const CHUNK: usize = 500;
        let draft = live_draft();
        let mut catalog = PostgresCatalog::connect(&draft, "sonicdb-test-only")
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
            let (nodes, truncated) = catalog
                .children(&Expansion::Namespaces {
                    database: "sonicdb".into(),
                })
                .await
                .unwrap();
            namespaces.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(!truncated);
            namespace_count = nodes.len();

            let start = std::time::Instant::now();
            let (nodes, truncated) = catalog
                .children(&Expansion::Relations {
                    database: Some("sonicdb".into()),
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
                    database: Some("sonicdb".into()),
                    namespace: "scale_probe".into(),
                    relation: "wide".into(),
                })
                .await
                .unwrap();
            columns.push(start.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(nodes.len(), MAX_CHILDREN);
            assert!(truncated);

            let start = std::time::Instant::now();
            let found = catalog.search("c_1", &[], false, false).await.unwrap();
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
    #[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
    async fn live_column_grants_keep_their_table_and_only_granted_columns_visible() {
        let mut admin = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
            .await
            .unwrap();
        admin
            .client(None)
            .await
            .unwrap()
            .batch_execute(
                "DROP SCHEMA IF EXISTS grant_probe CASCADE; \
                 DROP ROLE IF EXISTS sonicdb_column_reader; \
                 CREATE SCHEMA grant_probe; \
                 CREATE TABLE grant_probe.payroll (id bigint, salary numeric, note text); \
                 CREATE TABLE grant_probe.ungranted (id bigint); \
                 CREATE ROLE sonicdb_column_reader LOGIN PASSWORD 'sonicdb-test-only'; \
                 GRANT USAGE ON SCHEMA grant_probe TO sonicdb_column_reader; \
                 GRANT SELECT (id, salary) ON grant_probe.payroll TO sonicdb_column_reader;",
            )
            .await
            .unwrap();

        let mut draft = live_draft();
        draft.username = "sonicdb_column_reader".into();
        let mut reader = PostgresCatalog::connect(&draft, "sonicdb-test-only")
            .await
            .unwrap();

        // A column grant makes the table readable, so hiding it would hide an
        // object this role can query.
        let (relations, _) = reader
            .children(&Expansion::Relations {
                database: Some("sonicdb".into()),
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
                database: Some("sonicdb".into()),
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

        let found = reader.search("payroll", &[], false, false).await.unwrap();
        assert!(found.hits.iter().any(|hit| hit.object == "payroll"));
        let hidden = reader.search("ungranted", &[], false, false).await.unwrap();
        assert!(hidden.hits.is_empty());
        let note = reader.search("note", &[], false, false).await.unwrap();
        assert!(note
            .hits
            .iter()
            .all(|hit| hit.column.as_deref() != Some("note")));

        drop(reader);
        admin
            .client(None)
            .await
            .unwrap()
            .batch_execute("DROP SCHEMA grant_probe CASCADE; DROP ROLE sonicdb_column_reader;")
            .await
            .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
    async fn live_objects_postgres_trigger_catalog_denial_preserves_columns_and_keys() {
        let draft = live_draft();
        let mut admin = PostgresCatalog::connect(&draft, "sonicdb-test-only")
            .await
            .unwrap();
        admin
            .client(None)
            .await
            .unwrap()
            .batch_execute(
                "CREATE SCHEMA catalog_isolation_regression; \
             CREATE TABLE catalog_isolation_regression.tickets (id integer PRIMARY KEY); \
             CREATE ROLE catalog_isolation_reader LOGIN PASSWORD 'sonicdb-test-only'; \
             GRANT USAGE ON SCHEMA catalog_isolation_regression TO catalog_isolation_reader; \
             GRANT SELECT ON catalog_isolation_regression.tickets TO catalog_isolation_reader; \
             REVOKE SELECT ON pg_catalog.pg_trigger FROM PUBLIC;",
            )
            .await
            .unwrap();
        let mut reader = PostgresCatalog::connect(
            &ConnectionDraft {
                username: "catalog_isolation_reader".into(),
                ..draft
            },
            "sonicdb-test-only",
        )
        .await
        .unwrap();
        let listing = reader
            .children_with_groups(&Expansion::Columns {
                database: Some("sonicdb".into()),
                namespace: "catalog_isolation_regression".into(),
                relation: "tickets".into(),
            })
            .await;
        let trigger_error = reader
            .object_children(
                &ObjectScope::relation("sonicdb", "catalog_isolation_regression", "tickets"),
                ObjectGroup::Triggers,
            )
            .await;
        // Restore global catalog permissions before asserting, including when
        // the behavior under test is broken, so later fixture tests stay isolated.
        admin
            .client(None)
            .await
            .unwrap()
            .batch_execute(
                "GRANT SELECT ON pg_catalog.pg_trigger TO PUBLIC; \
             DROP SCHEMA catalog_isolation_regression CASCADE; \
             DROP OWNED BY catalog_isolation_reader; DROP ROLE catalog_isolation_reader;",
            )
            .await
            .unwrap();
        let (nodes, _) = listing.expect("columns and key groups remain available");
        assert!(nodes
            .iter()
            .any(|node| node.name == "id" && node.kind == MetadataKind::Column));
        assert!(nodes
            .iter()
            .any(|node| node.name == "keys" && node.detail == "1"));
        assert!(nodes
            .iter()
            .any(|node| node.name == "triggers" && node.detail == "Unavailable"));
        assert!(trigger_error.is_err());
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
    async fn live_search_matches_objects_and_columns_and_keeps_wildcards_literal() {
        let mut catalog = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
            .await
            .unwrap();
        catalog
            .client(None)
            .await
            .unwrap()
            .batch_execute(
                "DROP SCHEMA IF EXISTS meta_search CASCADE; \
                 CREATE SCHEMA meta_search; \
                 CREATE TABLE meta_search.orders (order_ref text); \
                 CREATE TABLE meta_search.\"100%_rate\" (value int);",
            )
            .await
            .unwrap();

        let result = catalog.search("order", &[], false, false).await.unwrap();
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
        let literal = catalog
            .search("100%_rate", &[], false, false)
            .await
            .unwrap();
        assert_eq!(literal.hits.len(), 1);
        assert_eq!(literal.hits[0].object, "100%_rate");
        // The same characters unescaped would match far more than one object.
        assert!(!catalog
            .search("100", &[], false, false)
            .await
            .unwrap()
            .hits
            .is_empty());

        catalog
            .client(None)
            .await
            .unwrap()
            .batch_execute("DROP SCHEMA meta_search CASCADE;")
            .await
            .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
    async fn live_search_covers_every_database_it_is_given_and_ddl_reads_back() {
        let draft = live_draft();
        let mut catalog = PostgresCatalog::connect(&draft, "sonicdb-test-only")
            .await
            .unwrap();
        for statement in [
            "DROP DATABASE IF EXISTS meta_goto WITH (FORCE)",
            "CREATE DATABASE meta_goto",
            "DROP SCHEMA IF EXISTS meta_ddl CASCADE",
        ] {
            catalog
                .client(None)
                .await
                .unwrap()
                .batch_execute(statement)
                .await
                .unwrap();
        }
        catalog
            .client(None)
            .await
            .unwrap()
            .batch_execute(
                "CREATE SCHEMA meta_ddl; \
                 CREATE TABLE meta_ddl.accounts (id bigint PRIMARY KEY); \
                 CREATE TABLE meta_ddl.\"Invoice Lines\" (\
                   id bigint GENERATED ALWAYS AS IDENTITY, \
                   account_id bigint NOT NULL REFERENCES meta_ddl.accounts(id), \
                   amount numeric(12,2) DEFAULT 0 CHECK (amount >= 0), \
                   doubled numeric GENERATED ALWAYS AS (amount * 2) STORED, \
                   note text, \
                   CONSTRAINT invoice_lines_pk PRIMARY KEY (id)); \
                 CREATE INDEX invoice_lines_note ON meta_ddl.\"Invoice Lines\" (note); \
                 CREATE VIEW meta_ddl.big_lines AS \
                   SELECT id, amount FROM meta_ddl.\"Invoice Lines\" WHERE amount > 100;",
            )
            .await
            .unwrap();
        let (other, _task) = fixture_client(&ConnectionDraft {
            database: "meta_goto".into(),
            ..draft.clone()
        })
        .await;
        other
            .batch_execute("CREATE TABLE public.invoice_archive (invoice_id bigint);")
            .await
            .unwrap();

        // Given nothing, search stays in the profile's own database.
        let own = catalog.search("invoice", &[], true, false).await.unwrap();
        assert_eq!(own.scope, vec!["sonicdb".to_string()]);
        assert!(own.hits.iter().all(|hit| hit.object != "invoice_archive"));
        // Given the databases open in the tree, it covers each of them, and a
        // database that cannot be opened is left out rather than failing all.
        let databases = vec![
            "sonicdb".to_string(),
            "meta_goto".to_string(),
            "meta_missing".to_string(),
        ];
        let both = catalog
            .search("invoice", &databases, true, false)
            .await
            .unwrap();
        assert_eq!(
            both.scope,
            vec!["sonicdb".to_string(), "meta_goto".to_string()]
        );
        let found: Vec<(Option<&str>, &str)> = both
            .hits
            .iter()
            .map(|hit| (hit.database.as_deref(), hit.object.as_str()))
            .collect();
        assert!(
            found.contains(&(Some("sonicdb"), "Invoice Lines")),
            "{found:?}"
        );
        assert!(
            found.contains(&(Some("meta_goto"), "invoice_archive")),
            "{found:?}"
        );
        // Objects only: the `invoice_id` column is not a hit of its own.
        assert!(both.hits.iter().all(|hit| hit.column.is_none()));
        assert!(both
            .failures
            .iter()
            .any(
                |failure| failure.database.as_deref() == Some("meta_missing")
                    && failure.group == "database"
            ));
        assert!(catalog
            .search("invoice", &["meta_missing".to_string()], true, false)
            .await
            .is_err());

        let table = catalog
            .ddl(&NodeId::Relation {
                database: Some("sonicdb".into()),
                namespace: "meta_ddl".into(),
                relation: "Invoice Lines".into(),
            })
            .await
            .unwrap();
        for part in [
            "CREATE TABLE meta_ddl.\"Invoice Lines\" (",
            "    id bigint GENERATED ALWAYS AS IDENTITY NOT NULL",
            "    account_id bigint NOT NULL",
            "    amount numeric(12,2) DEFAULT 0",
            "    doubled numeric GENERATED ALWAYS AS ((amount * (2)::numeric)) STORED",
            "    CONSTRAINT invoice_lines_pk PRIMARY KEY (id)",
            "REFERENCES meta_ddl.accounts(id)",
            "CHECK (amount >= 0::numeric)",
            "CREATE INDEX invoice_lines_note ON meta_ddl.\"Invoice Lines\" USING btree (note);",
        ] {
            assert!(table.contains(part), "missing {part:?} in\n{table}");
        }
        // The primary key's own index is the constraint, not a second entry.
        assert!(!table.contains("CREATE UNIQUE INDEX"), "{table}");
        let view = catalog
            .ddl(&NodeId::Relation {
                database: Some("sonicdb".into()),
                namespace: "meta_ddl".into(),
                relation: "big_lines".into(),
            })
            .await
            .unwrap();
        assert!(
            view.starts_with("CREATE VIEW meta_ddl.big_lines AS\n"),
            "{view}"
        );
        assert!(view.contains("amount > 100"), "{view}");
        assert!(catalog
            .ddl(&NodeId::Relation {
                database: Some("sonicdb".into()),
                namespace: "meta_ddl".into(),
                relation: "absent".into(),
            })
            .await
            .is_err());

        drop(other);
        catalog
            .client(None)
            .await
            .unwrap()
            .batch_execute("DROP SCHEMA meta_ddl CASCADE;")
            .await
            .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
    async fn live_listing_is_capped_and_reports_truncation() {
        let mut catalog = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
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
        catalog
            .client(None)
            .await
            .unwrap()
            .batch_execute(&ddl)
            .await
            .unwrap();

        let (nodes, truncated) = catalog
            .children(&Expansion::Relations {
                database: Some("sonicdb".into()),
                namespace: "meta_wide".into(),
            })
            .await
            .unwrap();
        assert!(truncated);
        assert_eq!(nodes.len(), MAX_CHILDREN);

        catalog
            .client(None)
            .await
            .unwrap()
            .batch_execute("DROP SCHEMA meta_wide CASCADE;")
            .await
            .unwrap();
    }
    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
    async fn live_relation_keys_cover_partitioned_rows_but_not_ordinary_inheritance() {
        let mut catalog = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
            .await
            .unwrap();
        let schema = format!("meta_inherits_{}", uuid::Uuid::new_v4().simple());
        catalog.client(None).await.unwrap().batch_execute(&format!(
            "CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".parent (id integer PRIMARY KEY); \
             CREATE TABLE \"{schema}\".child () INHERITS (\"{schema}\".parent); \
             INSERT INTO \"{schema}\".parent VALUES (1); INSERT INTO \"{schema}\".child VALUES (1), (1); \
             CREATE TABLE \"{schema}\".partitioned (id integer PRIMARY KEY) PARTITION BY RANGE (id); \
             CREATE TABLE \"{schema}\".part PARTITION OF \"{schema}\".partitioned FOR VALUES FROM (0) TO (10); \
             CREATE TABLE \"{schema}\".deferred (id integer PRIMARY KEY DEFERRABLE INITIALLY DEFERRED); \
             CREATE TABLE \"{schema}\".deferred_unique (id integer NOT NULL UNIQUE DEFERRABLE INITIALLY DEFERRED);"
        )).await.unwrap();
        let id = |relation: &str| NodeId::Relation {
            database: None,
            namespace: schema.clone(),
            relation: relation.into(),
        };
        let inherited = catalog.relation(&id("parent")).await.unwrap();
        assert!(!inherited.keys.is_empty());
        assert!(
            inherited.row_key.is_none(),
            "A parent key does not constrain inherited rows"
        );
        assert!(catalog
            .relation(&id("partitioned"))
            .await
            .unwrap()
            .row_key
            .is_some());
        assert!(catalog
            .relation(&id("deferred"))
            .await
            .unwrap()
            .row_key
            .is_none());
        assert!(catalog
            .relation(&id("deferred_unique"))
            .await
            .unwrap()
            .row_key
            .is_none());
        catalog
            .client(None)
            .await
            .unwrap()
            .batch_execute(&format!("DROP SCHEMA \"{schema}\" CASCADE"))
            .await
            .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
    async fn live_relation_reads_keys_foreign_keys_indexes_and_references() {
        use crate::metadata::relation;
        let draft = live_draft();
        let mut catalog = PostgresCatalog::connect(&draft, "sonicdb-test-only")
            .await
            .unwrap();
        catalog.client(None).await.unwrap().batch_execute(
            "DROP SCHEMA IF EXISTS meta_keys CASCADE; CREATE SCHEMA meta_keys; \
             CREATE TABLE meta_keys.users (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, \
               email text NOT NULL UNIQUE, nick text); \
             CREATE TABLE meta_keys.orders (id bigserial, user_id bigint NOT NULL REFERENCES meta_keys.users(id), \
               total numeric(12,2) DEFAULT 0, doubled numeric GENERATED ALWAYS AS (total * 2) STORED, \
               CONSTRAINT orders_pk PRIMARY KEY (id)); \
             CREATE INDEX orders_user_idx ON meta_keys.orders (user_id) INCLUDE (total); \
             CREATE TABLE meta_keys.no_key (code text NOT NULL, note text); \
             CREATE UNIQUE INDEX no_key_code ON meta_keys.no_key (code); \
             CREATE TABLE meta_keys.nothing (a int, b int); \
             CREATE UNIQUE INDEX nothing_partial ON meta_keys.nothing (a) WHERE a > 0; \
             CREATE VIEW meta_keys.big_orders AS SELECT * FROM meta_keys.orders WHERE total > 100;",
        ).await.unwrap();
        let id = |relation: &str| NodeId::Relation {
            database: None,
            namespace: "meta_keys".into(),
            relation: relation.into(),
        };

        let users = catalog.relation(&id("users")).await.unwrap();
        assert_eq!(users.row_key.as_ref().unwrap().columns, vec!["id"]);
        assert_eq!(
            users.row_key.as_ref().unwrap().kind,
            relation::RowKeyKind::Primary
        );
        assert!(users.columns[0].identity_always && users.columns[0].has_default);
        assert_eq!(
            users
                .keys
                .iter()
                .map(|k| k.name.as_str())
                .collect::<Vec<_>>(),
            ["users_pkey", "users_email_key"]
        );
        assert_eq!(users.referenced_by.len(), 1);
        assert_eq!(users.referenced_by[0].source_relation, "orders");
        assert_eq!(users.referenced_by[0].columns, vec!["user_id"]);
        assert_eq!(users.referenced_by[0].target_columns, vec!["id"]);

        let orders = catalog.relation(&id("orders")).await.unwrap();
        assert_eq!(orders.row_key.as_ref().unwrap().name, "orders_pk");
        assert_eq!(orders.foreign_keys[0].target_relation, "users");
        assert_eq!(orders.foreign_keys[0].target_columns, vec!["id"]);
        let doubled = orders.columns.iter().find(|c| c.name == "doubled").unwrap();
        assert!(doubled.generated);
        let by_user = orders
            .indexes
            .iter()
            .find(|i| i.name == "orders_user_idx")
            .unwrap();
        // INCLUDE columns are not key columns.
        assert_eq!(by_user.columns, vec!["user_id"]);

        let no_key = catalog.relation(&id("no_key")).await.unwrap();
        assert_eq!(
            no_key.row_key.as_ref().unwrap().kind,
            relation::RowKeyKind::Unique
        );
        assert_eq!(no_key.row_key.as_ref().unwrap().columns, vec!["code"]);
        // A partial unique index does not identify rows.
        assert!(catalog
            .relation(&id("nothing"))
            .await
            .unwrap()
            .row_key
            .is_none());
        let view = catalog.relation(&id("big_orders")).await.unwrap();
        assert!(view.view && view.row_key.is_none());
        assert!(catalog.relation(&id("missing")).await.is_err());
        let listing = catalog
            .children(&Expansion::Columns {
                database: None,
                namespace: "meta_keys".into(),
                relation: "orders".into(),
            })
            .await
            .unwrap()
            .0;
        assert_eq!(
            listing
                .iter()
                .take(3)
                .map(|n| n.name.as_str())
                .collect::<Vec<_>>(),
            ["keys", "foreign keys", "indexes"]
        );
        assert!(listing.iter().find(|n| n.name == "id").unwrap().primary_key);
        let fks = catalog
            .children(&Expansion::Group {
                database: None,
                namespace: "meta_keys".into(),
                relation: "orders".into(),
                group: KeyGroup::ForeignKeys,
            })
            .await
            .unwrap()
            .0;
        assert_eq!(fks[0].detail, "(user_id) → meta_keys.users(id)");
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
