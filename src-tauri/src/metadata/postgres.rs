use super::model::identifier;
use crate::connections::model::{ConnectionDraft, Engine};
use std::time::Duration;
use tokio_postgres::Client;

mod activity;
mod objects;
mod query;
mod search;
mod sql;
mod tree;

#[cfg(test)]
pub(in crate::metadata) mod live_tests;
#[cfg(test)]
mod ssh_guard_tests;

pub(in crate::metadata) use query::{catalog_error, pipeline, query, query_for_pipeline};
pub(super) use search::search_result;
pub use sql::{
    COLUMNS_SQL, DATABASES_SQL, DDL_SQL, GROUPS_SQL, NAMESPACES_SQL, OBJECT_SEARCH_SQL,
    RELATIONS_SQL, SEARCH_SQL,
};

/// A tree expansion that hangs is a worse failure than one that reports a
/// timeout, so catalog reads do not inherit the profile's query timeout.
pub const QUERY_TIMEOUT: Duration = Duration::from_secs(15);
/// How many of a server's databases one profile browses at a time. PostgreSQL
/// cannot read another database's catalog on the connection it is on, so each
/// database costs a connection of its own; this bound is what keeps a server
/// with dozens of them from being held open all at once. The least recently
/// used is dropped, which costs one reconnection rather than a wrong tree.
pub const MAX_OPEN_DATABASES: usize = 4;

/// How many databases one search reads. Each costs a catalog query on a
/// connection of its own, and at most `MAX_OPEN_DATABASES` stay open.
pub const MAX_SEARCH_DATABASES: usize = 16;

/// One database's catalog connection.
struct Connected {
    database: String,
    client: Client,
    transport: Option<Transport>,
}

type Transport = (
    crate::connections::postgres_wire::Task,
    crate::connections::postgres_wire::Route,
);

async fn close_transport((mut task, route): Transport) {
    let _ = tokio::time::timeout(Duration::from_secs(1), &mut task.0).await;
    drop(task);
    drop(route);
}

impl Connected {
    async fn close(mut self) {
        let transport = self.transport.take();
        drop(self);
        if let Some(transport) = transport {
            close_transport(transport).await;
        }
    }
}

impl Drop for Connected {
    fn drop(&mut self) {
        if let Some(transport) = self.transport.take() {
            // The client drops with this entry. Give the wire task a bounded
            // interval to send Terminate before releasing the tunnel.
            tauri::async_runtime::spawn(close_transport(transport));
        }
    }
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

impl PostgresCatalog {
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
        draft.validate_config()?;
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
        self.open.retain(|open| !open.client.is_closed());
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
            transport: Some((task, route)),
        })
    }
}
