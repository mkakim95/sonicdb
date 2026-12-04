//! CSV preview and import. The file digest links each import to its preview.
use super::csv_import_job::{CsvImportProgress, CsvImportStage, CsvImportState, ImportJob};
use crate::connections;
use crate::connections::model::{validate_id, Engine};
use crate::metadata::model::NodeId;
use crate::metadata::objects::quote_identifier;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, Ordering};
use std::{
    collections::HashSet,
    fs::File,
    io::{self, BufRead, BufReader, BufWriter, Read, Seek, Write},
    path::Path,
};
use tauri::Manager;

const SAMPLE_ROWS: usize = 10;
const MAX_COLUMNS: usize = 1024;
const MAX_RECORD_BYTES: usize = 1024 * 1024;
const CSV_BUFFER_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum CsvDelimiter {
    #[default]
    Comma,
    Semicolon,
    Tab,
    Pipe,
}
impl CsvDelimiter {
    fn byte(self) -> u8 {
        match self {
            Self::Comma => b',',
            Self::Semicolon => b';',
            Self::Tab => b'\t',
            Self::Pipe => b'|',
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CsvOptions {
    delimiter: CsvDelimiter,
    has_header: bool,
    null_token: Option<String>,
}
impl Default for CsvOptions {
    fn default() -> Self {
        Self {
            delimiter: CsvDelimiter::Comma,
            has_header: true,
            null_token: Some("\\N".into()),
        }
    }
}

struct Field<'a> {
    text: &'a str,
    quoted: bool,
}

impl Field<'_> {
    fn is_null(&self, options: &CsvOptions) -> bool {
        !self.quoted && options.null_token.as_deref() == Some(self.text)
    }
}

struct FieldEnd {
    offset: usize,
    quoted: bool,
}

struct Record<'a> {
    text: &'a str,
    fields: &'a [FieldEnd],
    line: u64,
}

impl Record<'_> {
    fn fields(&self) -> impl Iterator<Item = Field<'_>> {
        let mut start = 0;
        self.fields.iter().map(move |field| {
            let text = &self.text[start..field.offset];
            start = field.offset;
            Field {
                text,
                quoted: field.quoted,
            }
        })
    }
}

#[derive(Clone, Copy)]
enum State {
    Start,
    Unquoted,
    Quoted,
    AfterQuote,
}

struct CsvReader<R: Read> {
    input: BufReader<R>,
    delimiter: u8,
    at_start: bool,
    repeat_record: bool,
    raw: Vec<u8>,
    fields: Vec<FieldEnd>,
    record_line: u64,
    line: u64,
    skip_lf: bool,
}
impl<R: Read> CsvReader<R> {
    fn new(input: R, options: &CsvOptions) -> Self {
        Self {
            input: BufReader::with_capacity(CSV_BUFFER_BYTES, input),
            delimiter: options.delimiter.byte(),
            at_start: true,
            repeat_record: false,
            raw: Vec::new(),
            fields: Vec::new(),
            record_line: 1,
            line: 1,
            skip_lf: false,
        }
    }

    fn skip_bom(&mut self) -> Result<(), String> {
        for byte in [0xef, 0xbb, 0xbf] {
            let buffer = self.input.fill_buf().map_err(csv_read_error)?;
            if buffer.first() != Some(&byte) {
                // A partial BOM match is ordinary field data.
                return Ok(());
            }
            self.raw.push(byte);
            self.input.consume(1);
        }
        self.raw.clear();
        Ok(())
    }

    fn headers(&mut self, has_header: bool) -> Result<Vec<String>, String> {
        let first = self.record()?.ok_or("The CSV file is empty.")?;
        let width = first.fields.len();
        if has_header {
            Ok(first.fields().map(|field| field.text.to_owned()).collect())
        } else {
            self.repeat_record = true;
            Ok((1..=width).map(|i| format!("Column {i}")).collect())
        }
    }

