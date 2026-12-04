use super::model::*;
use super::relation::{RelationColumn, RelationInfo};
use crate::connections::clickhouse_transport::RequestAuth;
use crate::connections::clickhouse_transport::{
    clickhouse_client, clickhouse_url, open_clickhouse_forwarder,
};
use crate::connections::model::ConnectionDraft;
use std::{sync::Arc, time::Duration};

/// A tree expansion that hangs is a worse failure than one that reports a
/// timeout, so catalog reads do not inherit the profile's query timeout.
pub const QUERY_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_RELATION_COLUMNS: usize = 10_000;

// Every identifier reaches the server as a typed HTTP query parameter, so no
// catalog statement is ever built by formatting a name into SQL.
pub const DATABASES_SQL: &str = "SELECT name FROM system.databases \
WHERE name NOT IN ('system','INFORMATION_SCHEMA','information_schema') \
ORDER BY name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";

/// `DATABASES_SQL` narrowed to the databases a profile chose. Only generated
/// placeholder names are written into the statement — `d0`, `d1`, … — and
/// every database name still travels as a typed parameter, so this is the same
/// rule the other statements follow rather than an exception to it. Narrowing
/// the query rather than the reply keeps `LIMIT` counting what was chosen.
pub fn databases_sql(chosen: usize) -> String {
    if chosen == 0 {
        return DATABASES_SQL.to_string();
    }
    let placeholders = (0..chosen)
        .map(|index| format!("{{d{index}:String}}"))
        .collect::<Vec<_>>()
        .join(",");
    format!(
        "SELECT name FROM system.databases \
WHERE name NOT IN ('system','INFORMATION_SCHEMA','information_schema') \
AND name IN ({placeholders}) \
ORDER BY name LIMIT {{limit:UInt32}} FORMAT JSONCompactEachRow"
    )
}
pub const RELATIONS_SQL: &str = "SELECT name, engine FROM system.tables \
WHERE database = {namespace:String} \
AND (engine != 'Dictionary' OR startsWith(create_table_query, 'CREATE TABLE')) \
ORDER BY name LIMIT {limit:UInt32} \
FORMAT JSONCompactEachRow";
pub const COLUMNS_SQL: &str = "SELECT name, type FROM system.columns \
WHERE database = {namespace:String} AND table = {relation:String} \
ORDER BY position LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
const RELATION_ENGINE_SQL: &str = "SELECT engine FROM system.tables \
WHERE database = {namespace:String} AND name = {relation:String} \
LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
const RELATION_COLUMNS_SQL: &str = "SELECT name, type, default_kind FROM system.columns \
WHERE database = {namespace:String} AND table = {relation:String} \
ORDER BY position LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const SEARCH_SQL: &str = "SELECT * FROM (\
SELECT database, name AS object, '' AS field, engine FROM system.tables \
WHERE database NOT IN ('system','INFORMATION_SCHEMA','information_schema') \
AND (engine != 'Dictionary' OR startsWith(create_table_query, 'CREATE TABLE')) \
AND positionCaseInsensitive(name, {term:String}) > 0 \
UNION ALL \
SELECT database, table AS object, name AS field, '' AS engine FROM system.columns \
WHERE database NOT IN ('system','INFORMATION_SCHEMA','information_schema') \
AND positionCaseInsensitive(name, {term:String}) > 0\
) ORDER BY database, object, field LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";

/// Tables and views alone, for Go to Table.
pub const OBJECT_SEARCH_SQL: &str =
    "SELECT database, name AS object, '' AS field, engine FROM system.tables \
WHERE database NOT IN ('system','INFORMATION_SCHEMA','information_schema') \
AND (engine != 'Dictionary' OR startsWith(create_table_query, 'CREATE TABLE')) \
AND positionCaseInsensitive(name, {term:String}) > 0 \
ORDER BY database, object LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub struct ClickHouseCatalog {
    client: reqwest::Client,
    forwarder: Option<Arc<crate::ssh::forward::Forwarder>>,
    draft: ConnectionDraft,
    password: String,
    /// The databases the profile chose to see, empty for all of them. Held
    /// apart from the draft because listing the choices themselves — what the
    /// connection form's picker does — is the same read with no choice made.
    chosen: Vec<String>,
    /// Optional catalog pieces this server has, probed on first use.
    pub(in crate::metadata) features: tokio::sync::OnceCell<super::objects::clickhouse::Features>,
}

pub(in crate::metadata) fn text(row: &[serde_json::Value], index: usize) -> Result<String, String> {
    row.get(index)
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "ClickHouse returned an unexpected catalog response.".into())
}

pub(super) fn relation_kind(engine: &str) -> MetadataKind {
    if engine == "MaterializedView" {
        MetadataKind::MaterializedView
    } else if engine.ends_with("View") {
        MetadataKind::View
    } else {
        MetadataKind::Table
    }
}

impl ClickHouseCatalog {
    pub(super) fn draft(&self) -> &ConnectionDraft {
        &self.draft
    }

    pub(crate) async fn relation(&self, id: &NodeId) -> Result<RelationInfo, String> {
        let NodeId::Relation {
            database: None,
            namespace,
            relation,
        } = id
        else {
            return Err("This relation does not belong to a ClickHouse database.".into());
        };
        self.relation_info(namespace, relation).await
    }

