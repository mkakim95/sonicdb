use super::{catalog_error, query, PostgresCatalog, QUERY_TIMEOUT};
use crate::{
    connections::model::Engine,
    metadata::{
        monitor::{ActiveQuery, SessionIdentity, TerminationOutcome},
        redshift,
    },
};

impl PostgresCatalog {
    /// The monitor uses its own catalog connection, so it can inspect a busy
    /// editor tab without waiting for that tab's connection to become idle.
    pub(in crate::metadata) async fn active_queries(&mut self) -> Result<Vec<ActiveQuery>, String> {
        if self.draft.engine == Engine::Redshift {
            return redshift::active_queries(self.client(None).await?).await;
        }
        const SQL: &str = "SELECT pid, query_start::text, \
COALESCE(usename::text,''), COALESCE(datname::text,''), \
GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (pg_catalog.clock_timestamp() - query_start)) * 1000)::bigint), \
COALESCE(application_name,''), COALESCE(client_addr::text,''), \
COALESCE(pg_catalog.left(query,4096),''), COALESCE(client_port,0) \
FROM pg_catalog.pg_stat_activity \
WHERE state = 'active' AND backend_type = 'client backend' \
AND query_start IS NOT NULL AND pid <> pg_catalog.pg_backend_pid() \
ORDER BY query_start LIMIT 200";
        let rows = query(self.client(None).await?, SQL, &[]).await?;
        Ok(rows
            .into_iter()
            .map(|row| ActiveQuery {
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

    pub(in crate::metadata) async fn cancel_active_query(
        &mut self,
        id: &str,
        started_at: &str,
        user: &str,
    ) -> Result<bool, String> {
        if self.draft.engine == Engine::Redshift {
            return redshift::cancel(self.client(None).await?, id, started_at, user).await;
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
        .map_err(|_| "Canceling the PostgreSQL query timed out.")?
        .map_err(|error| {
            if error.code().is_some_and(|code| code.code() == "42501") {
                "This account cannot cancel that PostgreSQL query.".to_string()
            } else {
                catalog_error(error)
            }
        })?;
        Ok(row.map(|row| row.get(0)).unwrap_or(false))
    }

    /// Ends one session, unless it is no longer the session that was listed.
    pub(in crate::metadata) async fn terminate_session(
        &mut self,
        session: &SessionIdentity,
    ) -> Result<TerminationOutcome, String> {
        let pid = session
            .pid
            .parse::<i32>()
            .ok()
            .filter(|pid| *pid > 0)
            .ok_or("Invalid PostgreSQL process ID.")?;
        // A finished transaction has released its locks. Ending a session that
        // has moved on to other work would only destroy that work.
        const SQL: &str = "SELECT pg_catalog.pg_terminate_backend(pid) \
FROM pg_catalog.pg_stat_activity \
WHERE pid = $1 AND usename::text = $2 AND backend_start::text = $3 \
AND xact_start::text IS NOT DISTINCT FROM $4 \
AND backend_type = 'client backend' AND pid <> pg_catalog.pg_backend_pid()";
        let row = tokio::time::timeout(
            QUERY_TIMEOUT,
            self.client(None).await?.query_opt(
                SQL,
                &[
                    &pid,
                    &session.user,
                    &session.backend_started_at,
                    &session.transaction_started_at,
                ],
            ),
        )
        .await
        .map_err(|_| "Terminating the PostgreSQL session timed out.")?;
        match row {
            Ok(Some(row)) if row.get(0) => Ok(TerminationOutcome::Requested),
            Ok(_) => Ok(TerminationOutcome::SessionChanged),
            Err(error) if error.code().is_some_and(|code| code.code() == "42501") => {
                Ok(TerminationOutcome::NotPermitted)
            }
            Err(error) => Err(catalog_error(error)),
        }
    }
}