    fn record(&mut self) -> Result<Option<Record<'_>>, String> {
        if !std::mem::take(&mut self.repeat_record) && !self.read_record()? {
            return Ok(None);
        }
        let line = self.record_line;
        let invalid_utf8 = || format!("CSV record starting on line {line} is not UTF-8.");
        let text = std::str::from_utf8(&self.raw).map_err(|_| invalid_utf8())?;
        // Removing a delimiter must not join incomplete UTF-8 sequences from two fields.
        if self
            .fields
            .iter()
            .any(|field| !text.is_char_boundary(field.offset))
        {
            return Err(invalid_utf8());
        }
        Ok(Some(Record {
            text,
            fields: &self.fields,
            line,
        }))
    }

    fn read_record(&mut self) -> Result<bool, String> {
        self.fields.clear();
        self.raw.clear();
        let line = self.line;
        self.record_line = line;
        if std::mem::take(&mut self.at_start) {
            self.skip_bom()?;
        }
        let mut size = self.raw.len();
        let mut state = if size == 0 {
            State::Start
        } else {
            State::Unquoted
        };
        let mut previous_cr = false;
        loop {
            let buffer = self.input.fill_buf().map_err(csv_read_error)?;
            if buffer.is_empty() {
                if size == 0 {
                    return Ok(false);
                }
                if matches!(state, State::Quoted) {
                    return Err(format!(
                        "CSV record starting on line {line} has an unclosed quote."
                    ));
                }
                push_field(&mut self.fields, self.raw.len(), state, line)?;
                return Ok(true);
            }
            let mut remaining = buffer;
            if std::mem::take(&mut self.skip_lf) && remaining.starts_with(b"\n") {
                remaining = &remaining[1..];
            }
            let mut complete = false;
            while !remaining.is_empty() {
                let delimiter = self.delimiter;
                let content_len = match state {
                    State::Start | State::Unquoted => remaining.iter().position(|&byte| {
                        byte == delimiter || matches!(byte, b'"' | b'\r' | b'\n')
                    }),
                    State::Quoted => remaining
                        .iter()
                        .position(|&byte| matches!(byte, b'"' | b'\r' | b'\n')),
                    State::AfterQuote => Some(0),
                }
                .unwrap_or(remaining.len());
                let (content, rest) = remaining.split_at(content_len);
                size += content_len + usize::from(!rest.is_empty());
                if size > MAX_RECORD_BYTES {
                    return Err(format!("CSV record starting on line {line} exceeds 1 MiB."));
                }
                if !content.is_empty() {
                    self.raw.extend_from_slice(content);
                    previous_cr = false;
                    if matches!(state, State::Start) {
                        state = State::Unquoted;
                    }
                }
                let Some((&byte, rest)) = rest.split_first() else {
                    remaining = rest;
                    break;
                };
                remaining = rest;
                match (state, byte) {
                    (State::Start, b'"') => state = State::Quoted,
                    (State::Unquoted, b'"') => {
                        return Err(format!("CSV record starting on line {line} has a quote inside an unquoted field."));
                    }
                    (State::Quoted, b'"') => state = State::AfterQuote,
                    (State::AfterQuote, b'"') => {
                        self.raw.push(b'"');
                        state = State::Quoted;
                    }
                    (State::Quoted, _) => self.raw.push(byte),
                    (_, byte) if byte == delimiter => {
                        push_field(&mut self.fields, self.raw.len(), state, line)?;
                        state = State::Start;
                    }
                    (_, b'\r' | b'\n') => {
                        push_field(&mut self.fields, self.raw.len(), state, line)?;
                        self.line += 1;
                        self.skip_lf = byte == b'\r';
                        complete = true;
                        break;
                    }
                    _ => {
                        return Err(format!(
                            "CSV record starting on line {line} has text after a closing quote."
                        ));
                    }
                }
                if byte == b'\r' || (byte == b'\n' && !previous_cr) {
                    self.line += 1;
                }
                previous_cr = byte == b'\r';
            }
            let consumed = buffer.len() - remaining.len();
            self.input.consume(consumed);
            if complete {
                return Ok(true);
            }
        }
    }
}

fn csv_read_error(_: io::Error) -> String {
    "Could not read the CSV file.".into()
}