    pub(crate) async fn relation_info(
        &self,
        namespace: &str,
        relation: &str,
    ) -> Result<RelationInfo, String> {
        if matches!(
            namespace,
            "system" | "INFORMATION_SCHEMA" | "information_schema"
        ) {
            return Err("ClickHouse system tables do not support CSV import.".into());
        }
        let params = [("namespace", namespace), ("relation", relation)];
        let table = self
            .rows(RELATION_ENGINE_SQL, &params, 1)
            .await?
            .into_iter()
            .next()
            .ok_or("The table no longer exists, or this account cannot read it.")?;
        let engine = text(&table, 0)?;
        if engine == "Dictionary" {
            return Err("CSV import is unavailable for ClickHouse Dictionary tables.".into());
        }
        let rows = self
            .rows(RELATION_COLUMNS_SQL, &params, MAX_RELATION_COLUMNS + 1)
            .await?;
        if rows.len() > MAX_RELATION_COLUMNS {
            return Err("The table has too many columns to prepare a CSV import.".into());
        }
        let columns = rows
            .into_iter()
            .map(|row| {
                let data_type = text(&row, 1)?;
                let default_kind = text(&row, 2)?;
                Ok(RelationColumn {
                    name: text(&row, 0)?,
                    not_null: !data_type.starts_with("Nullable(")
                        && !data_type.starts_with("LowCardinality(Nullable(")
                        && !data_type.starts_with("Variant(")
                        && !data_type.starts_with("Dynamic(")
                        && data_type != "Dynamic",
                    data_type,
                    has_default: !default_kind.is_empty(),
                    generated: !matches!(default_kind.as_str(), "" | "DEFAULT" | "EPHEMERAL"),
                    identity_always: false,
                    encoding: None,
                    dist_key: None,
                    sort_key_order: None,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        Ok(RelationInfo {
            view: relation_kind(&engine) != MetadataKind::Table,
            columns,
            redshift: None,
            row_key: None,
            keys: Vec::new(),
            foreign_keys: Vec::new(),
            referenced_by: Vec::new(),
            indexes: Vec::new(),
        })
    }

    pub async fn table_structure(
        &self,
        id: &NodeId,
    ) -> Result<super::structure::TableStructure, String> {
        let NodeId::Relation {
            namespace,
            relation,
            ..
        } = id
        else {
            return Err("Only a table can be opened in the table designer.".into());
        };
        super::structure::clickhouse::read(self, namespace, relation).await
    }

    pub async fn column_types(&self) -> Result<Vec<String>, String> {
        super::structure::clickhouse::column_types(self).await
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
        let forwarder = if let Some(tunnel) = tunnel {
            open_clickhouse_forwarder(
                draft,
                Some(&tunnel),
                Duration::from_secs(draft.connect_timeout_seconds),
            )
            .await?
        } else {
            None
        };
        let builder = clickhouse_client(
            draft,
            forwarder.as_ref(),
            Duration::from_secs(draft.connect_timeout_seconds),
            Some(Duration::from_secs(draft.connect_timeout_seconds) + QUERY_TIMEOUT),
            1,
        )?;
        let client = builder
            .build()
            .map_err(|_| "Could not initialize verified HTTP transport.")?;
        Ok(Self::from_transport(
            draft,
            password,
            client,
            forwarder.map(Arc::new),
        ))
    }

    pub(crate) fn from_transport(
        draft: &ConnectionDraft,
        password: &str,
        client: reqwest::Client,
        forwarder: Option<Arc<crate::ssh::forward::Forwarder>>,
    ) -> Self {
        Self {
            forwarder,
            client,
            chosen: draft.databases.clone(),
            draft: draft.clone(),
            password: password.into(),
            features: tokio::sync::OnceCell::new(),
        }
    }

    /// Ignore the profile's choice of databases, so the root listing reports
    /// every one the account can open. The connection form's picker needs the
    /// whole list to offer it; nothing else does.
    pub fn list_every_database(&mut self) {
        self.chosen.clear();
    }

    fn url(
        &self,
        params: &[(&str, &str)],
        settings: &[(&str, &str)],
        limit: usize,
        query_id: &str,
    ) -> Result<reqwest::Url, String> {
        let mut url = clickhouse_url(&self.draft, &self.draft.database, query_id)?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs
                .append_pair("max_execution_time", &QUERY_TIMEOUT.as_secs().to_string())
                .append_pair("max_result_rows", &limit.to_string())
                .append_pair("result_overflow_mode", "throw")
                .append_pair("wait_end_of_query", "1")
                .append_pair("param_limit", &limit.to_string());
            // Catalog reads carry no session_id, so they can neither expire nor
            // observe a logical session the editor owns.
            for (name, value) in params {
                pairs.append_pair(&format!("param_{name}"), value);
            }
            // Per-request settings, such as hiding secrets in a definition.
            for (name, value) in settings {
                pairs.append_pair(name, value);
            }
        }
        Ok(url)
    }

    pub(super) fn default_database(&self) -> String {
        self.draft.database.clone()
    }

    pub(in crate::metadata) async fn rows(
        &self,
        sql: &str,
        params: &[(&str, &str)],
        limit: usize,
    ) -> Result<Vec<Vec<serde_json::Value>>, String> {
        self.rows_with_settings(sql, params, &[], limit).await
    }

    /// `rows` with settings applied to this one request only.
    pub(super) async fn rows_with_settings(
        &self,
        sql: &str,
        params: &[(&str, &str)],
        settings: &[(&str, &str)],
        limit: usize,
    ) -> Result<Vec<Vec<serde_json::Value>>, String> {
        self.rows_full(
            sql,
            params,
            settings,
            limit,
            &uuid::Uuid::new_v4().to_string(),
            "object metadata",
        )
        .await
    }

    async fn rows_with_id(
        &self,
        sql: &str,
        params: &[(&str, &str)],
        limit: usize,
        query_id: &str,
        purpose: &str,
    ) -> Result<Vec<Vec<serde_json::Value>>, String> {
        self.rows_full(sql, params, &[], limit, query_id, purpose)
            .await
    }

    async fn rows_full(
        &self,
        sql: &str,
        params: &[(&str, &str)],
        settings: &[(&str, &str)],
        limit: usize,
        query_id: &str,
        purpose: &str,
    ) -> Result<Vec<Vec<serde_json::Value>>, String> {
        let metadata = purpose == "object metadata";
        let request = self
            .client
            .post(self.url(params, settings, limit, query_id)?)
            .sonicdb_auth(&self.draft, &self.password)
            .body(sql.to_string());
        let operation = async {
            let mut response = request.send().await.map_err(|error| {
                self.forwarder
                    .as_ref()
                    .and_then(|forwarder| forwarder.error())
                    .map_or_else(|| http_error(error), Into::into)
            })?;
            let status = response.status();
            if status == reqwest::StatusCode::UNAUTHORIZED
                || status == reqwest::StatusCode::FORBIDDEN
            {
                return Err(
                    "ClickHouse denied access to its system tables. Check the account's rights."
                        .to_string(),
                );
            }
            if status.is_redirection() {
                return Err("ClickHouse returned a redirect. Enter the final server address; redirects are not followed.".into());
            }
            if !status.is_success() {
                return Err(if metadata {
                    format!(
                        "ClickHouse could not read object metadata (HTTP {}).",
                        status.as_u16()
                    )
                } else {
                    format!(
                        "ClickHouse could not process {purpose} (HTTP {}).",
                        status.as_u16()
                    )
                });
            }
            if response
                .headers()
                .get("X-ClickHouse-Exception-Code")
                .is_some_and(|value| value != "0")
            {
                return Err(if metadata {
                    "ClickHouse reported an exception while reading metadata.".into()
                } else {
                    format!("ClickHouse reported an exception while processing {purpose}.")
                });
            }
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|error| {
                self.forwarder
                    .as_ref()
                    .and_then(|forwarder| forwarder.error())
                    .map_or_else(|| http_error(error), Into::into)
            })? {
                if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
                    return Err(if metadata {
                        "ClickHouse returned more metadata than SonicDB reads at once.".into()
                    } else {
                        format!("ClickHouse returned too much {purpose} at once.")
                    });
                }
                body.extend_from_slice(&chunk);
            }
            let text = String::from_utf8(body).map_err(|_| {
                if metadata {
                    "ClickHouse metadata was not valid UTF-8.".into()
                } else {
                    format!("ClickHouse {purpose} was not valid UTF-8.")
                }
            })?;
            text.lines()
                .filter(|line| !line.trim().is_empty())
                .map(|line| {
                    serde_json::from_str::<Vec<serde_json::Value>>(line).map_err(|_| {
                        if metadata {
                            "ClickHouse returned an unexpected catalog response.".into()
                        } else {
                            format!("ClickHouse returned an unexpected {purpose} response.")
                        }
                    })
                })
                .collect()
        };
        tokio::time::timeout(
            Duration::from_secs(self.draft.connect_timeout_seconds) + QUERY_TIMEOUT,
            operation,
        )
        .await
        .map_err(|_| {
            if metadata {
                "Reading object metadata from ClickHouse timed out.".into()
            } else {
                format!("Reading {purpose} from ClickHouse timed out.")
            }
        })?
    }

    pub(super) async fn active_queries(&self) -> Result<Vec<super::monitor::ActiveQuery>, String> {
        let query_id = uuid::Uuid::new_v4().to_string();
        let sql = "SELECT query_id, user, current_database, \
toUInt64(greatest(0., elapsed) * 1000), toString(address), left(query, 4096), \
toString(toUnixTimestamp64Milli(now64(3)) - toInt64(elapsed * 1000)), port \
FROM system.processes WHERE is_initial_query = 1 \
AND query_id != {monitor_id:String} ORDER BY elapsed DESC \
LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
        let rows = self
            .rows_with_id(
                sql,
                &[("monitor_id", &query_id)],
                200,
                &query_id,
                "active queries",
            )
            .await?;
        rows.into_iter()
            .map(|row| {
                let value = |index: usize| {
                    row.get(index)
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string)
                        .ok_or_else(|| {
                            "ClickHouse returned an unexpected active query response.".to_string()
                        })
                };
                // Older ClickHouse versions quote 64-bit integers in JSON
                // formats; newer versions can return them as JSON numbers.
                let elapsed = row
                    .get(3)
                    .and_then(|value| {
                        value
                            .as_u64()
                            .or_else(|| value.as_str()?.parse::<u64>().ok())
                    })
                    .ok_or("ClickHouse returned an unexpected active query duration.")?;
                Ok(super::monitor::ActiveQuery {
                    id: value(0)?,
                    started_at: value(6)?,
                    user: value(1)?,
                    database: value(2)?,
                    elapsed_ms: elapsed,
                    application: String::new(),
                    client: value(4)?,
                    client_port: row
                        .get(7)
                        .and_then(|value| {
                            value
                                .as_u64()
                                .or_else(|| value.as_str()?.parse::<u64>().ok())
                        })
                        .and_then(|value| u16::try_from(value).ok())
                        .ok_or("ClickHouse returned an unexpected active query port.")?,
                    query: value(5)?,
                })
            })
            .collect()
    }

