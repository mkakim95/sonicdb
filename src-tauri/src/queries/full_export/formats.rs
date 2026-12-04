//! Streaming format writers. Only the current result row is retained in memory;
//! XLSX worksheets spool rows to disk before the final ZIP is written.
use super::{ExportSink, Progress};
use crate::connections::model::Engine;
use crate::queries::export::json_keys;
use rust_xlsxwriter::{Format, Workbook};
use serde::{ser::SerializeMap, Deserialize, Serializer};
use std::{
    collections::HashSet,
    fs::File,
    io::{self, BufWriter, Seek, SeekFrom, Write},
    sync::{atomic::Ordering, Arc},
};

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub(crate) enum ExportFormat {
    Csv,
    Json,
    Markdown,
    Ndjson,
    Sql,
    Xlsx,
}
impl ExportFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Csv => "csv",
            Self::Json => "json",
            Self::Markdown => "md",
            Self::Ndjson => "ndjson",
            Self::Sql => "sql",
            Self::Xlsx => "xlsx",
        }
    }
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub(crate) struct Target {
    #[cfg_attr(test, ts(optional = nullable))]
    pub namespace: Option<String>,
    pub table: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub(crate) struct ExportOptions {
    pub format: ExportFormat,
    #[cfg_attr(test, ts(optional = nullable))]
    pub target: Option<Target>,
}
impl ExportOptions {
    pub fn validate(&self) -> Result<(), String> {
        if self.format == ExportFormat::Sql {
            let target = self.target.as_ref().ok_or("Enter a target table.")?;
            if target.table.trim().is_empty() {
                return Err("Enter a target table.".into());
            }
            for name in [
                target.table.as_str(),
                target.namespace.as_deref().unwrap_or(""),
            ] {
                if name.len() > 256 || name.chars().any(char::is_control) {
                    return Err(
                        "Target names must be at most 256 bytes without control characters.".into(),
                    );
                }
            }
        }
        Ok(())
    }
}
#[derive(Clone, Copy)]
pub(crate) enum CellKind {
    Text,
    Integer,
    Boolean,
}
pub(crate) struct Column {
    pub name: String,
    pub sql_type: String,
    pub kind: CellKind,
}
pub(crate) fn pg_column(column: &tokio_postgres::Column) -> Column {
    let t = column.type_();
    Column {
        name: column.name().into(),
        sql_type: format!(
            "{}.{}",
            identifier(t.schema(), &Engine::PostgreSql),
            identifier(t.name(), &Engine::PostgreSql)
        ),
        kind: match t.name() {
            "int2" | "int4" | "int8" | "oid" => CellKind::Integer,
            "bool" => CellKind::Boolean,
            _ => CellKind::Text,
        },
    }
}
fn identifier(value: &str, engine: &Engine) -> String {
    if engine.is_postgres_wire() {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        format!("`{}`", value.replace('\\', "\\\\").replace('`', "\\`"))
    }
}
fn write_literal(writer: &mut impl Write, value: &str, engine: &Engine) -> io::Result<()> {
    writer.write_all(if *engine == Engine::PostgreSql {
        b"E'"
    } else {
        b"'"
    })?;
    let bytes = value.as_bytes();
    let mut start = 0;
    for (index, byte) in bytes.iter().enumerate() {
        let escaped: &[u8] = match byte {
            b'\\' => b"\\\\",
            b'\'' => b"''",
            b'\n' => b"\\n",
            b'\r' => b"\\r",
            b'\t' => b"\\t",
            b'\0' => b"\\0",
            _ => continue,
        };
        writer.write_all(&bytes[start..index])?;
        writer.write_all(escaped)?;
        start = index + 1;
    }
    writer.write_all(&bytes[start..])?;
    writer.write_all(b"'")
}

fn write_sql_cell(
    writer: &mut impl Write,
    field: &Field,
    column: &Column,
    engine: &Engine,
) -> Result<(), String> {
    if field.is_null() {
        return writer.write_all(b"NULL").map_err(error);
    }
    let value = field.text()?;
    let mut write = || -> io::Result<()> {
        match (engine, column.sql_type.as_str()) {
            (Engine::Redshift, "super") => {
                writer.write_all(b"JSON_PARSE(")?;
                write_literal(writer, value, engine)?;
                writer.write_all(b")")
            }
            (Engine::Redshift, "varbyte") => {
                writer.write_all(b"TO_VARBYTE(")?;
                write_literal(writer, value.strip_prefix("\\x").unwrap_or(value), engine)?;
                writer.write_all(b", 'hex')")
            }
            (Engine::Redshift, "varchar" | "numeric") => write_literal(writer, value, engine),
            _ => {
                writer.write_all(b"CAST(")?;
                write_literal(writer, value, engine)?;
                if engine.is_postgres_wire() {
                    writer.write_all(b" AS ")?;
                    writer.write_all(column.sql_type.as_bytes())?;
                } else {
                    writer.write_all(b", ")?;
                    write_literal(writer, &column.sql_type, engine)?;
                }
                writer.write_all(b")")
            }
        }
    };
    write().map_err(error)
}

fn markdown(value: &str) -> String {
    let mut out = String::new();
    for c in value.replace("\r\n", "\n").chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\n' | '\r' => out.push_str("<br>"),
            '\\' | '|' | '*' | '_' | '`' | '[' | ']' => {
                out.push('\\');
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    out
}

#[derive(Default)]
struct Field {
    bytes: Vec<u8>,
    quoted: bool,
}
impl Field {
    fn text(&self) -> Result<&str, String> {
        std::str::from_utf8(&self.bytes).map_err(|_| {
            "This format requires UTF-8 text; the result contains binary text data.".into()
        })
    }
    fn is_null(&self) -> bool {
        !self.quoted && self.bytes == b"\\N"
    }
}
const MAX_FIELD_BYTES: usize = 16 * 1024 * 1024;
const MAX_ROW_BYTES: usize = 32 * 1024 * 1024;
const MAX_FIELDS: usize = 16_384;

#[derive(Default)]
struct RecordBuffer {
    field: Field,
    fields: Vec<Field>,
    bytes: usize,
}

impl RecordBuffer {
    fn push(&mut self, byte: u8) -> Result<(), String> {
        if self.field.bytes.len() >= MAX_FIELD_BYTES {
            return Err(
                "A field exceeds this format's 16 MiB limit. Export as CSV to keep the full value."
                    .into(),
            );
        }
        if self.bytes >= MAX_ROW_BYTES {
            return Err(
                "A row exceeds this format's 32 MiB limit. Export as CSV to keep the full row."
                    .into(),
            );
        }
        self.bytes += 1;
        self.field.bytes.push(byte);
        Ok(())
    }

    fn end_field(&mut self, end_record: bool) -> Result<Option<Vec<Field>>, String> {
        if self.fields.len() >= MAX_FIELDS {
            return Err("This export format supports at most 16,384 columns.".into());
        }
        self.fields.push(std::mem::take(&mut self.field));
        Ok(if end_record {
            self.bytes = 0;
            Some(std::mem::take(&mut self.fields))
        } else {
            None
        })
    }

    fn complete(&self) -> bool {
        self.fields.is_empty() && self.field.bytes.is_empty()
    }
}

#[derive(Default)]
struct Parser {
    state: u8,
    record: RecordBuffer,
    skip_lf: bool,
}
impl Parser {
    fn feed(&mut self, byte: u8) -> Result<Option<Vec<Field>>, String> {
        if self.skip_lf {
            self.skip_lf = false;
            if byte == b'\n' {
                return Ok(None);
            }
        }
        if self.state == 2 {
            if byte == b'"' {
                self.state = 3;
            } else {
                self.record.push(byte)?;
            }
            return Ok(None);
        }
        if self.state == 3 && byte == b'"' {
            self.record.push(byte)?;
            self.state = 2;
            return Ok(None);
        }
        if byte == b',' || byte == b'\n' || byte == b'\r' {
            self.state = 0;
            self.skip_lf = byte == b'\r';
            return self.record.end_field(byte != b',');
        }
        if self.state == 3 {
            return Err("Invalid CSV after a quoted field.".into());
        }
        if byte == b'"' {
            if self.state != 0 {
                return Err("Invalid quote in CSV field.".into());
            }
            self.record.field.quoted = true;
            self.state = 2;
        } else {
            self.record.push(byte)?;
            self.state = 1;
        }
        Ok(None)
    }
    fn complete(&self) -> bool {
        self.state == 0 && self.record.complete()
    }
}

pub(crate) struct FormatSink {
    writer: BufWriter<ProgressFile>,
    format: ExportFormat,
    engine: Engine,
    target: Option<Target>,
    progress: Arc<Progress>,
    parser: Parser,
    tsv: TsvParser,
    columns: Vec<Column>,
    headers: Vec<String>,
    records: u64,
    rows: u64,
    workbook: Option<Workbook>,
    sheet: usize,
    sheet_row: u32,
    insert_prefix: String,
}
impl FormatSink {
    pub fn new(
        file: File,
        format: ExportFormat,
        engine: Engine,
        target: Option<Target>,
        progress: Arc<Progress>,
    ) -> Result<Self, String> {
        ExportOptions {
            format,
            target: target.clone(),
        }
        .validate()?;
        Ok(Self {
            writer: BufWriter::with_capacity(
                65536,
                ProgressFile {
                    file,
                    progress: progress.clone(),
                },
            ),
            format,
            engine,
            target,
            progress,
            parser: Parser::default(),
            tsv: TsvParser::default(),
            columns: vec![],
            headers: vec![],
            records: 0,
            rows: 0,
            workbook: if format == ExportFormat::Xlsx {
                Some(Workbook::new())
            } else {
                None
            },
            sheet: 0,
            sheet_row: 0,
            insert_prefix: String::new(),
        })
    }
    fn start(&mut self) -> Result<(), String> {
        if self.columns.len() != self.headers.len()
            || self
                .columns
                .iter()
                .zip(&self.headers)
                .any(|(column, header)| column.name != *header)
        {
            return Err("Export column metadata does not match the result.".into());
        }
        if self.format == ExportFormat::Sql {
            let mut names = HashSet::new();
            if self
                .headers
                .iter()
                .any(|h| h.is_empty() || h.contains('\0') || !names.insert(h))
            {
                return Err(
                    "SQL INSERT requires unique, non-empty column names. Add aliases to the query."
                        .into(),
                );
            }
            let target = self.target.as_ref().ok_or("Enter a target table.")?;
            let mut table = identifier(&target.table, &self.engine);
            if let Some(namespace) = target.namespace.as_ref().filter(|s| !s.is_empty()) {
                table = format!("{}.{table}", identifier(namespace, &self.engine));
            }
            self.insert_prefix = format!(
                "INSERT INTO {table} ({}) VALUES (",
                self.headers
                    .iter()
                    .map(|h| identifier(h, &self.engine))
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        } else if self.format == ExportFormat::Markdown {
            writeln!(
                self.writer,
                "| {} |",
                self.headers
                    .iter()
                    .map(|h| markdown(h))
                    .collect::<Vec<_>>()
                    .join(" | ")
            )
            .map_err(error)?;
            writeln!(
                self.writer,
                "| {} |",
                vec!["---"; self.headers.len()].join(" | ")
            )
            .map_err(error)?;
        } else if self.format == ExportFormat::Xlsx {
            self.new_sheet()?;
        } else if matches!(self.format, ExportFormat::Json | ExportFormat::Ndjson) {
            self.headers = json_keys(&self.headers).0;
        }
        Ok(())
    }
    fn write_json_row(&mut self, fields: &[Field]) -> Result<(), String> {
        if self.format == ExportFormat::Json {
            self.writer
                .write_all(if self.rows == 0 { b"[\n" } else { b",\n" })
                .map_err(error)?;
        }
        let mut serializer = serde_json::Serializer::new(&mut self.writer);
        let mut row = serializer
            .serialize_map(Some(fields.len()))
            .map_err(error)?;
        for (key, field) in self.headers.iter().zip(fields) {
            let value = if field.is_null() {
                None
            } else {
                Some(field.text()?)
            };
            row.serialize_entry(key, &value).map_err(error)?;
        }
        row.end().map_err(error)?;
        if self.format == ExportFormat::Ndjson {
            self.writer.write_all(b"\n").map_err(error)?;
        }
        Ok(())
    }
    fn new_sheet(&mut self) -> Result<(), String> {
        if self.headers.len() > 16_384 {
            return Err("XLSX supports at most 16,384 columns.".into());
        }
        let workbook = self.workbook.as_mut().unwrap();
        let worksheet = workbook.add_worksheet_with_constant_memory();
        for (c, name) in self.headers.iter().enumerate() {
            check_excel_text(name)?;
            worksheet.write_string(0, c as u16, name).map_err(error)?;
        }
        self.sheet_row = 1;
        Ok(())
    }
    fn record(&mut self, mut fields: Vec<Field>) -> Result<(), String> {
        // TSV scalars are escaped once; compound values already contain the
        // database's quoted literal syntax. Removing that layer would corrupt
        // apostrophes and backslashes inside array/map/tuple members.
        if self.engine == Engine::ClickHouse {
            for (index, field) in fields.iter_mut().enumerate() {
                let compound = self.records >= 2
                    && self
                        .columns
                        .get(index)
                        .is_some_and(|c| compound_type(&c.sql_type));
                if !field.is_null() && !compound {
                    field.bytes = decode_tsv(&field.bytes)?;
                }
            }
        }
        self.records += 1;
        if self.records == 1 {
            self.headers = fields
                .iter()
                .map(|f| f.text().map(str::to_owned))
                .collect::<Result<_, _>>()?;
            if self.engine.is_postgres_wire() {
                self.start()?;
            }
            return Ok(());
        }
        if self.records == 2 && self.engine == Engine::ClickHouse {
            if fields.len() != self.headers.len() {
                return Err("Export type metadata does not match the result.".into());
            }
            self.columns = self
                .headers
                .iter()
                .zip(fields)
                .map(|(name, f)| {
                    let t = f.text()?.to_owned();
                    let base = t
                        .trim_start_matches("LowCardinality(")
                        .trim_start_matches("Nullable(")
                        .trim_end_matches(')');
                    let kind = if base == "Bool" {
                        CellKind::Boolean
                    } else if base.starts_with("Int") || base.starts_with("UInt") {
                        CellKind::Integer
                    } else {
                        CellKind::Text
                    };
                    Ok(Column {
                        name: name.clone(),
                        sql_type: t,
                        kind,
                    })
                })
                .collect::<Result<_, String>>()?;
            return self.start();
        }
        if fields.len() != self.columns.len() {
            return Err("Export row has an unexpected column count.".into());
        }
        match self.format {
            ExportFormat::Json | ExportFormat::Ndjson => self.write_json_row(&fields)?,
            ExportFormat::Markdown => {
                let cells = fields
                    .iter()
                    .map(|f| {
                        if f.is_null() {
                            Ok("NULL".into())
                        } else {
                            f.text().map(markdown)
                        }
                    })
                    .collect::<Result<Vec<_>, String>>()?;
                writeln!(self.writer, "| {} |", cells.join(" | ")).map_err(error)?;
            }
            ExportFormat::Sql => {
                self.writer
                    .write_all(self.insert_prefix.as_bytes())
                    .map_err(error)?;
                for (index, (field, column)) in fields.iter().zip(&self.columns).enumerate() {
                    if index != 0 {
                        self.writer.write_all(b", ").map_err(error)?;
                    }
                    write_sql_cell(&mut self.writer, field, column, &self.engine)?;
                }
                self.writer.write_all(b");\n").map_err(error)?;
            }
            ExportFormat::Xlsx => {
                if self.sheet_row == 1_048_576 {
                    self.sheet += 1;
                    self.new_sheet()?;
                }
                let worksheet = self
                    .workbook
                    .as_mut()
                    .unwrap()
                    .worksheet_from_index(self.sheet)
                    .map_err(error)?;
                for (c, (field, column)) in fields.iter().zip(&self.columns).enumerate() {
                    if field.is_null() || field.bytes.is_empty() {
                        worksheet
                            .write_blank(
                                self.sheet_row,
                                c as u16,
                                &Format::new().set_num_format("@"),
                            )
                            .map_err(error)?;
                        continue;
                    }
                    let text = field.text()?;
                    check_excel_text(text)?;
                    match column.kind {
                        CellKind::Integer
                            if text.trim_start_matches('-').len() <= 15
                                && text.parse::<i64>().is_ok() =>
                        {
                            worksheet
                                .write_number(
                                    self.sheet_row,
                                    c as u16,
                                    text.parse::<f64>().map_err(error)?,
                                )
                                .map_err(error)?;
                        }
                        CellKind::Boolean
                            if matches!(text, "t" | "f" | "true" | "false" | "0" | "1") =>
                        {
                            worksheet
                                .write_boolean(
                                    self.sheet_row,
                                    c as u16,
                                    matches!(text, "t" | "true" | "1"),
                                )
                                .map_err(error)?;
                        }
                        _ => {
                            worksheet
                                .write_string(self.sheet_row, c as u16, text)
                                .map_err(error)?;
                        }
                    }
                }
                self.sheet_row += 1;
            }
            ExportFormat::Csv => return Err("CSV must use the direct stream writer.".into()),
        }
        self.rows += 1;
        self.progress.rows.store(self.rows, Ordering::SeqCst);
        Ok(())
    }
}
impl ExportSink for FormatSink {
    #[cfg(test)]
    fn needs_types(&self) -> bool {
        true
    }
    fn columns(&mut self, columns: Vec<Column>) -> Result<(), String> {
        self.columns = columns;
        Ok(())
    }
    fn write_chunk(&mut self, bytes: &[u8]) -> io::Result<()> {
        for chunk in bytes.chunks(16 * 1024) {
            if self.progress.is_cancelled() {
                return Err(io::Error::other("Export cancelled."));
            }
            for &byte in chunk {
                if let Some(fields) = (if self.engine == Engine::ClickHouse {
                    self.tsv.feed(byte)
                } else {
                    self.parser.feed(byte)
                })
                .map_err(io::Error::other)?
                {
                    self.record(fields).map_err(io::Error::other)?;
                }
            }
        }
        Ok(())
    }
    fn rows(&self) -> u64 {
        self.rows
    }
    fn finish(&mut self) -> Result<(), String> {
        if self.progress.is_cancelled() {
            return Err("Export cancelled.".into());
        }
        if !self.parser.complete() || !self.tsv.complete() {
            return Err("The export stream ended inside a data record.".into());
        }
        if self.records
            < if self.engine == Engine::ClickHouse {
                2
            } else {
                1
            }
        {
            return Err("The export stream did not include column headers and types.".into());
        }
        if let Some(workbook) = &mut self.workbook {
            workbook.save_to_writer(&mut self.writer).map_err(error)?;
        }
        if self.format == ExportFormat::Json {
            self.writer
                .write_all(if self.rows == 0 { b"[]\n" } else { b"\n]\n" })
                .map_err(error)?;
        }
        self.writer.flush().map_err(error)
    }
}
fn check_excel_text(text: &str) -> Result<(), String> {
    if text.encode_utf16().count() > 32_767 {
        Err(
            "A value exceeds Excel's 32,767 character cell limit. Choose another export format."
                .into(),
        )
    } else {
        Ok(())
    }
}
fn error(e: impl std::fmt::Display) -> String {
    format!("Could not write export: {e}")
}
struct ProgressFile {
    file: File,
    progress: Arc<Progress>,
}
impl Write for ProgressFile {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.progress.is_cancelled() {
            return Err(io::Error::other("Export cancelled."));
        }
        let n = self.file.write(bytes)?;
        self.progress.bytes.fetch_add(n as u64, Ordering::SeqCst);
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}
impl Seek for ProgressFile {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        self.file.seek(pos)
    }
}

/// ClickHouse TSV keeps nested tuples/arrays in one column. Decode escapes
/// after splitting fields so escaped delimiters and literal \\N stay data.
#[derive(Default)]
struct TsvParser(RecordBuffer);
impl TsvParser {
    fn complete(&self) -> bool {
        self.0.complete()
    }
    fn feed(&mut self, byte: u8) -> Result<Option<Vec<Field>>, String> {
        if byte != b'\t' && byte != b'\n' {
            self.0.push(byte)?;
            return Ok(None);
        }
        self.0.field.quoted = self.0.field.bytes != b"\\N";
        self.0.end_field(byte == b'\n')
    }
}

fn compound_type(mut name: &str) -> bool {
    while let Some(inner) = name
        .strip_prefix("Nullable(")
        .or_else(|| name.strip_prefix("LowCardinality("))
    {
        name = inner;
    }
    ["Array(", "Tuple(", "Map(", "Nested("]
        .iter()
        .any(|prefix| name.starts_with(prefix))
}
fn decode_tsv(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::with_capacity(raw.len());
    let mut chars = raw.iter().copied();
    while let Some(c) = chars.next() {
        if c != b'\\' {
            bytes.push(c);
            continue;
        }
        let escaped = chars.next().ok_or("Truncated ClickHouse text escape.")?;
        bytes.push(match escaped {
            b'n' => b'\n',
            b'r' => b'\r',
            b't' => b'\t',
            b'0' => 0,
            b'b' => 8,
            b'f' => 12,
            b'a' => 7,
            b'v' => 11,
            b'x' => {
                let hi = chars
                    .next()
                    .and_then(|b| (b as char).to_digit(16))
                    .ok_or("Invalid ClickHouse hex escape.")?;
                let lo = chars
                    .next()
                    .and_then(|b| (b as char).to_digit(16))
                    .ok_or("Invalid ClickHouse hex escape.")?;
                (hi * 16 + lo) as u8
            }
            other => other,
        });
    }
    Ok(bytes)
}
