//! Stateless Redshift execution over HTTPS, with the standard query/result limits.
use super::{
    model::{ExecutionSummary, QueryControl, QueryStatus},
    results::{ColumnDescriptor, RowBuilder},
    sql_scan, summary,
};
use crate::{
    aws::data_api::{transient, Client, Column, Field, Statement, Status},
    connections::model::{ConnectionDraft, Engine},
};
use std::{collections::HashSet, time::Duration};
use tokio::time::{sleep, timeout, timeout_at, Instant};

const ROW_LIMIT: &str = "Result truncated at the retained row or memory limit.";
const MAX_STATEMENT_BYTES: usize = 200 * 1024;

pub(super) struct Session {
    draft: ConnectionDraft,
}

impl Session {
    pub(super) async fn connect(
        draft: &ConnectionDraft,
        control: &QueryControl,
    ) -> Result<Self, ExecutionSummary> {
        let state = run(draft, "SELECT 1", Purpose::Probe, Some(control)).await;
        if state.status == QueryStatus::Completed {
            Ok(Self {
                draft: draft.clone(),
            })
        } else {
            Err(state)
        }
    }

    pub(super) async fn execute(&self, sql: &str, control: &QueryControl) -> ExecutionSummary {
        let statement = match prepare(sql) {
            Ok(statement) => statement,
            Err(error) => return summary(QueryStatus::Failed, error, true),
        };
        run(&self.draft, statement, Purpose::Query, Some(control)).await
    }
}

pub(crate) async fn probe(draft: &ConnectionDraft) -> Result<(), String> {
    let result = run(draft, "SELECT 1", Purpose::Probe, None).await;
    if result.status == QueryStatus::Completed {
        Ok(())
    } else {
        Err(result.message)
    }
}

fn prepare(sql: &str) -> Result<&str, &'static str> {
    let statements = sql_scan::split_statements(sql, &Engine::Redshift)
        .map_err(|_| "Redshift Data API could not identify the SQL statement.")?;
    let [statement] = statements.as_slice() else {
        return Err("Redshift Data API runs one statement at a time. Run the current statement or select one statement.");
    };
    if statement.len() > MAX_STATEMENT_BYTES {
        return Err("A Redshift Data API statement can contain up to 200 KiB.");
    }
    let tokens = sql_scan::scan(statement, &Engine::Redshift)
        .map_err(|_| "Redshift Data API could not identify the SQL statement.")?;
    if tokens.first().is_some_and(|token| {
        [
            "BEGIN",
            "START",
            "COMMIT",
            "END",
            "ROLLBACK",
            "ABORT",
            "SAVEPOINT",
            "RELEASE",
        ]
        .iter()
        .any(|word| token.is_word(word))
    }) {
        return Err("Manual transactions require a Redshift database connection.");
    }
    Ok(statement)
}

#[derive(Clone, Copy)]
enum Purpose {
    Probe,
    Query,
}
impl Purpose {
    fn timeout(self, draft: &ConnectionDraft) -> Duration {
        Duration::from_secs(match self {
            Self::Probe => draft.connect_timeout_seconds,
            Self::Query => draft.query_timeout_seconds,
        })
    }
    fn timeout_message(self) -> &'static str {
        match self {
            Self::Probe => "Redshift Data API connection timed out. The cluster or workgroup may still be waking up.",
            Self::Query => "Redshift Data API query timed out.",
        }
    }
}

async fn cancelled(control: Option<&QueryControl>) {
    match control {
        Some(control) => control.cancelled().await,
        None => std::future::pending().await,
    }
}

async fn run(
    draft: &ConnectionDraft,
    sql: &str,
    purpose: Purpose,
    control: Option<&QueryControl>,
) -> ExecutionSummary {
    let reusable = matches!(purpose, Purpose::Query);
    let client = match Client::new(draft) {
        Ok(client) => client,
        Err(error) => return summary(QueryStatus::Failed, &error, reusable),
    };
    run_with_client(client, draft, sql, purpose, control).await
}