    pub(super) async fn cancel_active_query(
        &self,
        id: &str,
        started_at: &str,
        user: &str,
        client: &str,
        client_port: u16,
    ) -> Result<bool, String> {
        let start_ms = started_at
            .parse::<i64>()
            .map_err(|_| "Invalid ClickHouse query start time.")?;
        let start_ms = start_ms.to_string();
        let port = client_port.to_string();
        // system.processes has elapsed but no start-time column. Reconstruct
        // a server-local start estimate and compare it again at cancellation.
        // This prevents a reused query_id from cancelling a later execution.
        let sql = "KILL QUERY WHERE query_id = {id:String} \
AND user = {user:String} AND is_initial_query = 1 \
AND toString(address) = {address:String} AND port = {port:UInt16} \
AND abs((toUnixTimestamp64Milli(now64(3)) - toInt64(elapsed * 1000)) \
- {start_ms:Int64}) <= 500 \
SYNC FORMAT JSONCompactEachRow";
        let rows = self
            .rows_with_id(
                sql,
                &[
                    ("id", id),
                    ("user", user),
                    ("address", client),
                    ("port", &port),
                    ("start_ms", &start_ms),
                ],
                200,
                &uuid::Uuid::new_v4().to_string(),
                "query cancellation",
            )
            .await?;
        if rows.is_empty() {
            return Ok(false);
        }
        let status = rows[0]
            .first()
            .and_then(serde_json::Value::as_str)
            .ok_or("ClickHouse returned an unexpected cancellation response.")?;
        match status {
            "finished" | "waiting" => Ok(true),
            _ => Err("ClickHouse could not cancel this query. Check the account's rights.".into()),
        }
    }

