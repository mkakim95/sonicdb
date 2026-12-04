//! CSV preview and import. The file digest links each import to its preview.
use crate::connections;
use crate::connections::model::{validate_id, Engine};
use crate::metadata::model::NodeId;
use crate::metadata::objects::quote_identifier;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::File,
    io::{self, BufRead, BufReader, BufWriter, Read, Seek, Write},
    path::{Path, PathBuf},
};
use tauri::Manager;

const SAMPLE_ROWS: usize = 10;
const MAX_COLUMNS: usize = 1024;
const MAX_RECORD_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Field {
    text: String,
    quoted: bool,
}

impl Field {
    fn is_null(&self) -> bool {
        !self.quoted && self.text == "\\N"
    }
}
#[derive(Debug)]
pub(super) struct Record {
    pub fields: Vec<Field>,
    pub line: u64,
}
#[derive(Clone, Copy)]
enum State {
    Start,
    Unquoted,
    Quoted,
    AfterQuote,
}

pub(super) struct CsvReader<R: Read> {
    input: BufReader<R>,
    line: u64,
    previous_cr: bool,
    skip_lf: bool,
}
impl<R: Read> CsvReader<R> {
    pub fn new(input: R) -> Self {
        let mut input = BufReader::new(input);
        if input
            .fill_buf()
            .is_ok_and(|buffer| buffer.starts_with(&[0xef, 0xbb, 0xbf]))
        {
            input.consume(3);
        }
        Self {
            input,
            line: 1,
            previous_cr: false,
            skip_lf: false,
        }
    }
    fn byte(&mut self) -> Result<Option<u8>, String> {
        let mut byte = [0];
        let read = self
            .input
            .read(&mut byte)
            .map_err(|_| "Could not read the CSV file.".to_string())?;
        if read == 0 {
            return Ok(None);
        }
        match byte[0] {
            b'\r' => {
                self.line += 1;
                self.previous_cr = true;
            }
            b'\n' => {
                if !self.previous_cr {
                    self.line += 1;
                }
                self.previous_cr = false;
            }
            _ => self.previous_cr = false,
        }
        Ok(Some(byte[0]))
    }
    pub fn record(&mut self) -> Result<Option<Record>, String> {
        let line = self.line;
        let mut fields = Vec::new();
        let mut raw = Vec::new();
        let mut quoted = false;
        let mut state = State::Start;
        let mut seen = false;
        let mut size = 0;
        loop {
            let byte = self.byte()?;
            if self.skip_lf {
                self.skip_lf = false;
                if byte == Some(b'\n') {
                    continue;
                }
            }
            let Some(byte) = byte else {
                if !seen {
                    return Ok(None);
                }
                if matches!(state, State::Quoted) {
                    return Err(format!(
                        "CSV record starting on line {line} has an unclosed quote."
                    ));
                }
                fields.push(field(&raw, quoted, line)?);
                return Ok(Some(Record { fields, line }));
            };
            seen = true;
            size += 1;
            if size > MAX_RECORD_BYTES {
                return Err(format!("CSV record starting on line {line} exceeds 1 MiB."));
            }
            match state {
                State::Start => match byte {
                    b',' => fields.push(field(&raw, false, line)?),
                    b'"' => {
                        quoted = true;
                        state = State::Quoted;
                    }
                    b'\n' | b'\r' => {
                        fields.push(field(&raw, false, line)?);
                        self.skip_lf = byte == b'\r';
                        return Ok(Some(Record { fields, line }));
                    }
                    _ => {
                        raw.push(byte);
                        state = State::Unquoted;
                    }
                },
                State::Unquoted => match byte {
                    b',' => {
                        fields.push(field(&raw, false, line)?);
                        raw.clear();
                        state = State::Start;
                    }
                    b'\n' | b'\r' => {
                        fields.push(field(&raw, false, line)?);
                        self.skip_lf = byte == b'\r';
                        return Ok(Some(Record { fields, line }));
                    }
                    b'"' => {
                        return Err(format!("CSV record starting on line {line} has a quote inside an unquoted field."));
                    }
                    _ => raw.push(byte),
                },
                State::Quoted => match byte {
                    b'"' => state = State::AfterQuote,
                    _ => raw.push(byte),
                },
                State::AfterQuote => {
                    match byte {
                        b'"' => {
                            raw.push(b'"');
                            state = State::Quoted;
                        }
                        b',' => {
                            fields.push(field(&raw, quoted, line)?);
                            raw.clear();
                            quoted = false;
                            state = State::Start;
                        }
                        b'\n' | b'\r' => {
                            fields.push(field(&raw, quoted, line)?);
                            self.skip_lf = byte == b'\r';
                            return Ok(Some(Record { fields, line }));
                        }
                        _ => {
                            return Err(format!("CSV record starting on line {line} has text after a closing quote."));
                        }
                    }
                }
            }
            if fields.len() > MAX_COLUMNS {
                return Err(format!(
                    "CSV record starting on line {line} has too many columns."
                ));
            }
        }
    }
}
fn field(raw: &[u8], quoted: bool, line: u64) -> Result<Field, String> {
    let text = String::from_utf8(raw.to_vec())
        .map_err(|_| format!("CSV record starting on line {line} is not UTF-8."))?;
    Ok(Field { text, quoted })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CsvPreview {
    status: CsvPreviewStatus,
    path: String,
    name: String,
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
fn fingerprint(path: &Path) -> Result<String, String> {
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
fn inspect(path: &Path) -> Result<CsvPreview, String> {
    let canonical = path
        .canonicalize()
        .map_err(|_| "Could not open the CSV file.".to_string())?;
    let name = canonical
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("data.csv")
        .to_string();
    let input = File::open(&canonical).map_err(|_| "Could not open the CSV file.".to_string())?;
    let mut hash = Sha256::new();
    let mut reader = CsvReader::new(HashingReader {
        input,
        hash: &mut hash,
    });
    let mut header = reader.record()?.ok_or("The CSV file has no header row.")?;
    if let Some(first) = header.fields.first_mut() {
        first.text = first.text.trim_start_matches('\u{feff}').to_string();
    }
    if header.fields.is_empty() || header.fields.len() > MAX_COLUMNS {
        return Err("The CSV header has an invalid number of columns.".into());
    }
    let width = header.fields.len();
    let mut rows = 0;
    let mut sample = Vec::new();
    while let Some(record) = reader.record()? {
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
                    .fields
                    .into_iter()
                    .map(|field| {
                        if field.is_null() {
                            None
                        } else {
                            Some(field.text)
                        }
                    })
                    .collect(),
            );
        }
    }
    Ok(CsvPreview {
        status: CsvPreviewStatus::Selected,
        path: canonical.to_string_lossy().into_owned(),
        name,
        fingerprint: format!("{:x}", hash.finalize()),
        headers: header.fields.into_iter().map(|field| field.text).collect(),
        sample,
        rows,
    })
}

#[tauri::command]
pub async fn prepare_csv_import(app: tauri::AppHandle) -> Result<Option<CsvPreview>, String> {
    let Some(path) = crate::sql_files::choose_open_path(&app).await? else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || inspect(&path))
        .await
        .map_err(|_| "Could not inspect the CSV file.".to_string())
        .and_then(|result| result.map(Some))
}