fn push_field(
    fields: &mut Vec<FieldEnd>,
    offset: usize,
    state: State,
    line: u64,
) -> Result<(), String> {
    if fields.len() == MAX_COLUMNS {
        return Err(format!(
            "CSV record starting on line {line} has too many columns."
        ));
    }
    fields.push(FieldEnd {
        offset,
        quoted: matches!(state, State::AfterQuote),
    });
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CsvPreview {
    status: CsvPreviewStatus,
    fingerprint: String,
    headers: Vec<String>,
    sample: Vec<Vec<Option<String>>>,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    rows: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum CsvPreviewStatus {
    Selected,
}

#[cfg(test)]
pub(super) fn fingerprint(path: &Path) -> Result<String, String> {
    let mut input = File::open(path).map_err(|_| "Could not open the CSV file.".to_string())?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 65536];
    loop {
        let read = input
            .read(&mut buffer)
            .map_err(|_| "Could not read the CSV file.".to_string())?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hash.finalize()))
}
fn inspect(
    path: &Path,
    options: &CsvOptions,
    cancelled: &AtomicBool,
) -> Result<CsvPreview, String> {
    let input = File::open(path).map_err(|_| "Could not open the CSV file.".to_string())?;
    let mut hash = Sha256::new();
    let mut reader = CsvReader::new(
        HashingReader {
            input,
            hash: &mut hash,
        },
        options,
    );
    let headers = reader.headers(options.has_header)?;
    let width = headers.len();
    let mut rows = 0;
    let mut sample = Vec::new();
    while let Some(record) = reader.record()? {
        if cancelled.load(Ordering::Relaxed) {
            return Err("CSV preview cancelled.".into());
        }
        rows += 1;
        if record.fields.len() != width {
            return Err(format!(
                "CSV data row {rows} (file line {}) has {} columns; the header has {width}.",
                record.line,
                record.fields.len()
            ));
        }
        if sample.len() < SAMPLE_ROWS {
            sample.push(
                record
                    .fields()
                    .map(|field| {
                        if field.is_null(options) {
                            None
                        } else {
                            Some(field.text.to_owned())
                        }
                    })
                    .collect(),
            );
        }
    }
    Ok(CsvPreview {
        status: CsvPreviewStatus::Selected,
        fingerprint: format!("{:x}", hash.finalize()),
        headers,
        sample,
        rows,
    })
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CsvSource {
    id: String,
    name: String,
}

#[tauri::command]
pub async fn prepare_csv_import(app: tauri::AppHandle) -> Result<Option<CsvSource>, String> {
    let Some(path) = crate::sql_files::choose_open_path(&app).await? else {
        return Ok(None);
    };
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let id = app.state::<CsvImportState>().insert(path);
    Ok(Some(CsvSource { id, name }))
}

#[tauri::command]
pub async fn preview_csv_import(
    app: tauri::AppHandle,
    source_id: String,
    options: CsvOptions,
) -> Result<CsvPreview, String> {
    let source = app.state::<CsvImportState>().get(&source_id)?;
    let cancelled = source.preview()?;
    tauri::async_runtime::spawn_blocking(move || inspect(&source.path, &options, &cancelled))
        .await
        .map_err(|_| "Could not inspect the CSV file.".to_string())?
}

#[tauri::command]
pub fn release_csv_import(app: tauri::AppHandle, source_id: String) {
    app.state::<CsvImportState>().release(&source_id);
}

#[tauri::command]
pub fn cancel_csv_import(
    app: tauri::AppHandle,
    source_id: String,
    attempt: u32,
) -> Result<bool, String> {
    Ok(app
        .state::<CsvImportState>()
        .get(&source_id)?
        .cancel(attempt))
}

#[tauri::command]
pub fn csv_import_progress(
    app: tauri::AppHandle,
    source_id: String,
    attempt: u32,
) -> Result<Option<CsvImportProgress>, String> {
    Ok(app
        .state::<CsvImportState>()
        .get(&source_id)?
        .progress(attempt))
}

pub(super) fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}
fn write_mapped_csv(
    out: &mut Vec<u8>,
    record: &Record<'_>,
    mapping: &[Option<String>],
    options: &CsvOptions,
    mut note_null: impl FnMut(usize),
) {
    out.clear();
    for (index, (field, column)) in record.fields().zip(mapping).enumerate() {
        if column.is_none() {
            continue;
        }
        if !out.is_empty() {
            out.push(b',');
        }
        if field.is_null(options) {
            note_null(index);
            out.extend_from_slice(b"\\N");
        } else {
            write_quoted_field(out, field.text);
        }
    }
    out.push(b'\n');
}