    pub async fn children(
        &self,
        expansion: &Expansion,
    ) -> Result<(Vec<MetadataNode>, bool), String> {
        // One row past the cap is requested so truncation is observed rather
        // than inferred from a full page.
        let limit = MAX_CHILDREN + 1;
        // Named for each chosen database, and borrowed by the parameter list
        // below, so both outlive the request they are built for.
        let chosen: Vec<(String, &str)> = self
            .chosen
            .iter()
            .enumerate()
            .map(|(index, database)| (format!("d{index}"), database.as_str()))
            .collect();
        let statement = databases_sql(chosen.len());
        let rows = match expansion {
            Expansion::Databases => {
                let params: Vec<(&str, &str)> = chosen
                    .iter()
                    .map(|(name, value)| (name.as_str(), *value))
                    .collect();
                self.rows(&statement, &params, limit).await?
            }
            // ClickHouse's databases are the level PostgreSQL calls a schema,
            // so nothing ever asks it to expand one into schemas.
            Expansion::Namespaces { .. } => {
                return Err("ClickHouse databases hold tables, not schemas.".into())
            }
            Expansion::Relations { namespace, .. } => {
                self.rows(RELATIONS_SQL, &[("namespace", namespace)], limit)
                    .await?
            }
            Expansion::Columns {
                namespace,
                relation,
                ..
            } => {
                self.rows(
                    COLUMNS_SQL,
                    &[("namespace", namespace), ("relation", relation)],
                    limit,
                )
                .await?
            }
            Expansion::Group { .. } => return Err("ClickHouse tables have no key groups.".into()),
            Expansion::ObjectGroup { scope, group } => {
                return self.object_children(scope, *group).await
            }
        };
        let truncated = rows.len() > MAX_CHILDREN;
        let mut nodes = Vec::with_capacity(rows.len().min(MAX_CHILDREN));
        for row in rows.into_iter().take(MAX_CHILDREN) {
            let name = text(&row, 0)?;
            identifier(&name)?;
            nodes.push(match expansion {
                Expansion::Databases => MetadataNode {
                    id: NodeId::Database {
                        database: name.clone(),
                    }
                    .encode(),
                    kind: MetadataKind::Database,
                    name,
                    // A ClickHouse session reaches every database on its one
                    // connection, so none of them is the one queries run in.
                    detail: String::new(),
                    expandable: true,
                    primary_key: false,
                    capabilities: None,
                },
                Expansion::Namespaces { .. } => unreachable!("refused above"),
                Expansion::Relations { namespace, .. } => {
                    let engine = text(&row, 1)?;
                    MetadataNode {
                        id: NodeId::Relation {
                            database: None,
                            namespace: namespace.clone(),
                            relation: name.clone(),
                        }
                        .encode(),
                        kind: relation_kind(&engine),
                        name,
                        detail: engine.clone(),
                        expandable: true,
                        primary_key: false,
                        capabilities: Some(super::objects::clickhouse::relation_capabilities(
                            &engine,
                        )),
                    }
                }
                Expansion::Columns {
                    namespace,
                    relation,
                    ..
                } => MetadataNode {
                    id: NodeId::Column {
                        database: None,
                        namespace: namespace.clone(),
                        relation: relation.clone(),
                        column: name.clone(),
                    }
                    .encode(),
                    kind: MetadataKind::Column,
                    detail: text(&row, 1)?,
                    name,
                    expandable: false,
                    primary_key: false,
                    capabilities: None,
                },
                Expansion::Group { .. } | Expansion::ObjectGroup { .. } => {
                    unreachable!("refused above")
                }
            });
        }
        Ok((nodes, truncated))
    }

