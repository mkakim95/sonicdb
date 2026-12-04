use super::{
    drain_tagged_exception, exception_tag, replace_params, summary_result_rows, ClickHouseSession,
    ExceptionScanner, Reply,
};
use crate::connections::clickhouse_transport::RequestAuth;
use crate::queries::full_export::StreamSink;

impl ClickHouseSession {
    /// A one-shot, read-only request avoids the result store and the editor's
    /// stateful session. The chosen database is sent explicitly because no
    /// `USE` request is made on this separate connection.
    pub(crate) async fn export_csv<S: StreamSink + ?Sized>(
        &self,
        sql: &str,
        query_id: &str,
        sink: &mut S,
    ) -> Result<u64, String> {
        let expected_format = if sink.needs_types() {
            "TabSeparatedWithNamesAndTypes"
        } else {
            "CSVWithNames"
        };
        let mut tagged = false;
        let probe_id = uuid::Uuid::new_v4().to_string();
        let probe_ok = self
            .request_data(
                "SELECT 1",
                &probe_id,
                false,
                false,
                Reply::Probe(&mut tagged),
            )
            .await
            .is_ok();
        let wait = if probe_ok && tagged { "0" } else { "1" };
        let mut url = self.url(query_id, false, false)?;
        replace_params(
            &mut url,
            &[
                ("default_format", expected_format),
                ("wait_end_of_query", wait),
                ("max_result_rows", "0"),
                ("max_result_bytes", "0"),
                ("readonly", "1"),
            ],
        );
        url.query_pairs_mut()
            .append_pair("database", &self.draft.database);
        let mut response = self
            .client
            .post(url)
            .sonicdb_auth(&self.draft, &self.password)
            .body(sql.to_owned())
            .send()
            .await
            .map_err(|error| self.transport_error(error))?;
        self.verify_response(&mut response, query_id)
            .await
            .map_err(|error| error.message)?;
        let format = response
            .headers()
            .get("X-ClickHouse-Format")
            .and_then(|value| value.to_str().ok());
        if format != Some(expected_format) {
            return Err(format!(
                "ClickHouse did not return {expected_format}. Remove an explicit FORMAT clause."
            ));
        }
        let reported = summary_result_rows(&response);
        let mut scanner = match (exception_tag(&response), wait) {
            (Some(tag), _) => Some(ExceptionScanner::new(tag)),
            (None, "1") => None,
            (None, _) => {
                return Err("ClickHouse did not provide a verified streaming exception tag.".into())
            }
        };
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| self.transport_error(error))?
        {
            if let Some(scanner) = scanner.as_mut() {
                let safe = match scanner.feed(&chunk) {
                    Ok(safe) => safe,
                    Err(_) => {
                        return Err(drain_tagged_exception(&mut response, scanner).await.message)
                    }
                };
                sink.send_chunk(&safe).await.map_err(write_error)?;
            } else {
                sink.send_chunk(&chunk).await.map_err(write_error)?;
            }
        }
        if let Some(scanner) = &scanner {
            sink.send_chunk(&scanner.tail).await.map_err(write_error)?;
        }
        let rows = sink.row_count().await?;
        if let Some(expected) = reported {
            if wait == "1" && rows != expected {
                return Err("ClickHouse returned a different row count than it reported. The export was discarded.".into());
            }
        }
        Ok(rows)
    }

    pub(crate) async fn cancel_export(&self, query_id: &str) {
        let _ = self.kill(query_id).await;
    }
}

fn write_error(error: std::io::Error) -> String {
    format!("Could not write export: {error}")
}
