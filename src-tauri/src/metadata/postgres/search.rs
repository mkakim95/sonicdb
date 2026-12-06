use super::{
    catalog_error, query, tree::relation_kind, Connected, PostgresCatalog, MAX_OPEN_DATABASES,
    MAX_SEARCH_DATABASES, OBJECT_SEARCH_SQL, SEARCH_SQL,
};
use tokio_postgres::Client;

enum SearchConnection<'a> {
    Pooled(&'a Client),
    Temporary(Box<Connected>),
}

impl SearchConnection<'_> {
    fn client(&self) -> &Client {
        match self {
            Self::Pooled(client) => client,
            Self::Temporary(connection) => &connection.client,
        }
    }

    async fn close_temporary(self) {
        if let Self::Temporary(connection) = self {
            connection.close().await;
        }
    }
}
use crate::{
    connections::model::Engine,
    metadata::{
        model::{
            identifier, like_pattern, MetadataKind, MetadataSearchFailure, MetadataSearchHit,
            MetadataSearchResult, MAX_SEARCH_HITS,
        },
        objects::search,
        redshift,
    },
};

pub(in crate::metadata) fn search_result(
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

impl PostgresCatalog {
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
            return redshift::search(self, term, databases, objects_only || relations_only).await;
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
        for database in &wanted {
            if hits.len() >= MAX_SEARCH_HITS {
                truncated = true;
                break;
            }
            // One row past what is left is how truncation is observed.
            let limit = (MAX_SEARCH_HITS - hits.len()) as i64 + 1;
            let connection = match self.search_connection(database, &wanted).await {
                Ok(connection) => connection,
                Err(error) => {
                    database_failures.push(MetadataSearchFailure {
                        database: Some(database.clone()),
                        group: "database".into(),
                        message: error,
                    });
                    continue;
                }
            };
            let client = connection.client();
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
                    database,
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
            connection.close_temporary().await;
        }
        search_result(hits, truncated, scope, failures, database_failures)
    }

    async fn search_connection<'a>(
        &'a mut self,
        database: &str,
        wanted: &[String],
    ) -> Result<SearchConnection<'a>, String> {
        self.open.retain(|open| !open.client.is_closed());
        if wanted.len() <= MAX_OPEN_DATABASES
            || self.open.len() < MAX_OPEN_DATABASES - 1
            || self.open.iter().any(|open| open.database == database)
        {
            return self
                .client(Some(database))
                .await
                .map(SearchConnection::Pooled);
        }

        identifier(database)?;
        // A sequential scan larger than the pool would evict every warm
        // connection on each search. Use one slot for uncached databases and
        // keep the rest available for browsing and the next search.
        if let Some(outside_scope) = self
            .open
            .iter()
            .position(|open| !wanted.contains(&open.database))
        {
            self.open.remove(outside_scope).close().await;
            return self
                .client(Some(database))
                .await
                .map(SearchConnection::Pooled);
        }
        if self.open.len() >= MAX_OPEN_DATABASES {
            self.open.remove(0).close().await;
        }
        self.connect_database(database)
            .await
            .map(Box::new)
            .map(SearchConnection::Temporary)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