    pub async fn search(
        &self,
        term: &str,
        objects_only: bool,
        relations_only: bool,
    ) -> Result<MetadataSearchResult, String> {
        let limit = MAX_SEARCH_HITS + 1;
        // Tables and views alone, for Go to Table and for callers that
        // predate object search.
        let relations = objects_only || relations_only;
        let sql = if relations {
            OBJECT_SEARCH_SQL
        } else {
            SEARCH_SQL
        };
        let rows = self.rows(sql, &[("term", term)], limit).await?;
        let mut truncated = rows.len() > MAX_SEARCH_HITS;
        let mut hits = Vec::with_capacity(rows.len().min(MAX_SEARCH_HITS));
        for row in rows.into_iter().take(MAX_SEARCH_HITS) {
            let namespace = text(&row, 0)?;
            let object = text(&row, 1)?;
            let field = text(&row, 2)?;
            identifier(&namespace)?;
            identifier(&object)?;
            let (column, kind) = if field.is_empty() {
                (None, relation_kind(&text(&row, 3)?))
            } else {
                identifier(&field)?;
                (Some(field), MetadataKind::Column)
            };
            // No database part: on ClickHouse the namespace is the database,
            // and one connection searches every one of them.
            hits.push(MetadataSearchHit::new(
                None, namespace, object, column, kind,
            ));
        }
        let mut failures = Vec::new();
        if !relations {
            let found = super::objects::search::clickhouse_objects(
                self,
                term,
                MAX_SEARCH_HITS.saturating_sub(hits.len()),
            )
            .await;
            truncated |= found.truncated;
            hits.extend(found.hits);
            failures = found.failures;
        }
        Ok(MetadataSearchResult {
            hits,
            truncated,
            scope: Vec::new(),
            failures,
        })
    }
}

impl ClickHouseCatalog {
    /// The definition of one table, view or object. One connection reaches
    /// every database, so a relation id names none. Secrets are hidden by the
    /// server for this request.
    pub async fn ddl(&self, id: &NodeId) -> Result<String, String> {
        match id {
            NodeId::Relation { .. } | NodeId::Object { .. } => {
                let object = self.resolve(id).await?;
                self.definition(&object).await
            }
            _ => Err("Only a table, a view or a database object has a definition to show.".into()),
        }
    }
}