async fn run_with_client(
    mut client: Client<'_>,
    draft: &ConnectionDraft,
    sql: &str,
    purpose: Purpose,
    control: Option<&QueryControl>,
) -> ExecutionSummary {
    let reusable = matches!(purpose, Purpose::Query);
    if control.is_some_and(QueryControl::is_cancelled) {
        return summary(
            QueryStatus::Cancelled,
            "Cancelled before execution.",
            reusable,
        );
    }
    let deadline = Instant::now() + purpose.timeout(draft);
    let auth = tokio::select! {
        biased;
        _ = cancelled(control) => return summary(QueryStatus::Cancelled, "Cancelled before execution.", reusable),
        result = timeout_at(deadline, client.authorize()) => result,
    };
    match auth {
        Ok(Ok(())) => {}
        Ok(Err(error)) => return summary(QueryStatus::Failed, &error, reusable),
        Err(_) => return summary(QueryStatus::TimedOut, purpose.timeout_message(), reusable),
    }
    if control.is_some_and(QueryControl::is_cancelled) {
        return summary(
            QueryStatus::Cancelled,
            "Cancelled before execution.",
            reusable,
        );
    }
    // Keep waiting for the submission ID if cancellation races the AWS reply.
    // Dropping the POST on cancellation could leave an untracked statement.
    let token = uuid::Uuid::new_v4().to_string();
    let mut submission = timeout_at(deadline, client.execute(sql, &token)).await;
    if matches!(&submission, Ok(Err(error)) if transient(error)) {
        // Retry only while the operation is still requested. A repeated token
        // lets AWS return the original ID without executing the SQL twice.
        tokio::select! {
            biased;
            _ = cancelled(control) => {}
            _ = sleep(Duration::from_millis(300)) => {
                if !control.is_some_and(QueryControl::is_cancelled) && Instant::now() < deadline {
                    submission = timeout_at(deadline, client.execute(sql, &token)).await;
                }
            }
        }
    }
    let id = match submission {
        Ok(Ok(id)) => id,
        Ok(Err(error)) if transient(&error) || !error.starts_with("AWS API request failed") => {
            return summary(
                QueryStatus::Failed,
                &format!("{error} Submission could not be confirmed."),
                reusable,
            );
        }
        Ok(Err(error)) => return summary(QueryStatus::Failed, &error, reusable),
        Err(_) => {
            return summary(
                QueryStatus::TimedOut,
                &format!(
                    "{} Submission could not be confirmed.",
                    purpose.timeout_message()
                ),
                reusable,
            );
        }
    };
    let done = tokio::select! {
        biased;
        _ = cancelled(control) => {
            return stop(&mut client, &id, QueryStatus::Cancelled, "Query cancelled locally.", reusable).await;
        }
        result = timeout_at(deadline, wait(&mut client, &id)) => result,
    };
    let statement = match done {
        Ok(Ok(statement)) => statement,
        Ok(Err(error)) => {
            return stop(&mut client, &id, QueryStatus::Failed, &error, reusable).await;
        }
        Err(_) => {
            return stop(
                &mut client,
                &id,
                QueryStatus::TimedOut,
                purpose.timeout_message(),
                reusable,
            )
            .await;
        }
    };
    match statement.status {
        Status::Aborted => {
            return summary(
                QueryStatus::Cancelled,
                "Redshift stopped the statement.",
                reusable,
            )
        }
        Status::Failed => {
            let code = statement.error.as_deref().and_then(sqlstate);
            let diagnosis = code.map_or_else(String::new, |code| format!(" (SQLSTATE {code})"));
            return summary(
                QueryStatus::Failed,
                &format!(
                    "Redshift rejected the statement{diagnosis}. Data API statement ID: {id}."
                ),
                reusable,
            );
        }
        Status::Finished => {}
        _ => unreachable!("wait returns a terminal statement"),
    }
    if matches!(purpose, Purpose::Probe) {
        return summary(
            QueryStatus::Completed,
            "Connected using Redshift Data API.",
            true,
        );
    }
    let affected = statement
        .result_rows
        .and_then(|rows| u64::try_from(rows).ok());
    if !statement.has_result_set {
        let mut result = summary(
            QueryStatus::Completed,
            "Redshift statement completed.",
            true,
        );
        if let Some(affected) = affected {
            result.message = format!("Redshift statement completed. Rows affected: {affected}.");
        }
        result.committed = true;
        return result;
    }

    let control = control.expect("query execution has result storage");
    let fetched = tokio::select! {
        biased;
        _ = control.cancelled() => {
            return summary(QueryStatus::Cancelled, "Result retrieval cancelled. The Redshift statement completed.", true);
        }
        result = timeout_at(deadline, fetch(&mut client, &id, control)) => result,
    };
    let mut outcome = match fetched {
        Ok(Ok(true)) => summary(QueryStatus::Completed, "Redshift query completed.", true),
        Ok(Ok(false)) => summary(QueryStatus::Truncated, ROW_LIMIT, true),
        Ok(Err(error)) => summary(QueryStatus::Failed, &error, true),
        Err(_) => summary(
            QueryStatus::TimedOut,
            "Redshift result retrieval timed out. The statement completed.",
            true,
        ),
    };
    outcome.rows_seen = affected.unwrap_or_default();
    outcome.committed = true;
    outcome
}

