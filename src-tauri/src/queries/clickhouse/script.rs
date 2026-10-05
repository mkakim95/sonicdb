use super::{summary, ClickHouseSession};
use crate::connections::model::Engine;
use crate::queries::{model::*, sql_scan::split_statements};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

impl ClickHouseSession {
    pub async fn execute(
        &mut self,
        sql: &str,
        query_id: &str,
        control: Arc<QueryControl>,
    ) -> ExecutionSummary {
        let statements =
            match split_statements(sql, &Engine::ClickHouse) {
                Ok(statements) => statements,
                Err(()) => return summary(
                    QueryStatus::Failed,
                    "Could not split the ClickHouse script. Check for unclosed quotes or comments.",
                    self.established,
                ),
            };
        let budget = Duration::from_secs(self.draft.query_timeout_seconds);
        if statements.len() <= 1 {
            let statement = statements.first().copied().unwrap_or(sql);
            return self
                .execute_statement(statement, query_id, control, budget)
                .await;
        }
        if let Err(outcome) = self.establish(&control).await {
            return outcome;
        }
        // History records where the submission began; USE can move later statements.
        let ran_in = self.database.clone();
        let started = Instant::now();
        let mut rows = 0;
        let mut result = summary(QueryStatus::Completed, "Script completed.", true);
        control.messages.lock().unwrap().push(QueryMessage {
            kind: MessageKind::Notice,
            text: "ClickHouse scripts run sequentially without a transaction. Execution stops on error, cancellation or result limits; completed statements remain applied.".into(),
            sql_state: None, position: None, truncated: false,
        });
        for (index, statement) in statements.iter().enumerate() {
            let remaining = budget.saturating_sub(started.elapsed());
            let before = control
                .results
                .lock()
                .unwrap()
                .descriptor(&control.result_id)
                .map_or(0, |d| d.sets.len());
            if before >= crate::queries::results::MAX_SETS {
                control.limit("Result metadata safety limit reached.");
                control.stop_at_limit();
            }
            if control.is_cancelled() {
                result = summary(
                    QueryStatus::Cancelled,
                    "Cancelled before the next statement.",
                    true,
                );
            } else if control.is_limited() {
                result = summary(
                    QueryStatus::Truncated,
                    "Result retention limit reached.",
                    true,
                );
            } else if remaining.is_zero() {
                result = summary(
                    QueryStatus::TimedOut,
                    "Script timeout reached before the next statement.",
                    true,
                );
            } else {
                // Keep the original id for single-query compatibility; suffix later
                // statements so log entries and cancellation identify one request.
                let id = if index == 0 {
                    query_id.to_owned()
                } else {
                    format!("{query_id}-{}", index + 1)
                };
                result = self
                    .execute_statement(statement, &id, control.clone(), remaining)
                    .await;
                rows += result.rows_seen;
                if result.status == QueryStatus::Completed {
                    let after = control
                        .results
                        .lock()
                        .unwrap()
                        .descriptor(&control.result_id)
                        .map_or(0, |d| d.sets.len());
                    // Commands without rows still occupy a result slot, so the UI
                    // can associate every following result with the right statement.
                    if after == before && !control.columns(Vec::new()) {
                        control.limit("Result metadata safety limit reached.");
                        control.stop_at_limit();
                        result.status = QueryStatus::Truncated;
                        result.message = "Result metadata safety limit reached.".into();
                    }
                }
            }
            let completed = result.status == QueryStatus::Completed;
            let message = format!(
                "Statement {} of {}: {}",
                index + 1,
                statements.len(),
                result.message
            );
            control.messages.lock().unwrap().push(QueryMessage {
                kind: if completed {
                    MessageKind::Command
                } else {
                    MessageKind::Error
                },
                text: message.clone(),
                sql_state: None,
                position: None,
                truncated: false,
            });
            if !completed {
                result.message = format!(
                    "{message} Script stopped; previous successful statements remain applied."
                );
                break;
            }
        }
        self.ran_in = ran_in;
        result.rows_seen = rows;
        if result.status == QueryStatus::Completed {
            result.message = format!("Script completed: {} statements.", statements.len());
        }
        result
    }
}