fn http_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "Reading object metadata from ClickHouse timed out."
    } else {
        "Could not reach ClickHouse to read object metadata. Check the host, network and TLS settings."
    }
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;
    // The production path no longer names TlsMode, so the fixtures that point
    // at a plaintext listener import it here rather than through `super::*`.
    use crate::connections::model::{example, TlsMode};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    async fn fixture(
        status: &str,
        body: String,
    ) -> (ConnectionDraft, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut data = Vec::new();
            let mut buffer = [0u8; 4096];
            loop {
                let read = socket.read(&mut buffer).await.unwrap_or(0);
                if read == 0 {
                    break;
                }
                data.extend_from_slice(&buffer[..read]);
                let text = String::from_utf8_lossy(&data).into_owned();
                if let Some(head) = text.find("\r\n\r\n") {
                    let length: usize = text
                        .lines()
                        .find_map(|line| {
                            line.to_lowercase()
                                .strip_prefix("content-length:")
                                .map(|value| value.trim().to_string())
                        })
                        .and_then(|value| value.parse().ok())
                        .unwrap_or(0);
                    if data.len() >= head + 4 + length {
                        break;
                    }
                }
            }
            let _ = socket.write_all(response.as_bytes()).await;
            String::from_utf8_lossy(&data).into_owned()
        });
        let mut draft = example();
        draft.host = "127.0.0.1".into();
        draft.port = port;
        draft.tls_mode = TlsMode::Disable;
        (draft, task)
    }

    fn rows(values: &[&str]) -> String {
        values.iter().map(|value| format!("{value}\n")).collect()
    }

    #[tokio::test]
    async fn chosen_databases_narrow_the_statement_while_their_names_stay_parameters() {
        let hostile = "shop'; DROP TABLE x --";
        let (mut draft, server) = fixture("200 OK", rows(&[r#"["shop"]"#])).await;
        draft.databases = vec![hostile.into(), "wareh ouse".into()];
        let catalog = ClickHouseCatalog::connect(&draft, "secret-local-fixture")
            .await
            .unwrap();
        let (nodes, _) = catalog.children(&Expansion::Databases).await.unwrap();
        assert_eq!(nodes[0].name, "shop");
        assert_eq!(nodes[0].kind, MetadataKind::Database);

        let request = tokio::time::timeout(Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
        let (head, body) = request.split_once("\r\n\r\n").unwrap();
        // Only generated placeholder names are in the statement; the names
        // themselves travel as parameters, as every other identifier does.
        assert_eq!(body, databases_sql(2));
        assert!(body.contains("name IN ({d0:String},{d1:String})"));
        assert!(!body.contains("DROP TABLE"));
        assert!(head.contains("param_d0=shop%27%3B+DROP+TABLE+x+--"));
        assert!(head.contains("param_d1=wareh+ouse"));
    }

    #[test]
    fn an_empty_choice_is_the_statement_that_lists_every_database() {
        assert_eq!(databases_sql(0), DATABASES_SQL);
        assert!(!DATABASES_SQL.contains("name IN ({"));
        // The cap still applies to what was chosen, not to the alphabet before
        // it, so the narrowing has to be inside the statement.
        let narrowed = databases_sql(3);
        assert!(narrowed.find("name IN (").unwrap() < narrowed.find("LIMIT").unwrap());
        assert!(narrowed.contains("{d2:String}") && !narrowed.contains("{d3:String}"));
    }

    #[tokio::test]
    async fn identifiers_travel_as_parameters_and_never_enter_the_statement() {
        let hostile = "public'; DROP TABLE x --";
        let (draft, server) = fixture("200 OK", rows(&[r#"["id","UInt64"]"#])).await;
        let catalog = ClickHouseCatalog::connect(&draft, "secret-local-fixture")
            .await
            .unwrap();
        let (nodes, truncated) = catalog
            .children(&Expansion::Columns {
                database: None,
                namespace: hostile.into(),
                relation: "or ders".into(),
            })
            .await
            .unwrap();
        assert!(!truncated);
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].name, "id");
        assert_eq!(nodes[0].detail, "UInt64");
        assert_eq!(nodes[0].kind, MetadataKind::Column);
        assert!(!nodes[0].expandable);

        let request = tokio::time::timeout(Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
        let (head, body) = request.split_once("\r\n\r\n").unwrap();
        assert_eq!(body, COLUMNS_SQL);
        assert!(!body.contains("DROP TABLE"));
        assert!(head.contains("param_namespace=public%27%3B+DROP+TABLE+x+--"));
        assert!(head.contains("param_relation=or+ders"));
        assert!(!head.contains("session_id"));
        // The password authenticates through a header; it must never reach the
        // request line, which servers and proxies routinely log.
        assert!(!head
            .lines()
            .next()
            .unwrap()
            .contains("secret-local-fixture"));
        assert!(head
            .to_lowercase()
            .contains("x-clickhouse-key: secret-local-fixture"));
    }

    #[tokio::test]
    async fn relation_kind_comes_from_the_engine_and_the_cap_marks_truncation() {
        let mut listing: Vec<String> = (0..=MAX_CHILDREN)
            .map(|index| format!(r#"["table_{index}","MergeTree"]"#))
            .collect();
        listing[0] = r#"["a_view","MaterializedView"]"#.into();
        let body = listing.iter().map(|row| format!("{row}\n")).collect();
        let (draft, server) = fixture("200 OK", body).await;
        let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
        let (nodes, truncated) = catalog
            .children(&Expansion::Relations {
                database: None,
                namespace: "default".into(),
            })
            .await
            .unwrap();
        assert!(truncated);
        assert_eq!(nodes.len(), MAX_CHILDREN);
        assert_eq!(nodes[0].kind, MetadataKind::MaterializedView);
        assert_eq!(nodes[0].detail, "MaterializedView");
        assert_eq!(nodes[1].kind, MetadataKind::Table);
        assert!(nodes[0].expandable);
        let request = tokio::time::timeout(Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
        // One row beyond the cap is requested purely to detect truncation.
        assert!(request.contains(&format!("param_limit={}", MAX_CHILDREN + 1)));
    }

    #[tokio::test]
    async fn unusable_responses_are_refused_rather_than_partly_shown() {
        let oversized = rows(&[r#"["a","UInt8"]"#]).repeat(MAX_RESPONSE_BYTES / 8);
        for body in [
            "not json\n".to_string(),
            rows(&[r#"["only-one-column"]"#]),
            rows(&[r#"["ok","UInt8"]"#, r#"[123,"UInt8"]"#]),
            // A name carrying the path separator cannot be addressed.
            rows(&["[\"a\u{1f}b\",\"UInt8\"]"]),
            oversized,
        ] {
            let (draft, server) = fixture("200 OK", body).await;
            let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
            assert!(catalog
                .children(&Expansion::Columns {
                    database: None,
                    namespace: "default".into(),
                    relation: "t".into(),
                })
                .await
                .is_err());
            server.abort();
        }
    }

    #[tokio::test]
    async fn server_errors_do_not_leak_credentials_or_bodies() {
        for (status, body) in [
            ("401 Unauthorized", "secret-local-fixture denied"),
            (
                "500 Internal Server Error",
                "Code: 241. secret-local-fixture",
            ),
        ] {
            let (draft, server) = fixture(status, body.to_string()).await;
            let catalog = ClickHouseCatalog::connect(&draft, "secret-local-fixture")
                .await
                .unwrap();
            let error = catalog.children(&Expansion::Databases).await.unwrap_err();
            assert!(!error.contains("secret-local-fixture"));
            server.abort();
        }
    }

    #[tokio::test]
    async fn search_matches_objects_and_columns_within_the_hit_cap() {
        let mut listing: Vec<String> = (0..=MAX_SEARCH_HITS)
            .map(|index| format!(r#"["default","orders_{index}","","MergeTree"]"#))
            .collect();
        listing[0] = r#"["default","orders","order_id",""]"#.into();
        let body = listing.iter().map(|row| format!("{row}\n")).collect();
        let (draft, server) = fixture("200 OK", body).await;
        let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
        let result = catalog.search("ord", false, false).await.unwrap();
        assert!(result.truncated);
        assert_eq!(result.hits.len(), MAX_SEARCH_HITS);
        assert_eq!(result.hits[0].column.as_deref(), Some("order_id"));
        assert_eq!(result.hits[0].kind, MetadataKind::Column);
        assert_eq!(result.hits[0].object, "orders");
        assert_eq!(result.hits[1].column, None);
        assert_eq!(result.hits[1].kind, MetadataKind::Table);
        let request = tokio::time::timeout(Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
        assert!(request.contains("param_term=ord"));
        // Substring matching leaves no pattern metacharacters to escape.
        assert!(!request.contains('%'));
    }

    fn live_draft() -> ConnectionDraft {
        let mut draft = example();
        draft.engine = crate::connections::model::Engine::ClickHouse;
        draft.host = "127.0.0.1".into();
        draft.port = std::env::var("SONICDB_TEST_CH_PORT")
            .unwrap()
            .parse()
            .unwrap();
        draft.username = "sonicdb".into();
        draft.database = "default".into();
        draft.tls_mode = TlsMode::Disable;
        draft
    }

    async fn execute(draft: &ConnectionDraft, sql: &str) {
        let response = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .post(format!("http://127.0.0.1:{}/", draft.port))
            .header("X-ClickHouse-User", &draft.username)
            .header("X-ClickHouse-Key", "sonicdb-test-only")
            .body(sql.to_string())
            .send()
            .await
            .unwrap();
        let status = response.status();
        assert!(
            status.is_success(),
            "{sql}: {}",
            response.text().await.unwrap()
        );
    }

    #[tokio::test]
    #[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
    async fn live_clickhouse_tree_reads_system_tables_and_binds_identifiers() {
        let draft = live_draft();
        execute(&draft, "DROP DATABASE IF EXISTS meta_probe").await;
        execute(&draft, "CREATE DATABASE meta_probe").await;
        execute(
            &draft,
            "CREATE TABLE meta_probe.orders (id UInt64, total Decimal(20,4)) \
             ENGINE = MergeTree ORDER BY id",
        )
        .await;
        execute(&draft, "CREATE VIEW meta_probe.recent AS SELECT 1 AS one").await;

        let catalog = ClickHouseCatalog::connect(&draft, "sonicdb-test-only")
            .await
            .unwrap();
        let (namespaces, truncated) = catalog.children(&Expansion::Databases).await.unwrap();
        assert!(!truncated);
        assert!(namespaces.iter().any(|node| node.name == "meta_probe"));
        assert!(namespaces
            .iter()
            .all(|node| node.name != "system" && node.kind == MetadataKind::Database));

        let (relations, _) = catalog
            .children(&Expansion::Relations {
                database: None,
                namespace: "meta_probe".into(),
            })
            .await
            .unwrap();
        assert_eq!(
            relations
                .iter()
                .map(|node| (node.name.as_str(), node.kind))
                .collect::<Vec<_>>(),
            vec![
                ("orders", MetadataKind::Table),
                ("recent", MetadataKind::View)
            ]
        );

        let (columns, _) = catalog
            .children(&Expansion::Columns {
                database: None,
                namespace: "meta_probe".into(),
                relation: "orders".into(),
            })
            .await
            .unwrap();
        assert_eq!(columns.len(), 2);
        assert_eq!(columns[0].name, "id");
        assert_eq!(columns[0].detail, "UInt64");
        assert_eq!(columns[1].name, "total");
        assert!(columns[1].detail.starts_with("Decimal("));
        assert!(columns.iter().all(|node| !node.expandable));

        // A hostile name is a parameter value, so it matches nothing and the
        // database it tries to drop is still there afterwards.
        let (none, _) = catalog
            .children(&Expansion::Relations {
                database: None,
                namespace: "meta_probe'; DROP DATABASE meta_probe; --".into(),
            })
            .await
            .unwrap();
        assert!(none.is_empty());
        assert!(!catalog
            .children(&Expansion::Relations {
                database: None,
                namespace: "meta_probe".into()
            })
            .await
            .unwrap()
            .0
            .is_empty());

        execute(&draft, "DROP DATABASE meta_probe").await;
    }

    /// One keep-alive client for the fixture: ClickHouse runs one statement per
    /// request, so seeding thousands of tables needs a reused connection.
    async fn seed(draft: &ConnectionDraft, statements: impl Iterator<Item = String>) {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for sql in statements {
            let response = client
                .post(format!("http://127.0.0.1:{}/", draft.port))
                .header("X-ClickHouse-User", &draft.username)
                .header("X-ClickHouse-Key", "sonicdb-test-only")
                .body(sql.clone())
                .send()
                .await
                .unwrap();
            let status = response.status();
            assert!(
                status.is_success(),
                "{sql}: {}",
                response.text().await.unwrap()
            );
        }
    }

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

    fn timings(samples: &mut [f64]) -> serde_json::Value {
        samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let max = samples[samples.len() - 1];
        assert!(max < 5_000.0, "an expansion took {max} ms");
        serde_json::json!({ "p50": samples[samples.len() / 2], "max": max })
    }

    #[tokio::test]
    #[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
    async fn live_large_schema_expansion_stays_bounded() {
        let Ok(scale) = std::env::var("SONICDB_METADATA_SCALE") else {
            return;
        };
        // ClickHouse creates each table in its own request, so its fixture is
        // smaller than PostgreSQL's. It still exceeds the per-node cap, which is
        // what the measurement is about.
        let tables: usize = scale.parse().unwrap_or(4_000).min(1_200);
        let draft = live_draft();
        seed(
            &draft,
            [
                "DROP DATABASE IF EXISTS scale_probe".to_string(),
                "CREATE DATABASE scale_probe".to_string(),
            ]
            .into_iter()
            .chain((1..=tables).map(|i| {
                format!("CREATE TABLE scale_probe.t_{i} (id UInt64, label String) ENGINE = Memory")
            }))
            .chain(std::iter::once(format!(
                "CREATE TABLE scale_probe.wide ({}) ENGINE = Memory",
                (1..=1500)
                    .map(|c| format!("c_{c} Int32"))
                    .collect::<Vec<_>>()
                    .join(", ")
            )))
            .chain((1..=40).flat_map(|i| {
                [
                    format!("DROP DATABASE IF EXISTS scale_ns_{i}"),
                    format!("CREATE DATABASE scale_ns_{i}"),
                ]
            })),
        )
        .await;

        let catalog = ClickHouseCatalog::connect(&draft, "sonicdb-test-only")
            .await
            .unwrap();
        let mut namespaces = Vec::new();
        let mut relations = Vec::new();
        let mut columns = Vec::new();
        let mut search = Vec::new();
        let mut namespace_count = 0;
        for _ in 0..5 {
            let start = std::time::Instant::now();
            let (nodes, truncated) = catalog.children(&Expansion::Databases).await.unwrap();
            namespaces.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(!truncated);
            namespace_count = nodes.len();

            let start = std::time::Instant::now();
            let (nodes, truncated) = catalog
                .children(&Expansion::Relations {
                    database: None,
                    namespace: "scale_probe".into(),
                })
                .await
                .unwrap();
            relations.push(start.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(nodes.len(), MAX_CHILDREN);
            assert!(truncated);

            let start = std::time::Instant::now();
            let (nodes, truncated) = catalog
                .children(&Expansion::Columns {
                    database: None,
                    namespace: "scale_probe".into(),
                    relation: "wide".into(),
                })
                .await
                .unwrap();
            columns.push(start.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(nodes.len(), MAX_CHILDREN);
            assert!(truncated);

            let start = std::time::Instant::now();
            let found = catalog.search("c_1", false, false).await.unwrap();
            search.push(start.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(found.hits.len(), MAX_SEARCH_HITS);
            assert!(found.truncated);
        }
        // Expanding the root reads databases alone, with none of their tables.
        assert!((41..MAX_CHILDREN).contains(&namespace_count));

        report(
            "clickhouse",
            serde_json::json!({
                "engine": "clickhouse",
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

        seed(
            &draft,
            std::iter::once("DROP DATABASE scale_probe".to_string())
                .chain((1..=40).map(|i| format!("DROP DATABASE scale_ns_{i}"))),
        )
        .await;
    }

    #[tokio::test]
    #[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
    async fn live_clickhouse_search_matches_objects_and_columns() {
        let draft = live_draft();
        execute(&draft, "DROP DATABASE IF EXISTS meta_search").await;
        execute(&draft, "CREATE DATABASE meta_search").await;
        execute(
            &draft,
            "CREATE TABLE meta_search.orders (order_ref String) ENGINE = MergeTree ORDER BY order_ref",
        )
        .await;

        let catalog = ClickHouseCatalog::connect(&draft, "sonicdb-test-only")
            .await
            .unwrap();
        let result = catalog.search("ORDER_R", false, false).await.unwrap();
        assert!(!result.truncated);
        assert!(result
            .hits
            .iter()
            .any(|hit| hit.column.as_deref() == Some("order_ref")
                && hit.object == "orders"
                && hit.kind == MetadataKind::Column));
        let objects = catalog.search("meta_search", false, false).await.unwrap();
        assert!(objects.hits.iter().all(|hit| hit.namespace != "system"));
        // Go to Table asks for tables alone, so a column named like the term
        // is not among them.
        let tables = catalog.search("ORDER", true, false).await.unwrap();
        assert!(tables
            .hits
            .iter()
            .any(|hit| hit.object == "orders" && hit.namespace == "meta_search"));
        assert!(tables.hits.iter().all(|hit| hit.column.is_none()));
        let ddl = catalog
            .ddl(&NodeId::Relation {
                database: None,
                namespace: "meta_search".into(),
                relation: "orders".into(),
            })
            .await
            .unwrap();
        assert!(
            ddl.starts_with("CREATE TABLE meta_search.orders") && ddl.contains("order_ref"),
            "{ddl}"
        );

        execute(&draft, "DROP DATABASE meta_search").await;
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
        let error = ClickHouseCatalog::connect(&draft, "secret")
            .await
            .err()
            .expect("An SSH profile without its tunnel must be refused");
        assert!(error.contains("SSH"), "{error}");
    }
}