fn sqlstate(error: &str) -> Option<&str> {
    let (_, tail) = error
        .trim_end()
        .strip_suffix(']')?
        .rsplit_once("[SQL State")?;
    let code = tail.strip_prefix(['=', ':'])?.trim();
    (code.len() == 5
        && code
            .bytes()
            .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit()))
    .then_some(code)
}

async fn wait(client: &mut Client<'_>, id: &str) -> Result<Statement, String> {
    let mut delay = Duration::from_millis(500);
    loop {
        let statement = client.describe(id).await?;
        match statement.status {
            Status::Submitted | Status::Picked | Status::Started => {
                sleep(delay).await;
                delay = (delay + Duration::from_millis(500)).min(Duration::from_secs(3));
            }
            _ => return Ok(statement),
        }
    }
}

async fn stop(
    client: &mut Client<'_>,
    id: &str,
    status: QueryStatus,
    message: &str,
    reusable: bool,
) -> ExecutionSummary {
    let confirmed = timeout(Duration::from_secs(3), client.cancel(id)).await;
    let detail = if matches!(confirmed, Ok(Ok(true))) {
        "Cancellation requested."
    } else {
        "AWS did not confirm the cancellation request."
    };
    summary(
        status,
        &format!("{message} {detail} Data API statement ID: {id}."),
        reusable,
    )
}

async fn fetch(client: &mut Client<'_>, id: &str, control: &QueryControl) -> Result<bool, String> {
    let mut token = None;
    let mut seen = HashSet::new();
    let mut width = None;
    loop {
        let page = client.result(id, token.as_deref()).await?;
        let width = *width.get_or_insert_with(|| {
            let count = page.column_metadata.len();
            if !control.columns(page.column_metadata.into_iter().map(column).collect()) {
                control.limit("Result metadata safety limit reached.");
                return usize::MAX;
            }
            count
        });
        if width == usize::MAX {
            return Ok(false);
        }
        let mut row = RowBuilder::default();
        for record in page.records {
            if record.len() != width {
                return Err(
                    "Redshift Data API returned a row with an unexpected number of columns.".into(),
                );
            }
            row.clear();
            for field in record {
                match field {
                    Field::IsNull(true) => row.null(),
                    Field::IsNull(false) => {
                        return Err("Redshift Data API returned an invalid null value.".into())
                    }
                    Field::StringValue(value) | Field::BlobValue(value) => row.text(&value),
                    Field::LongValue(value) => row.text(&value.to_string()),
                    Field::DoubleValue(value) => row.text(&value.to_string()),
                    Field::BooleanValue(value) => row.text(if value { "true" } else { "false" }),
                }
            }
            if !control.retain_row(&row, None, ROW_LIMIT) {
                return Ok(false);
            }
        }
        token = page.next_token.filter(|token| !token.is_empty());
        let Some(next) = token.as_ref() else {
            return Ok(true);
        };
        if seen.len() >= 1_000 || !seen.insert(next.clone()) {
            return Err("Redshift Data API result pagination could not be completed.".into());
        }
    }
}