fn write_quoted_field(out: &mut Vec<u8>, text: &str) {
    out.push(b'"');
    let mut start = 0;
    for (quote, _) in text.match_indices('"') {
        out.extend_from_slice(&text.as_bytes()[start..=quote]);
        out.push(b'"');
        start = quote + 1;
    }
    out.extend_from_slice(&text.as_bytes()[start..]);
    out.push(b'"');
}

pub(super) struct StagedPostgresCsv {
    pub file: File,
    pub rows: u64,
}

// Verify the source fingerprint while staging mapped bytes. Upload only from
// the private spool so a source edit cannot affect COPY after validation.
pub(super) fn stage_postgres_csv(
    path: &Path,
    expected_fingerprint: Option<&str>,
    mapping: &[Option<String>],
    options: &CsvOptions,
    job: &ImportJob,
) -> Result<StagedPostgresCsv, String> {
    let canonical = path
        .canonicalize()
        .map_err(|_| "The CSV file is no longer available.")?;
    let input = File::open(&canonical).map_err(|_| "The CSV file is no longer available.")?;
    let mut hash = Sha256::new();
    let mut reader = CsvReader::new(
        HashingReader {
            input,
            hash: &mut hash,
        },
        options,
    );
    let headers = reader.headers(options.has_header)?;
    if headers.len() != mapping.len() {
        return Err("The CSV header changed after preview. Choose the file again.".into());
    }
    let staging_error = |_| "Could not stage the CSV file for PostgreSQL import.";
    let mut file = tempfile::tempfile().map_err(staging_error)?;
    let mut output = BufWriter::with_capacity(CSV_BUFFER_BYTES, &mut file);
    let mut mapped_row = Vec::new();
    let mut rows = 0u64;
    while let Some(record) = reader.record()? {
        job.check()?;
        rows += 1;
        job.row(rows);
        if record.fields.len() != mapping.len() {
            return Err(format!(
                "CSV data row {rows} (file line {}) has {} columns; expected {}.",
                record.line,
                record.fields.len(),
                mapping.len()
            ));
        }
        write_mapped_csv(&mut mapped_row, &record, mapping, options, |_| {});
        output.write_all(&mapped_row).map_err(staging_error)?;
    }
    if let Some(expected) = expected_fingerprint {
        if format!("{:x}", hash.finalize()) != expected {
            return Err("The CSV file changed after preview. Choose it again.".into());
        }
    }
    output.flush().map_err(staging_error)?;
    drop(output);
    file.rewind().map_err(staging_error)?;
    Ok(StagedPostgresCsv { file, rows })
}

pub(super) struct ClickHouseCsv {
    pub file: File,
    pub length: u64,
    pub rows: u64,
    pub columns: Vec<ClickHouseCsvColumn>,
}

pub(super) struct ClickHouseCsvColumn {
    pub name: String,
    pub first_null_row: Option<u64>,
}

struct HashingReader<'a> {
    input: File,
    hash: &'a mut Sha256,
}

impl Read for HashingReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let length = self.input.read(buffer)?;
        self.hash.update(&buffer[..length]);
        Ok(length)
    }
}

