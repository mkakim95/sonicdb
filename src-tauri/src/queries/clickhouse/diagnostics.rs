use super::ClickHouseSession;
use crate::connections::clickhouse_transport::clickhouse_url;
use crate::connections::model::ConnectionDraft;
use crate::queries::model::{ClickHouseAnalysis, ClickHouseMetrics};
use crate::ssh::forward::Forwarder;
use std::sync::Arc;
use std::time::Duration;

const DIAGNOSTIC_LIMIT: usize = 64 * 1024;

/// An independent request path. Cloning the client preserves TLS and SSH
/// routing, while this Arc keeps the tunnel alive after the SQL session closes.
pub(crate) struct DiagnosticTransport {
    client: reqwest::Client,
    _forwarder: Option<Arc<Forwarder>>,
    draft: ConnectionDraft,
    password: String,
}

impl ClickHouseSession {
    pub(crate) fn diagnostic_transport(&self) -> DiagnosticTransport {
        DiagnosticTransport {
            client: self.client.clone(),
            _forwarder: self.forwarder.clone(),
            draft: self.draft.clone(),
            password: self.password.clone(),
        }
    }

    #[cfg(test)]
    pub async fn diagnostics(
        &self,
        query_id: &str,
        sql: &str,
        database: &str,
        started_at_s: u64,
    ) -> ClickHouseAnalysis {
        self.diagnostic_transport()
            .diagnostics(query_id, sql, database, started_at_s)
            .await
    }
}

fn parse_metrics(value: &str) -> Option<ClickHouseMetrics> {
    let [duration_ms, read_rows, read_bytes, memory_bytes] = value
        .trim_end_matches('\n')
        .split('\t')
        .collect::<Vec<_>>()
        .try_into()
        .ok()?;
    for count in [duration_ms, read_rows, read_bytes, memory_bytes] {
        count.parse::<u64>().ok()?;
    }
    Some(ClickHouseMetrics {
        duration_ms: duration_ms.into(),
        read_rows: read_rows.into(),
        read_bytes: read_bytes.into(),
        memory_bytes: memory_bytes.into(),
    })
}

fn explainable(sql: &str) -> bool {
    let mut sql = sql.trim_start();
    loop {
        if let Some(rest) = sql.strip_prefix("--") {
            sql = rest
                .split_once('\n')
                .map_or("", |(_, tail)| tail)
                .trim_start();
        } else if let Some(rest) = sql.strip_prefix("/*") {
            sql = rest
                .split_once("*/")
                .map_or("", |(_, tail)| tail)
                .trim_start();
        } else {
            break;
        }
    }
    let first = sql
        .split(|c: char| !c.is_ascii_alphabetic())
        .next()
        .unwrap_or("");
    first.eq_ignore_ascii_case("select") || first.eq_ignore_ascii_case("with")
}

impl DiagnosticTransport {
    async fn diagnostic_request(&self, sql: &str, database: &str) -> Result<String, ()> {
        let request = async {
            let id = uuid::Uuid::new_v4().to_string();
            let mut url = clickhouse_url(&self.draft, database, &id).map_err(|_| ())?;
            url.query_pairs_mut()
                .append_pair("readonly", "1")
                .append_pair("default_format", "TabSeparatedRaw")
                .append_pair("wait_end_of_query", "1")
                .append_pair("max_execution_time", "5")
                .append_pair("max_result_rows", "300")
                .append_pair("max_result_bytes", &DIAGNOSTIC_LIMIT.to_string())
                .append_pair("result_overflow_mode", "throw");
            let mut response = self
                .client
                .post(url)
                .header("X-ClickHouse-User", &self.draft.username)
                .header("X-ClickHouse-Key", &self.password)
                .body(sql.to_owned())
                .send()
                .await
                .map_err(|_| ())?;
            if !response.status().is_success()
                || response
                    .headers()
                    .get("X-ClickHouse-Exception-Code")
                    .and_then(|value| value.to_str().ok())
                    .is_some_and(|value| value != "0")
                || response
                    .headers()
                    .get("X-ClickHouse-Query-Id")
                    .and_then(|value| value.to_str().ok())
                    != Some(id.as_str())
            {
                return Err(());
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
                if bytes.len().saturating_add(chunk.len()) > DIAGNOSTIC_LIMIT {
                    return Err(());
                }
                bytes.extend_from_slice(&chunk);
            }
            String::from_utf8(bytes).map_err(|_| ())
        };
        tokio::time::timeout(Duration::from_secs(6), request)
            .await
            .map_err(|_| ())?
    }

    pub async fn diagnostics(
        &self,
        query_id: &str,
        sql: &str,
        database: &str,
        started_at_s: u64,
    ) -> ClickHouseAnalysis {
        let from = started_at_s.saturating_sub(1_000);
        let until = started_at_s.saturating_add(self.draft.query_timeout_seconds as u64 + 1_000);
        let metrics_sql = format!(
            "SELECT concat(toString(query_duration_ms), '\\t', toString(read_rows), '\\t', toString(read_bytes), '\\t', toString(memory_usage)) FROM system.query_log WHERE query_id = '{query_id}' AND type = 'QueryFinish' AND event_date >= toDate(toDateTime({from})) AND event_date <= toDate(toDateTime({until})) AND event_time >= toDateTime({from}) AND event_time <= toDateTime({until}) ORDER BY event_time_microseconds DESC LIMIT 1"
        );
        let metrics_result = self.diagnostic_request(&metrics_sql, database).await;
        let metrics = metrics_result
            .as_ref()
            .ok()
            .and_then(|text| parse_metrics(text));
        let metrics_pending = matches!(&metrics_result, Ok(text) if text.trim().is_empty());
        let metrics_note = if metrics.is_some() {
            None
        } else if metrics_result.is_err() {
            Some("Metrics unavailable. Access to system.query_log may be restricted.".into())
        } else if metrics_pending {
            Some("Metrics are not in system.query_log yet. ClickHouse may flush logs later, or query logging may be disabled.".into())
        } else {
            Some("ClickHouse returned metrics this version of SonicDB could not read.".into())
        };
        let (plan, plan_note) = if explainable(sql) {
            match self
                .diagnostic_request(&format!("EXPLAIN indexes = 1 {sql}"), database)
                .await
            {
                Ok(text) if !text.trim().is_empty() => (Some(text.trim_end().into()), None),
                _ => (
                    None,
                    Some("EXPLAIN is unavailable for this query or connection.".into()),
                ),
            }
        } else {
            (
                None,
                Some("EXPLAIN is available for SELECT queries.".into()),
            )
        };
        ClickHouseAnalysis {
            metrics,
            metrics_pending,
            metrics_note,
            plan,
            plan_note,
        }
    }
}