fn column(column: Column) -> ColumnDescriptor {
    let native_type = column.type_name.unwrap_or_default();
    let representation = if native_type.eq_ignore_ascii_case("varbyte") {
        "base64"
    } else {
        "text"
    };
    ColumnDescriptor {
        name: column
            .label
            .filter(|label| !label.is_empty())
            .or(column.name)
            .unwrap_or_default(),
        native_type,
        native_type_id: None,
        type_modifier: None,
        nullable: match column.nullable {
            Some(0) => Some(false),
            Some(1) => Some(true),
            _ => None,
        },
        representation: representation.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        aws::data_api::tests::{fixture, fixture_client, fixture_draft},
        queries::SessionManager,
    };

    #[test]
    fn only_one_independent_statement_runs_on_the_data_api_route() {
        assert!(prepare("SELECT ';' AS text; -- comment").is_ok());
        assert!(prepare("SELECT 1; DELETE FROM items").is_err());
        assert!(prepare("/* comment */ START TRANSACTION").is_err());
        assert!(prepare("UNLOAD ('SELECT 1;') TO 's3://reports/' IAM_ROLE default").is_ok());
    }

    #[tokio::test]
    async fn retries_metadata_calls_and_publishes_paginated_viewport_rows() {
        let manager = SessionManager::default();
        let profile = uuid::Uuid::new_v4().to_string();
        let query = uuid::Uuid::new_v4().to_string();
        let (_, control, _) = manager
            .reserve("redshift", &profile, "", &query, "SELECT x")
            .unwrap();
        let drafts = fixture_draft();
        let requests = fixture(vec![
            ("200 OK", r#"{"Id":"b29ca524-236c-438a-909f-8d686aac48f4"}"#),
            ("400 Bad Request", r#"{"__type":"ThrottlingException"}"#),
            ("200 OK", r#"{"Status":"FINISHED","HasResultSet":true,"ResultRows":2}"#),
            ("200 OK", r#"{"ColumnMetadata":[{"name":"count","typeName":"int8"},{"name":"metric","typeName":"float8"}],"Records":[[{"longValue":9223372036854775807},{"doubleValue":"NaN"}]],"NextToken":"more"}"#),
            ("200 OK", r#"{"Records":[[{"longValue":2},{"isNull":true}]]}"#),
        ], async {
            let outcome = run_with_client(fixture_client(&drafts), &drafts, "SELECT x", Purpose::Query, Some(&control)).await;
            assert_eq!(outcome.status, QueryStatus::Completed);
            assert_eq!(outcome.rows_seen, 2);
            let mut store = control.results.lock().unwrap();
            assert_eq!(store.descriptor(&query).unwrap().sets[0].columns[1].name, "metric");
            let page = store.viewport(&query, 0, 0, 2, 0, 2).unwrap();
            assert_eq!(page.rows[0][0].text, "9223372036854775807");
            assert_eq!(page.rows[0][1].text, "NaN");
            assert!(page.rows[1][1].is_null);
        }).await;
        assert_eq!(
            requests
                .iter()
                .filter(|request| request.contains("RedshiftData.DescribeStatement"))
                .count(),
            2
        );
        assert!(requests[4].contains(r#""NextToken":"more""#));
    }
}