// ClickHouse can persist a partial INSERT. Verify the source fingerprint and
// collect mapped NULL positions before uploading any bytes from the private spool.
pub(super) fn stage_clickhouse_csv(
    path: &Path,
    fingerprint: &str,
    database: &str,
    relation: &str,
    mapping: &[Option<String>],
    options: &CsvOptions,
    job: &ImportJob,
) -> Result<ClickHouseCsv, String> {
    let input = File::open(path).map_err(|_| "The CSV file is no longer available.")?;
    let mut hash = Sha256::new();
    let mut reader = CsvReader::new(
        HashingReader {
            input,
            hash: &mut hash,
        },
        options,
    );
    let headers = reader.headers(options.has_header)?;
    if headers.len() != mapping.len() {
        return Err("The CSV header changed after preview. Choose the file again.".into());
    }
    let staging_error = |_| "Could not stage the CSV file for ClickHouse import.";
    let mut file = tempfile::tempfile().map_err(staging_error)?;
    let mut output = BufWriter::with_capacity(CSV_BUFFER_BYTES, &mut file);
    let quote = |name: &str| quote_identifier(&Engine::ClickHouse, name);
    let columns = mapping
        .iter()
        .flatten()
        .map(|name| quote(name))
        .collect::<Vec<_>>();
    writeln!(
        output,
        "INSERT INTO {}.{} ({}) FORMAT CSVWithNames",
        quote(database),
        quote(relation),
        columns.join(", ")
    )
    .map_err(staging_error)?;
    let mut names = Vec::new();
    for name in mapping.iter().flatten() {
        if !names.is_empty() {
            names.push(b',');
        }
        write_quoted_field(&mut names, name);
    }
    names.push(b'\n');
    output.write_all(&names).map_err(staging_error)?;
    let mut first_null_rows = vec![None; mapping.len()];
    let mut mapped_row = Vec::new();
    let mut rows = 0;
    while let Some(record) = reader.record()? {
        job.check()?;
        rows += 1;
        job.row(rows);
        if record.fields.len() != mapping.len() {
            return Err(format!(
                "CSV data row {rows} (file line {}) has {} columns; the header has {}.",
                record.line,
                record.fields.len(),
                mapping.len()
            ));
        }
        write_mapped_csv(&mut mapped_row, &record, mapping, options, |index| {
            first_null_rows[index].get_or_insert(rows);
        });
        output.write_all(&mapped_row).map_err(staging_error)?;
    }
    if format!("{:x}", hash.finalize()) != fingerprint {
        return Err("The CSV file changed after preview. Choose it again.".into());
    }
    output.flush().map_err(staging_error)?;
    drop(output);
    let length = file.stream_position().map_err(staging_error)?;
    file.rewind().map_err(staging_error)?;
    let columns = mapping
        .iter()
        .zip(first_null_rows)
        .filter_map(|(name, first_null_row)| {
            Some(ClickHouseCsvColumn {
                name: name.as_ref()?.clone(),
                first_null_row,
            })
        })
        .collect();
    Ok(ClickHouseCsv {
        file,
        length,
        rows,
        columns,
    })
}