pub(super) fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}
pub(super) fn mapped_csv(record: &Record, mapping: &[Option<String>]) -> Vec<u8> {
    let mut out = Vec::new();
    for (index, column) in mapping.iter().enumerate() {
        if column.is_none() {
            continue;
        }
        if !out.is_empty() {
            out.push(b',');
        }
        let field = &record.fields[index];
        if field.is_null() {
            out.extend_from_slice(b"\\N");
        } else {
            write_quoted_field(&mut out, &field.text);
        }
    }
    out.push(b'\n');
    out
}

fn write_quoted_field(out: &mut Vec<u8>, text: &str) {
    out.push(b'"');
    for byte in text.bytes() {
        if byte == b'"' {
            out.push(b'"');
        }
        out.push(byte);
    }
    out.push(b'"');
}

pub(super) struct StagedPostgresCsv {
    pub file: File,
    pub rows: u64,
}

// Stage and hash the mapped PostgreSQL CSV in a single pass before connecting,
// eliminating TOCTOU file swaps and keeping synchronous disk I/O off async workers.
pub(super) fn stage_postgres_csv(
    path: &Path,
    expected_fingerprint: Option<&str>,
    mapping: &[Option<String>],
) -> Result<StagedPostgresCsv, String> {
    let canonical = path
        .canonicalize()
        .map_err(|_| "The CSV file is no longer available.")?;
    let input = File::open(&canonical).map_err(|_| "The CSV file is no longer available.")?;
    let mut hash = Sha256::new();
    let mut reader = CsvReader::new(HashingReader {
        input,
        hash: &mut hash,
    });
    let header = reader.record()?.ok_or("The CSV file has no header row.")?;
    if header.fields.len() != mapping.len() {
        return Err("The CSV header changed after preview. Choose the file again.".into());
    }
    let staging_error = |_| "Could not stage the CSV file for PostgreSQL import.";
    let mut file = tempfile::tempfile().map_err(staging_error)?;
    let mut output = BufWriter::new(&mut file);
    let mut rows = 0u64;
    while let Some(record) = reader.record()? {
        rows += 1;
        if record.fields.len() != mapping.len() {
            return Err(format!(
                "CSV data row {rows} (file line {}) has {} columns; expected {}.",
                record.line,
                record.fields.len(),
                mapping.len()
            ));
        }
        output
            .write_all(&mapped_csv(&record, mapping))
            .map_err(staging_error)?;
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

// Stage the exact bytes whose fingerprint we verify before submitting an INSERT.
// The temporary file is private and grows only with the mapped CSV.
fn stage_clickhouse_csv(
    path: &Path,
    fingerprint: &str,
    database: &str,
    relation: &str,
    mapping: &[Option<String>],
) -> Result<ClickHouseCsv, String> {
    let input = File::open(path).map_err(|_| "The CSV file is no longer available.")?;
    let mut hash = Sha256::new();
    let mut reader = CsvReader::new(HashingReader {
        input,
        hash: &mut hash,
    });
    let header = reader.record()?.ok_or("The CSV file has no header row.")?;
    if header.fields.len() != mapping.len() {
        return Err("The CSV header changed after preview. Choose the file again.".into());
    }
    let staging_error = |_| "Could not stage the CSV file for ClickHouse import.";
    let mut file = tempfile::tempfile().map_err(staging_error)?;
    let mut output = BufWriter::new(&mut file);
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
    let mut rows = 0;
    while let Some(record) = reader.record()? {
        rows += 1;
        if record.fields.len() != mapping.len() {
            return Err(format!(
                "CSV data row {rows} (file line {}) has {} columns; the header has {}.",
                record.line,
                record.fields.len(),
                mapping.len()
            ));
        }
        for ((first_null_row, column), field) in
            first_null_rows.iter_mut().zip(mapping).zip(&record.fields)
        {
            if column.is_some() && first_null_row.is_none() && field.is_null() {
                *first_null_row = Some(rows);
            }
        }
        output
            .write_all(&mapped_csv(&record, mapping))
            .map_err(staging_error)?;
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
    path: String,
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
    let connection_state = app.state::<connections::ConnectionsState>();
    let (mut draft, password, tunnel) =
        connections::session_credentials(app.clone(), connection_state.inner(), profile_id).await?;
    if draft.read_only {
        return Err(super::read_only::REFUSAL.into());
    }
    if !matches!(
        (&draft.engine, &database),
        (Engine::PostgreSql, Some(_)) | (Engine::ClickHouse, None)
    ) || draft.target_key() != expected_target_key
    {
        return Err("The table's connection changed. Reopen the table before importing.".into());
    }
    let tunnel = match tunnel {
        Some(request) => Some(request.open().await?),
        None => None,
    };
    let path = PathBuf::from(path);
    let rows_imported = if let Some(database) = database {
        let staging_mapping = mapping.clone();
        let staged = tauri::async_runtime::spawn_blocking(move || {
            stage_postgres_csv(&path, Some(&expected_fingerprint), &staging_mapping)
        })
        .await
        .map_err(|_| "Could not prepare the CSV file.".to_string())??;
        draft.database = database;
        let session = super::postgres::PostgresSession::connect(&draft, &password, tunnel).await?;
        session
            .import_staged_csv(staged, &namespace, &relation, &mapping)
            .await?
    } else {
        for name in &selected {
            crate::metadata::model::identifier(name)?;
        }
        let (csv, namespace, relation) = tauri::async_runtime::spawn_blocking(move || {
            let csv = stage_clickhouse_csv(
                &path,
                &expected_fingerprint,
                &namespace,
                &relation,
                &mapping,
            )?;
            Ok::<_, String>((csv, namespace, relation))
        })
        .await
        .map_err(|_| "Could not prepare the CSV file.".to_string())??;
        let session =
            super::clickhouse::ClickHouseSession::connect_with_tunnel(&draft, &password, tunnel)
                .await?;
        session.import_csv(csv, &namespace, &relation).await?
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
        let preview = inspect(file.path()).unwrap();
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
        let preview = inspect(file.path()).unwrap();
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
    fn reports_the_bad_data_row_and_line_before_writing() {
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), b"a,b\r\n1,\"two\nlines\"\n3\n").unwrap();
        let error = inspect(file.path()).err().unwrap();
        assert!(error.contains("CSV data row 2 (file line 4)"), "{error}");
        assert!(error.contains("1 columns; the header has 2"), "{error}");
    }
    #[test]
    fn maps_and_escapes_only_chosen_fields_and_preserves_null() {
        let mut reader = CsvReader::new(&b"1,\\N,\"\\N\",\"x\"\"y\""[..]);
        let record = reader.record().unwrap().unwrap();
        let csv = mapped_csv(
            &record,
            &[None, Some("a".into()), Some("b".into()), Some("c".into())],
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
        let mut staged =
            stage_clickhouse_csv(source.path(), &digest, "db", "a`b", &mapping).unwrap();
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
        assert!(
            stage_clickhouse_csv(source.path(), "stale", "db", "a`b", &mapping)
                .err()
                .unwrap()
                .contains("changed after preview")
        );
    }
}
