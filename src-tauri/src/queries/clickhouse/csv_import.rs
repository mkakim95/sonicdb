use super::{ClickHouseSession, Reply, RequestAuth};
use crate::metadata::clickhouse::ClickHouseCatalog;
use crate::queries::csv_import::ClickHouseCsv;
use crate::queries::csv_import_job::{CsvImportStage, ImportJob};
use futures_util::stream;
use std::sync::Arc;
use std::{io, time::Duration};
use tokio::io::AsyncReadExt;

const IMPORT_UNCERTAIN: &str =
    "Some rows may already have been inserted. Check the table before importing again.";

impl ClickHouseSession {
    pub(in crate::queries) async fn import_csv(
        &self,
        csv: ClickHouseCsv,
        database: &str,
        relation: &str,
        job: &Arc<ImportJob>,
    ) -> Result<u64, String> {
        let catalog = ClickHouseCatalog::from_transport(
            &self.draft,
            &self.password,
            self.client.clone(),
            self.forwarder.clone(),
        );
        let info = job
            .until_cancelled(catalog.relation_info(database, relation))
            .await?;
        if info.view {
            return Err("CSV import requires a ClickHouse table.".into());
        }
        let mut has_tuple = false;
        for mapped in &csv.columns {
            let name = &mapped.name;
            let Some(column) = info.columns.iter().find(|column| {
                column.name == *name && !column.generated && !column.identity_always
            }) else {
                return Err(format!("Column {name} is not writable in this table."));
            };
            if column.not_null {
                if let Some(row) = mapped.first_null_row {
                    return Err(format!(
                        "CSV data row {row} has NULL for column {name}, which requires a value."
                    ));
                }
            }
            has_tuple |= column.data_type.starts_with("Tuple(");
        }
        if csv.rows == 0 {
            return Ok(0);
        }

        let ClickHouseCsv {
            file, length, rows, ..
        } = csv;
        let query_id = uuid::Uuid::new_v4().to_string();
        let mut url = self.request_url(&query_id, false, false, &Reply::Empty)?;
        {
            let mut settings = url.query_pairs_mut();
            settings
                .append_pair("database", database)
                .append_pair("async_insert", "0")
                .append_pair("insert_distributed_sync", "1")
                .append_pair("input_format_allow_errors_num", "0")
                .append_pair("input_format_allow_errors_ratio", "0")
                .append_pair("input_format_with_names_use_header", "1")
                .append_pair("input_format_skip_unknown_fields", "0")
                .append_pair("input_format_csv_skip_first_lines", "0")
                .append_pair("input_format_csv_empty_as_default", "0")
                .append_pair("input_format_csv_use_default_on_bad_values", "0")
                .append_pair("input_format_null_as_default", "0")
                .append_pair("format_csv_delimiter", ",")
                .append_pair("format_csv_allow_double_quotes", "1")
                .append_pair("format_csv_null_representation", "\\N");
            // Mapping treats a Tuple as one destination field.
            if has_tuple {
                settings.append_pair(
                    "input_format_csv_deserialize_separate_columns_into_tuple",
                    "0",
                );
            }
        }
        job.stage(CsvImportStage::Uploading)?;
        let chunks = stream::try_unfold(
            (tokio::fs::File::from_std(file), job.clone()),
            |(mut file, job)| async move {
                let mut chunk = vec![0; 64 * 1024];
                let length = file.read(&mut chunk).await?;
                if length == 0 {
                    return Ok::<_, io::Error>(None);
                }
                chunk.truncate(length);
                job.uploaded(length);
                Ok(Some((chunk, (file, job))))
            },
        );
        let request = self
            .client
            .post(url)
            .sonicdb_auth(&self.draft, &self.password)
            .header(reqwest::header::CONTENT_LENGTH, length)
            .body(reqwest::Body::wrap_stream(chunks));
        let upload = async {
            let mut response = request
                .send()
                .await
                .map_err(|error| self.transport_error(error))?;
            let status = response.status();
            if let Err(error) = self.verify_response(&mut response, &query_id).await {
                return Err(match error.code {
                    Some(code) => format!("ClickHouse rejected the import (code {code})."),
                    None if !status.is_success() => {
                        format!("ClickHouse rejected the import (HTTP {}).", status.as_u16())
                    }
                    None => error.message,
                });
            }
            if response
                .headers()
                .get("X-ClickHouse-Exception-Code")
                .is_some_and(|value| value != "0")
            {
                return Err("ClickHouse returned an invalid import response.".into());
            }
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|error| self.transport_error(error))?
            {
                if !chunk.is_empty() {
                    return Err("ClickHouse returned unexpected data after the import.".into());
                }
            }
            Ok(rows)
        };
        let timed = tokio::time::timeout(
            Duration::from_secs(
                self.draft.connect_timeout_seconds + self.draft.query_timeout_seconds,
            ),
            upload,
        );
        tokio::select! {
            biased;
            _ = job.cancelled() => {
                Err(if self.kill(&query_id).await.is_ok() {
                    "CSV import cancelled.".to_string()
                } else {
                    "The upload stopped, but ClickHouse did not confirm cancellation.".to_string()
                })
            }
            result = timed => result.unwrap_or_else(|_| Err("The ClickHouse import timed out.".into())),
        }
        .map_err(|error| format!("{error} {IMPORT_UNCERTAIN}"))
    }
}