pub(super) fn copy_error(error: tokio_postgres::Error) -> String {
    let Some(db) = error.as_db_error() else {
        return "PostgreSQL import failed. Check the connection and try again.".into();
    };
    let row = db.where_().and_then(|where_| {
        where_.split("line ").nth(1).and_then(|part| {
            part.chars()
                .take_while(|char| char.is_ascii_digit())
                .collect::<String>()
                .parse::<u64>()
                .ok()
        })
    });
    let prefix = row.map_or_else(
        || "CSV import".to_string(),
        |row| format!("CSV data row {row}"),
    );
    let column = db.column().map(str::to_string).or_else(|| {
        db.where_().and_then(|where_| {
            where_
                .split("column ")
                .nth(1)
                .and_then(|part| part.split(':').next())
                .map(|name| name.trim_matches('"').to_string())
        })
    });
    let column = column
        .map(|name| format!(" (column {name})"))
        .unwrap_or_default();
    format!(
        "{prefix}{column}: {} (SQLSTATE {}).",
        db.message(),
        db.code().code()
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CsvImportResult {
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    rows_imported: u64,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn import_csv(
    app: tauri::AppHandle,
    profile_id: String,
    expected_target_key: String,
    node_id: String,
    source_id: String,
    attempt: u32,
    options: CsvOptions,
    expected_fingerprint: String,
    mapping: Vec<Option<String>>,
) -> Result<CsvImportResult, String> {
    validate_id(&profile_id)?;
    let NodeId::Relation {
        database,
        namespace,
        relation,
    } = NodeId::parse(&node_id)?
    else {
        return Err("CSV import requires a PostgreSQL or ClickHouse table.".into());
    };
    let selected: Vec<&String> = mapping.iter().flatten().collect();
    if mapping.is_empty() || mapping.len() > MAX_COLUMNS || selected.is_empty() {
        return Err("Map at least one CSV column to a table column.".into());
    }
    if selected.iter().any(|name| name.is_empty())
        || selected.iter().collect::<HashSet<_>>().len() != selected.len()
    {
        return Err("Each table column can be mapped only once.".into());
    }
    let source = app.state::<CsvImportState>().get(&source_id)?;
    let attempt = source.start(attempt)?;
    let job = &attempt.job;
    let path = source.path.clone();
    let credentials = async {
        let state = app.state::<connections::ConnectionsState>();
        let (draft, password, tunnel) =
            connections::session_credentials(app.clone(), state.inner(), profile_id).await?;
        if draft.read_only {
            return Err(super::read_only::REFUSAL.into());
        }
        if !matches!(
            (&draft.engine, database.is_some()),
            (Engine::PostgreSql, true) | (Engine::ClickHouse, false)
        ) || draft.target_key() != expected_target_key
        {
            return Err(
                "The table's connection changed. Reopen the table before importing.".into(),
            );
        }
        let tunnel = match tunnel {
            Some(request) => Some(request.open().await?),
            None => None,
        };
        Ok((draft, password, tunnel))
    };
    let rows_imported = if let Some(database) = database.as_ref() {
        let stage_job = job.clone();
        let staging_mapping = mapping.clone();
        let staged = tauri::async_runtime::spawn_blocking(move || {
            stage_postgres_csv(
                &path,
                Some(&expected_fingerprint),
                &staging_mapping,
                &options,
                &stage_job,
            )
        })
        .await
        .map_err(|_| "Could not prepare the CSV file.".to_string())??;
        job.stage(CsvImportStage::Connecting)?;
        let (mut draft, password, tunnel) = job.until_cancelled(credentials).await?;
        draft.database = database.clone();
        let session = job
            .until_cancelled(super::postgres::PostgresSession::connect(
                &draft, &password, tunnel,
            ))
            .await?;
        session
            .import_staged_csv(staged, &namespace, &relation, &mapping, job)
            .await?
    } else {
        for name in &selected {
            crate::metadata::model::identifier(name)?;
        }
        let stage_job = job.clone();
        let (csv, namespace, relation) = tauri::async_runtime::spawn_blocking(move || {
            let csv = stage_clickhouse_csv(
                &path,
                &expected_fingerprint,
                &namespace,
                &relation,
                &mapping,
                &options,
                &stage_job,
            )?;
            Ok::<_, String>((csv, namespace, relation))
        })
        .await
        .map_err(|_| "Could not prepare the CSV file.".to_string())??;
        job.stage(CsvImportStage::Connecting)?;
        let (draft, password, tunnel) = job.until_cancelled(credentials).await?;
        let session = job
            .until_cancelled(super::clickhouse::ClickHouseSession::connect_with_tunnel(
                &draft, &password, tunnel,
            ))
            .await?;
        session.import_csv(csv, &namespace, &relation, job).await?
    };
    Ok(CsvImportResult { rows_imported })
}

#[cfg(test)]
mod tests {
    #[test]
    fn ipc_wire_csv_preview_retains_selected_status_and_nullable_cells() {
        use std::io::Write;
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(b"id,name\n1,\\N\n2,\"\"\n").unwrap();
        let preview = inspect(file.path(), &CsvOptions::default(), &AtomicBool::default()).unwrap();
        let payload = serde_json::to_value(preview).unwrap();
        assert_eq!(payload["status"], "selected");
        assert_eq!(payload["rows"], 2);
        assert_eq!(
            payload["sample"],
            serde_json::json!([["1", null], ["2", ""]])
        );
    }

    use super::*;

    #[test]
    fn parses_rfc_csv_and_tracks_source_lines() {
        let bytes =
            b"\xef\xbb\xbf\"id\",\"note\"\r\n1,\"hello,\r\n\"\"world\"\"\"\r\n2,\"\\N\"\n3,\\N";
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), bytes).unwrap();
        let preview = inspect(file.path(), &CsvOptions::default(), &AtomicBool::default()).unwrap();
        assert_eq!(preview.headers, ["id", "note"]);
        assert_eq!(preview.rows, 3);
        assert_eq!(
            preview.sample[0],
            [Some("1".into()), Some("hello,\r\n\"world\"".into())]
        );
        assert_eq!(preview.sample[1], [Some("2".into()), Some("\\N".into())]);
        assert_eq!(preview.sample[2], [Some("3".into()), None]);
    }

    #[test]
    fn retains_csv_syntax_and_line_numbers_across_buffer_boundaries() {
        let bytes = b"\xef\xbb\xbfa,b\r\n1,\"caf\xc3\xa9\r\n\"\"x\"\"\"\r\n2,\"\"";
        for split in 1..bytes.len() {
            let input = (&bytes[..split]).chain(&bytes[split..]);
            let mut reader = CsvReader::new(input, &CsvOptions::default());
            assert_eq!(reader.headers(true).unwrap(), ["a", "b"], "split {split}");
            let record = reader.record().unwrap().unwrap();
            assert_eq!(record.line, 2, "split {split}");
            assert_eq!(
                record.fields().nth(1).unwrap().text,
                "café\r\n\"x\"",
                "split {split}"
            );
            let record = reader.record().unwrap().unwrap();
            assert_eq!(record.line, 4, "split {split}");
            let field = record.fields().nth(1).unwrap();
            assert_eq!(field.text, "", "split {split}");
            assert!(field.quoted, "split {split}");
            assert!(reader.record().unwrap().is_none(), "split {split}");
        }
    }

    #[test]
    fn rejects_a_record_with_more_than_the_maximum_columns() {
        let valid = vec![b','; MAX_COLUMNS - 1];
        let invalid = vec![b','; MAX_COLUMNS];
        let options = CsvOptions::default();
        let mut reader = CsvReader::new(&valid[..], &options);
        assert_eq!(reader.record().unwrap().unwrap().fields.len(), MAX_COLUMNS);
        let mut reader = CsvReader::new(&invalid[..], &options);
        assert!(reader.record().is_err());
    }

    #[test]
    fn rejects_utf8_code_points_split_across_fields() {
        let mut reader = CsvReader::new(&b"\xc3,\xa9"[..], &CsvOptions::default());
        assert!(reader.record().err().unwrap().contains("is not UTF-8"));
    }

    #[test]
    fn enforces_the_record_byte_limit_across_reads() {
        let mut bytes = vec![b'a'; MAX_RECORD_BYTES];
        let options = CsvOptions::default();
        let mut reader = CsvReader::new(&bytes[..], &options);
        assert_eq!(
            reader.record().unwrap().unwrap().text.len(),
            MAX_RECORD_BYTES
        );
        bytes.push(b'\n');
        let mut reader = CsvReader::new(&bytes[..], &options);
        assert!(reader.record().err().unwrap().contains("exceeds 1 MiB"));
    }

    #[test]
    fn headerless_semicolon_file_keeps_first_row_and_custom_nulls_in_both_uploads() {
        let source = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(source.path(), b"1;NA\n2;\"NA\"\n").unwrap();
        let options = CsvOptions {
            delimiter: CsvDelimiter::Semicolon,
            has_header: false,
            null_token: Some("NA".into()),
        };
        let job = ImportJob::default();
        let preview = inspect(source.path(), &options, &AtomicBool::default()).unwrap();
        assert_eq!(preview.headers, ["Column 1", "Column 2"]);
        assert_eq!(
            preview.sample,
            vec![
                vec![Some("1".into()), None],
                vec![Some("2".into()), Some("NA".into())]
            ]
        );
        let mapping = [Some("id".into()), Some("name".into())];
        let mut pg = stage_postgres_csv(
            source.path(),
            Some(&preview.fingerprint),
            &mapping,
            &options,
            &job,
        )
        .unwrap();
        let mut body = String::new();
        pg.file.read_to_string(&mut body).unwrap();
        assert_eq!(body, "\"1\",\\N\n\"2\",\"NA\"\n");
        let mut ch = stage_clickhouse_csv(
            source.path(),
            &preview.fingerprint,
            "db",
            "t",
            &mapping,
            &options,
            &job,
        )
        .unwrap();
        let mut upload = String::new();
        ch.file.read_to_string(&mut upload).unwrap();
        assert!(upload.ends_with(&body));
        assert_eq!(ch.columns[1].first_null_row, Some(1));
        assert_eq!(serde_json::to_value(job.snapshot()).unwrap()["rows"], 2);
        job.cancel();
        assert!(stage_postgres_csv(source.path(), None, &mapping, &options, &job).is_err());
        assert!(stage_clickhouse_csv(
            source.path(),
            &preview.fingerprint,
            "db",
            "t",
            &mapping,
            &options,
            &job
        )
        .is_err());
    }

    #[test]
    fn reports_the_bad_data_row_and_line_before_writing() {
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), b"a,b\r\n1,\"two\nlines\"\n3\n").unwrap();
        let error = inspect(file.path(), &CsvOptions::default(), &AtomicBool::default())
            .err()
            .unwrap();
        assert!(error.contains("CSV data row 2 (file line 4)"), "{error}");
        assert!(error.contains("1 columns; the header has 2"), "{error}");
    }
    #[test]
    fn maps_and_escapes_only_chosen_fields_and_preserves_null() {
        let mut reader = CsvReader::new(&b"1,\\N,\"\\N\",\"x\"\"y\""[..], &CsvOptions::default());
        let record = reader.record().unwrap().unwrap();
        let mut csv = Vec::new();
        write_mapped_csv(
            &mut csv,
            &record,
            &[None, Some("a".into()), Some("b".into()), Some("c".into())],
            &CsvOptions::default(),
            |_| {},
        );
        assert_eq!(csv, b"\\N,\"\\N\",\"x\"\"y\"\n");
    }

    #[test]
    fn stages_clickhouse_csv_with_destination_headers_and_sql_nulls() {
        let source = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(
            source.path(),
            b"\xef\xbb\xbfid,source,skip\r\n1,\\N,x\r\n2,\"\\N\",x\r\n3,,x\r\n4,\"two\r\nlines\",x\r\n",
        )
        .unwrap();
        let mapping = [
            Some("id".to_string()),
            Some("renamed\"note".to_string()),
            None,
        ];
        let digest = fingerprint(source.path()).unwrap();
        let mut staged = stage_clickhouse_csv(
            source.path(),
            &digest,
            "db",
            "a`b",
            &mapping,
            &CsvOptions::default(),
            &ImportJob::default(),
        )
        .unwrap();
        let mut csv = Vec::new();
        staged.file.read_to_end(&mut csv).unwrap();
        assert_eq!(staged.rows, 4);
        assert_eq!(staged.columns[0].first_null_row, None);
        assert_eq!(staged.columns[1].first_null_row, Some(1));
        assert_eq!(staged.length, csv.len() as u64);
        assert_eq!(
            csv,
            b"INSERT INTO `db`.`a\\`b` (`id`, `renamed\"note`) FORMAT CSVWithNames\n\"id\",\"renamed\"\"note\"\n\"1\",\\N\n\"2\",\"\\N\"\n\"3\",\"\"\n\"4\",\"two\r\nlines\"\n"
        );
        assert!(stage_clickhouse_csv(
            source.path(),
            "stale",
            "db",
            "a`b",
            &mapping,
            &CsvOptions::default(),
            &ImportJob::default()
        )
        .err()
        .unwrap()
        .contains("changed after preview"));
    }

    #[test]
    fn stages_only_the_bytes_verified_against_the_preview() {
        let source = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(source.path(), b"name\nold\n").unwrap();
        let options = CsvOptions::default();
        let preview = inspect(source.path(), &options, &AtomicBool::default()).unwrap();
        let mapping = [Some("name".into())];
        let job = ImportJob::default();
        let postgres = || {
            stage_postgres_csv(
                source.path(),
                Some(&preview.fingerprint),
                &mapping,
                &options,
                &job,
            )
        };
        let clickhouse = || {
            stage_clickhouse_csv(
                source.path(),
                &preview.fingerprint,
                "db",
                "table",
                &mapping,
                &options,
                &job,
            )
        };
        let mut pg = postgres().unwrap().file;
        let mut ch = clickhouse().unwrap().file;
        std::fs::write(source.path(), b"name\nnew\n").unwrap();
        let mut pg_bytes = Vec::new();
        let mut ch_bytes = Vec::new();
        pg.read_to_end(&mut pg_bytes).unwrap();
        ch.read_to_end(&mut ch_bytes).unwrap();
        assert_eq!(pg_bytes, b"\"old\"\n");
        assert!(ch_bytes.ends_with(b"\"old\"\n"));
        assert!(postgres().err().unwrap().contains("changed after preview"));
        assert!(clickhouse()
            .err()
            .unwrap()
            .contains("changed after preview"));
    }
}
