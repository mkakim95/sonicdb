use super::results::{ExactCell, ResultStore};
use serde::Serialize;
use std::{
    io::{BufWriter, Write},
    path::Path,
    sync::{Arc, Mutex},
};

const EXPORT_CELL_CHUNK_BYTES: usize = 65536;

// A metadata-only plan. Exact data is read in <=64 KiB source pages. A generation
// check on every page prevents an ID reused by a new query from mixing values.
pub struct ExportPlan {
    id: String,
    generation: u64,
    set: usize,
    headers: Vec<String>,
    rows: usize,
    incomplete: bool,
    result_status: String,
}
impl ExportPlan {
    pub fn new(store: &Arc<Mutex<ResultStore>>, id: &str, set: usize) -> Result<Self, String> {
        let mut store = store.lock().unwrap();
        let generation = store.export_generation(id)?;
        let descriptor = store.descriptor(id)?;
        let selected = descriptor.sets.get(set).ok_or("Invalid result set.")?;
        Ok(Self {
            id: id.into(),
            generation,
            set,
            headers: selected.columns.iter().map(|c| c.name.clone()).collect(),
            rows: selected.row_count,
            incomplete: descriptor.status != super::results::ResultStatus::Completed
                || descriptor.limit_reason.is_some(),
            result_status: descriptor.status.as_str().into(),
        })
    }
    pub fn outcome(&self, saved: bool, renamed_keys: usize) -> ExportOutcome {
        ExportOutcome {
            status: if saved {
                ExportStatus::Saved
            } else {
                ExportStatus::Cancelled
            },
            rows_exported: if saved { self.rows } else { 0 },
            incomplete: self.incomplete,
            result_status: self.result_status.clone(),
            renamed_keys,
        }
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ExportOutcome {
    status: ExportStatus,
    rows_exported: usize,
    incomplete: bool,
    result_status: String,
    /// JSON only: how many column names the document had to rename. Always 0
    /// for CSV, which has no keys to collide.
    renamed_keys: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ExportStatus {
    Saved,
    Cancelled,
}
fn quoted_body(writer: &mut impl Write, text: &str) -> std::io::Result<()> {
    // Split borrowed strings, avoiding a second escaped copy even for quotes.
    let mut pieces = text.split('"');
    if let Some(first) = pieces.next() {
        writer.write_all(first.as_bytes())?;
    }
    for piece in pieces {
        writer.write_all(b"\"\"")?;
        writer.write_all(piece.as_bytes())?;
    }
    Ok(())
}

/// Visit one exact cell in bounded pages. The store lock is released before
/// `visit` writes anything, and each page checks that the result generation is
/// still the one the export started with.
fn stream_cell(
    store: &Arc<Mutex<ResultStore>>,
    plan: &ExportPlan,
    row: usize,
    column: usize,
    mut visit: impl FnMut(&ExactCell) -> Result<(), String>,
) -> Result<(), String> {
    let mut offset = 0;
    loop {
        let cell = {
            let mut store = store.lock().unwrap();
            store.check_export(&plan.id, plan.generation)?;
            store.cell(
                &plan.id,
                plan.set,
                row,
                column,
                offset,
                EXPORT_CELL_CHUNK_BYTES,
            )?
        };
        let finished = cell.is_null || cell.next_offset == cell.total_bytes;
        visit(&cell)?;
        if finished {
            return Ok(());
        }
        offset = cell.next_offset;
    }
}

fn stream_csv(
    store: &Arc<Mutex<ResultStore>>,
    plan: &ExportPlan,
    writer: &mut impl Write,
) -> Result<(), String> {
    let io_error =
        |_| "CSV output could not be written. Check destination access and free space.".to_string();
    store
        .lock()
        .unwrap()
        .check_export(&plan.id, plan.generation)?;
    for (i, header) in plan.headers.iter().enumerate() {
        if i > 0 {
            writer.write_all(b",").map_err(io_error)?;
        }
        writer.write_all(b"\"").map_err(io_error)?;
        quoted_body(writer, header).map_err(io_error)?;
        writer.write_all(b"\"").map_err(io_error)?;
    }
    writer.write_all(b"\r\n").map_err(io_error)?;
    for row in 0..plan.rows {
        for column in 0..plan.headers.len() {
            if column > 0 {
                writer.write_all(b",").map_err(io_error)?;
            }
            stream_cell(store, plan, row, column, |cell| {
                if cell.is_null {
                    return writer.write_all(b"\\N").map_err(io_error);
                }
                if cell.offset == 0 {
                    writer.write_all(b"\"").map_err(io_error)?;
                    if cell.encoding == super::results::CellEncoding::Hex {
                        writer.write_all(b"\\x").map_err(io_error)?;
                    }
                }
                quoted_body(writer, &cell.data).map_err(io_error)?;
                if cell.next_offset == cell.total_bytes {
                    writer.write_all(b"\"").map_err(io_error)?;
                }
                Ok(())
            })?;
        }
        writer.write_all(b"\r\n").map_err(io_error)?;
    }
    store
        .lock()
        .unwrap()
        .check_export(&plan.id, plan.generation)?;
    Ok(())
}
/// Write through a sibling temporary file and rename it into place, so a
/// failure anywhere above leaves the destination the user chose untouched.
/// `label` keeps each format's messages in its own words.
fn save_atomically(
    store: &Arc<Mutex<ResultStore>>,
    plan: &ExportPlan,
    path: &Path,
    label: &str,
    stream: impl FnOnce(&mut dyn Write) -> Result<(), String>,
) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Invalid {label} destination."))?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)
        .map_err(|_| format!("Cannot create {label} at the selected destination."))?;
    {
        let mut writer = BufWriter::with_capacity(65536, temporary.as_file_mut());
        stream(&mut writer)?;
        writer
            .flush()
            .map_err(|_| format!("Could not finish writing {label}."))?;
    }
    temporary
        .as_file()
        .sync_all()
        .map_err(|_| format!("Could not sync {label} output."))?;
    store
        .lock()
        .unwrap()
        .check_export(&plan.id, plan.generation)?;
    temporary
        .persist(path)
        .map_err(|_| format!("Could not replace the selected {label} destination."))?;
    Ok(())
}
pub fn save_csv(
    store: &Arc<Mutex<ResultStore>>,
    plan: &ExportPlan,
    path: &Path,
) -> Result<(), String> {
    // `&mut writer` rather than `writer`: the streaming functions take a
    // sized writer, and `&mut dyn Write` is one.
    save_atomically(store, plan, path, "CSV", |mut writer| {
        stream_csv(store, plan, &mut writer)
    })
}
/// The keys one row object carries. JSON permits a duplicate name but every
/// mainstream parser keeps only one of the pair, so a collision is renamed by
/// the column's own position rather than losing a value silently. Returns the
/// keys and how many had to change.
pub fn json_keys(headers: &[String]) -> (Vec<String>, usize) {
    // Every column's own name is reserved before any are handed out, so a
    // renamed duplicate can never take the name a later column really has.
    let original: std::collections::HashSet<&String> =
        headers.iter().filter(|name| !name.is_empty()).collect();
    let mut taken = std::collections::HashSet::with_capacity(headers.len());
    let mut keys = Vec::with_capacity(headers.len());
    let mut renamed = 0;
    for (index, header) in headers.iter().enumerate() {
        let mut key = header.clone();
        if key.is_empty() || taken.contains(&key) {
            key = format!("{header}_{}", index + 1);
            while taken.contains(&key) || original.contains(&key) {
                key.push('_');
            }
            renamed += 1;
        }
        taken.insert(key.clone());
        keys.push(key);
    }
    (keys, renamed)
}
/// RFC 8259 section 7. Only ASCII needs escaping, and every byte of a
/// multi-byte character is >= 0x80, so a page boundary inside a character
/// cannot land inside an escape — which is what lets a cell stream in pages.
fn escaped_body(writer: &mut impl Write, text: &str) -> std::io::Result<()> {
    let bytes = text.as_bytes();
    let mut start = 0;
    for (index, byte) in bytes.iter().enumerate() {
        let escape: &[u8] = match byte {
            b'"' => b"\\\"",
            b'\\' => b"\\\\",
            0x08 => b"\\b",
            0x09 => b"\\t",
            0x0a => b"\\n",
            0x0c => b"\\f",
            0x0d => b"\\r",
            0x00..=0x1f => b"",
            _ => continue,
        };
        writer.write_all(&bytes[start..index])?;
        if escape.is_empty() {
            write!(writer, "\\u{byte:04x}")?;
        } else {
            writer.write_all(escape)?;
        }
        start = index + 1;
    }
    writer.write_all(&bytes[start..])
}
fn json_string(writer: &mut impl Write, text: &str) -> std::io::Result<()> {
    writer.write_all(b"\"")?;
    escaped_body(writer, text)?;
    writer.write_all(b"\"")
}
fn stream_json(
    store: &Arc<Mutex<ResultStore>>,
    plan: &ExportPlan,
    keys: &[String],
    writer: &mut impl Write,
) -> Result<(), String> {
    let io_error = |_| {
        "JSON output could not be written. Check destination access and free space.".to_string()
    };
    store
        .lock()
        .unwrap()
        .check_export(&plan.id, plan.generation)?;
    writer.write_all(b"[").map_err(io_error)?;
    for row in 0..plan.rows {
        writer
            .write_all(if row == 0 { b"\n{" } else { b",\n{" })
            .map_err(io_error)?;
        for (column, key) in keys.iter().enumerate() {
            if column > 0 {
                writer.write_all(b", ").map_err(io_error)?;
            }
            json_string(writer, key).map_err(io_error)?;
            writer.write_all(b": ").map_err(io_error)?;
            stream_cell(store, plan, row, column, |cell| {
                // A SQL NULL is the one value that is not a string, so it can
                // never be confused with the text of an empty cell.
                if cell.is_null {
                    return writer.write_all(b"null").map_err(io_error);
                }
                if cell.offset == 0 {
                    writer.write_all(b"\"").map_err(io_error)?;
                    // The CSV export's convention, escaped for JSON: the value
                    // a reader gets back is \x followed by hex.
                    if cell.encoding == super::results::CellEncoding::Hex {
                        writer.write_all(b"\\\\x").map_err(io_error)?;
                    }
                }
                escaped_body(writer, &cell.data).map_err(io_error)?;
                if cell.next_offset == cell.total_bytes {
                    writer.write_all(b"\"").map_err(io_error)?;
                }
                Ok(())
            })?;
        }
        writer.write_all(b"}").map_err(io_error)?;
    }
    writer
        .write_all(if plan.rows == 0 { b"]\n" } else { b"\n]\n" })
        .map_err(io_error)?;
    store
        .lock()
        .unwrap()
        .check_export(&plan.id, plan.generation)?;
    Ok(())
}
/// Returns how many keys had to be renamed, for the outcome to report.
pub fn save_json(
    store: &Arc<Mutex<ResultStore>>,
    plan: &ExportPlan,
    path: &Path,
) -> Result<usize, String> {
    let (keys, renamed) = json_keys(&plan.headers);
    save_atomically(store, plan, path, "JSON", |mut writer| {
        stream_json(store, plan, &keys, &mut writer)
    })?;
    Ok(renamed)
}

#[cfg(target_os = "macos")]
pub async fn choose_destination(
    app: &tauri::AppHandle,
    suggested_name: &str,
) -> Result<Option<std::path::PathBuf>, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let suggested_name = suggested_name.to_string();
    app.run_on_main_thread(move || {
        use objc2_app_kit::NSSavePanel;
        use objc2_foundation::NSString;
        let path = objc2::MainThreadMarker::new().and_then(|main| {
            let panel = NSSavePanel::savePanel(main);
            panel.setNameFieldStringValue(&NSString::from_str(&suggested_name));
            // AppKit's OK response is 1. The panel handles replacement confirmation.
            if panel.runModal() != 1 {
                return None;
            }
            panel
                .URL()
                .and_then(|url| url.path())
                .map(|p| std::path::PathBuf::from(p.to_string()))
        });
        let _ = sender.send(path);
    })
    .map_err(|_| "Could not open native Save dialog.")?;
    receiver
        .await
        .map_err(|_| "Native Save dialog was closed unexpectedly.".into())
}
#[cfg(not(target_os = "macos"))]
pub async fn choose_destination(
    _app: &tauri::AppHandle,
    _suggested_name: &str,
) -> Result<Option<std::path::PathBuf>, String> {
    Err("Native Save is currently available on macOS.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queries::results::{Cell, ColumnDescriptor, ResultStore, RowBuilder, RowVersion};
    use std::sync::{Arc, Mutex};
    fn source() -> Arc<Mutex<ResultStore>> {
        let mut s = ResultStore::default();
        s.begin("tab", "q").unwrap();
        s.columns(
            "q",
            vec![ColumnDescriptor {
                name: "exact,header".into(),
                native_type: "text".into(),
                native_type_id: None,
                type_modifier: None,
                nullable: None,
                representation: "textOrBinary".into(),
            }],
        );
        for c in [
            Cell::Null,
            Cell::Text(String::new()),
            Cell::Text("\\N".into()),
            Cell::Text("a,\"b\r\n🙂".into()),
            Cell::Binary(vec![0, 255]),
        ] {
            s.row("q", vec![c]);
        }
        s.finish("q", "truncated");
        Arc::new(Mutex::new(s))
    }
    #[test]
    fn ipc_wire_export_outcome_preserves_status_and_number_fields() {
        let plan = ExportPlan::new(&source(), "q", 0).unwrap();
        assert_eq!(
            serde_json::to_value(plan.outcome(true, 2)).unwrap(),
            serde_json::json!({
                "status": "saved", "rowsExported": 5, "incomplete": true,
                "resultStatus": "truncated", "renamedKeys": 2
            })
        );
        let cancelled = serde_json::to_value(plan.outcome(false, 0)).unwrap();
        assert_eq!(cancelled["status"], "cancelled");
        assert_eq!(cancelled["rowsExported"], 0);
    }
    #[test]
    fn csv_streams_exact_null_empty_quoted_unicode_binary_without_rerun() {
        let store = source();
        let plan = ExportPlan::new(&store, "q", 0).unwrap();
        assert!(plan.incomplete);
        let mut bytes = Vec::new();
        stream_csv(&store, &plan, &mut bytes).unwrap();
        assert_eq!(
            String::from_utf8(bytes).unwrap(),
            "\"exact,header\"\r\n\\N\r\n\"\"\r\n\"\\N\"\r\n\"a,\"\"b\r\n🙂\"\r\n\"\\x00ff\"\r\n"
        );
    }
    #[test]
    fn versioned_table_export_contains_only_visible_user_columns() {
        let mut s = ResultStore::default();
        s.begin("tab", "q").unwrap();
        let column = |name: &str| ColumnDescriptor {
            name: name.into(),
            native_type: "text".into(),
            native_type_id: None,
            type_modifier: None,
            nullable: None,
            representation: "textOrBinary".into(),
        };
        assert!(s.columns_versioned(
            "q",
            vec![column("id"), column("__sonicdb_xmin")],
            "t\u{1f}db\u{1f}public\u{1f}orders"
        ));
        let mut row = RowBuilder::default();
        row.text("1");
        row.text("visible");
        assert!(s.push_row_versioned(
            "q",
            &row,
            Some(RowVersion {
                table_oid: "16384".into(),
                xmin: "99".into(),
                ctid: "(0,1)".into(),
            })
        ));
        s.finish("q", "completed");
        let store = Arc::new(Mutex::new(s));
        let plan = ExportPlan::new(&store, "q", 0).unwrap();
        let mut csv = Vec::new();
        stream_csv(&store, &plan, &mut csv).unwrap();
        assert_eq!(
            String::from_utf8(csv).unwrap(),
            "\"id\",\"__sonicdb_xmin\"\r\n\"1\",\"visible\"\r\n"
        );
        let mut json = Vec::new();
        stream_json(&store, &plan, &plan.headers, &mut json).unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&json).unwrap(),
            serde_json::json!([{"id":"1","__sonicdb_xmin":"visible"}])
        );
    }
    #[test]
    fn released_or_replaced_result_aborts_and_failed_output_preserves_destination() {
        let store = source();
        let plan = ExportPlan::new(&store, "q", 0).unwrap();
        store.lock().unwrap().release("q").unwrap();
        store.lock().unwrap().begin("tab", "q").unwrap();
        store.lock().unwrap().finish("q", "completed");
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("result.csv");
        std::fs::write(&path, b"original").unwrap();
        assert!(save_csv(&store, &plan, &path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
    #[test]
    fn writes_do_not_hold_result_mutex_and_release_during_io_aborts() {
        struct ReleasingWriter(Arc<Mutex<ResultStore>>);
        impl std::io::Write for ReleasingWriter {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0
                    .try_lock()
                    .expect("disk IO must not hold global result lock")
                    .release("q")
                    .unwrap();
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let store = source();
        let plan = ExportPlan::new(&store, "q", 0).unwrap();
        assert!(stream_csv(&store, &plan, &mut ReleasingWriter(store.clone())).is_err());
    }
}

#[cfg(test)]
mod concurrency_tests {
    use super::*;
    #[test]
    fn only_one_export_can_hold_native_dialog_or_streaming_work() {
        let gate = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let first = ExportGuard::acquire(gate.clone()).unwrap();
        assert!(ExportGuard::acquire(gate.clone()).is_err());
        drop(first);
        assert!(ExportGuard::acquire(gate).is_ok());
    }
}

pub struct ExportGuard(Arc<std::sync::atomic::AtomicBool>);
impl ExportGuard {
    pub fn acquire(busy: Arc<std::sync::atomic::AtomicBool>) -> Result<Self, String> {
        use std::sync::atomic::Ordering;
        busy.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "Another export is already open or writing.")?;
        Ok(Self(busy))
    }
}
impl Drop for ExportGuard {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::Release);
    }
}

#[cfg(test)]
mod failure_and_paging_tests {
    use super::*;
    use crate::queries::results::{Cell, ColumnDescriptor};
    #[test]
    fn large_unicode_cell_is_streamed_in_bounded_writes_and_disk_failure_propagates() {
        let mut store = ResultStore::default();
        store.begin("t", "q").unwrap();
        store.columns(
            "q",
            vec![ColumnDescriptor {
                name: "v".into(),
                native_type: "text".into(),
                native_type_id: None,
                type_modifier: None,
                nullable: None,
                representation: "textOrBinary".into(),
            }],
        );
        let value = "🙂\"\n".repeat(100_000);
        store.row("q", vec![Cell::Text(value.clone())]);
        store.finish("q", "completed");
        let store = Arc::new(Mutex::new(store));
        let plan = ExportPlan::new(&store, "q", 0).unwrap();
        struct BoundedWriter {
            bytes: Vec<u8>,
            fail: bool,
        }
        impl Write for BoundedWriter {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                assert!(bytes.len() <= 131072);
                if self.fail {
                    return Err(std::io::ErrorKind::StorageFull.into());
                }
                self.bytes.extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut writer = BoundedWriter {
            bytes: vec![],
            fail: false,
        };
        stream_csv(&store, &plan, &mut writer).unwrap();
        assert_eq!(
            String::from_utf8(writer.bytes).unwrap(),
            format!("\"v\"\r\n\"{}\"\r\n", value.replace('"', "\"\""))
        );
        assert!(stream_csv(
            &store,
            &plan,
            &mut BoundedWriter {
                bytes: vec![],
                fail: true
            }
        )
        .is_err());
        let dir = tempfile::tempdir().unwrap();
        // Replacing a directory must fail and clean the sibling temporary file.
        let target = dir.path().join("existing-directory");
        std::fs::create_dir(&target).unwrap();
        assert!(save_csv(&store, &plan, &target).is_err());
        assert!(target.is_dir());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}

#[cfg(test)]
/// Read back this project's own CSV dialect: `\N` unquoted is SQL NULL,
/// everything else is a quoted field with `""` for a quote.
pub(crate) fn csv_cells(text: &str) -> Vec<Vec<Option<String>>> {
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut null = false;
    let mut chars = text.chars().peekable();
    while let Some(character) = chars.next() {
        if quoted {
            if character == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    quoted = false;
                }
            } else {
                field.push(character);
            }
            continue;
        }
        match character {
            '"' => quoted = true,
            ',' => {
                row.push((!null).then(|| std::mem::take(&mut field)));
                field.clear();
                null = false;
            }
            '\r' if chars.peek() == Some(&'\n') => {
                chars.next();
                row.push((!null).then(|| std::mem::take(&mut field)));
                field.clear();
                null = false;
                rows.push(std::mem::take(&mut row));
            }
            '\\' if chars.peek() == Some(&'N') => {
                chars.next();
                null = true;
            }
            other => field.push(other),
        }
    }
    rows
}

#[cfg(test)]
mod json_tests {
    use super::*;
    use crate::queries::results::{Cell, ColumnDescriptor, ResultStore};

    fn column(name: &str) -> ColumnDescriptor {
        ColumnDescriptor {
            name: name.into(),
            native_type: "text".into(),
            native_type_id: None,
            type_modifier: None,
            nullable: None,
            representation: "textOrBinary".into(),
        }
    }
    fn store(columns: &[&str], rows: Vec<Vec<Cell>>, status: &str) -> Arc<Mutex<ResultStore>> {
        let mut store = ResultStore::default();
        store.begin("tab", "q").unwrap();
        store.columns("q", columns.iter().map(|name| column(name)).collect());
        for row in rows {
            store.row("q", row);
        }
        store.finish("q", status);
        Arc::new(Mutex::new(store))
    }
    fn written(store: &Arc<Mutex<ResultStore>>, plan: &ExportPlan) -> (String, usize) {
        let (keys, renamed) = json_keys(&plan.headers);
        let mut bytes = Vec::new();
        stream_json(store, plan, &keys, &mut bytes).unwrap();
        // Parsed by a parser this code did not write, before anything is
        // claimed about the text.
        serde_json::from_slice::<serde_json::Value>(&bytes).expect("valid JSON");
        (String::from_utf8(bytes).unwrap(), renamed)
    }

    #[test]
    fn a_null_is_not_an_empty_string_and_every_value_stays_a_string() {
        let source = store(
            &["exact\"header"],
            vec![
                vec![Cell::Null],
                vec![Cell::Text(String::new())],
                vec![Cell::Text("a,\"b\r\n\t\u{1}🙂".into())],
                vec![Cell::Binary(vec![0, 255])],
                // A number keeps every digit: JSON's number type is a double
                // in the parsers that would read this file.
                vec![Cell::Text("18446744073709551615".into())],
            ],
            "truncated",
        );
        let plan = ExportPlan::new(&source, "q", 0).unwrap();
        let (text, renamed) = written(&source, &plan);
        assert_eq!(renamed, 0);
        assert_eq!(
            text,
            "[\n\
             {\"exact\\\"header\": null},\n\
             {\"exact\\\"header\": \"\"},\n\
             {\"exact\\\"header\": \"a,\\\"b\\r\\n\\t\\u0001🙂\"},\n\
             {\"exact\\\"header\": \"\\\\x00ff\"},\n\
             {\"exact\\\"header\": \"18446744073709551615\"}\n\
             ]\n"
        );
        // What a reader gets back, not what the bytes look like.
        let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert!(parsed[0]["exact\"header"].is_null());
        assert_eq!(parsed[1]["exact\"header"], "");
        assert_eq!(parsed[2]["exact\"header"], "a,\"b\r\n\t\u{1}🙂");
        assert_eq!(parsed[3]["exact\"header"], "\\x00ff");
        assert_eq!(parsed[4]["exact\"header"], "18446744073709551615");
    }

    #[test]
    fn duplicate_and_empty_column_names_are_renamed_by_index_and_counted() {
        let source = store(
            &["total", "total", "", "total_2"],
            vec![vec![
                Cell::Text("1".into()),
                Cell::Text("2".into()),
                Cell::Text("3".into()),
                Cell::Text("4".into()),
            ]],
            "completed",
        );
        let plan = ExportPlan::new(&source, "q", 0).unwrap();
        let (text, renamed) = written(&source, &plan);
        assert_eq!(renamed, 2);
        let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();
        // Every value survives with a key of its own; nothing is dropped the
        // way a duplicate key would be when the file is read back.
        assert_eq!(parsed[0]["total"], "1");
        assert_eq!(parsed[0]["total_2_"], "2");
        assert_eq!(parsed[0]["_3"], "3");
        assert_eq!(parsed[0]["total_2"], "4");
        assert_eq!(parsed[0].as_object().unwrap().len(), 4);
    }

    #[test]
    fn a_result_set_without_rows_writes_an_empty_array() {
        let source = store(&["id"], vec![], "completed");
        let plan = ExportPlan::new(&source, "q", 0).unwrap();
        assert_eq!(written(&source, &plan).0, "[]\n");
    }

    #[test]
    fn a_cell_larger_than_one_page_escapes_exactly_as_a_short_one_would() {
        // Four-byte characters and quotes across the 64 KiB page boundary.
        let value = "🙂\"\n".repeat(20_000);
        let source = store(&["v"], vec![vec![Cell::Text(value.clone())]], "completed");
        let plan = ExportPlan::new(&source, "q", 0).unwrap();
        let (text, _) = written(&source, &plan);
        let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed[0]["v"], value);
    }

    #[test]
    fn json_keeps_the_csv_guarantees_about_results_that_move_under_it() {
        let source = store(&["v"], vec![vec![Cell::Text("kept".into())]], "completed");
        let plan = ExportPlan::new(&source, "q", 0).unwrap();
        let (keys, _) = json_keys(&plan.headers);

        // Disk IO must not hold the lock every query result shares, and a
        // result released while writing aborts the export.
        struct ReleasingWriter(Arc<Mutex<ResultStore>>);
        impl std::io::Write for ReleasingWriter {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0
                    .try_lock()
                    .expect("disk IO must not hold global result lock")
                    .release("q")
                    .unwrap();
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        assert!(stream_json(&source, &plan, &keys, &mut ReleasingWriter(source.clone())).is_err());

        // A failed write leaves the chosen destination and its directory alone.
        let source = store(&["v"], vec![vec![Cell::Text("kept".into())]], "completed");
        let plan = ExportPlan::new(&source, "q", 0).unwrap();
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("result.json");
        std::fs::write(&path, b"original").unwrap();
        source.lock().unwrap().release("q").unwrap();
        assert!(save_json(&source, &plan, &path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn json_and_csv_never_disagree_about_a_cell() {
        let source = store(
            &["id", "note", "blob", "empty"],
            vec![
                vec![
                    Cell::Text("18446744073709551615".into()),
                    Cell::Text("a,\"b\r\n\t🙂 Ä".into()),
                    Cell::Binary(vec![0, 255, 16]),
                    Cell::Null,
                ],
                vec![
                    Cell::Null,
                    // The CSV NULL marker as ordinary text, which is the one
                    // cell the two formats could be read differently.
                    Cell::Text("\\N".into()),
                    Cell::Text(String::new()),
                    Cell::Text("🙂\"\n".repeat(20_000)),
                ],
            ],
            "completed",
        );
        let plan = ExportPlan::new(&source, "q", 0).unwrap();
        let mut csv = Vec::new();
        stream_csv(&source, &plan, &mut csv).unwrap();
        let (keys, _) = json_keys(&plan.headers);
        let mut json = Vec::new();
        stream_json(&source, &plan, &keys, &mut json).unwrap();

        let from_csv = super::csv_cells(&String::from_utf8(csv).unwrap());
        let from_json: serde_json::Value = serde_json::from_slice(&json).unwrap();
        assert_eq!(from_csv.len(), plan.rows + 1, "header row plus the data");
        assert_eq!(
            from_csv[0],
            keys.iter().map(|key| Some(key.clone())).collect::<Vec<_>>(),
            "the CSV header names the same columns the JSON keys do"
        );
        for row in 0..plan.rows {
            for (column, key) in keys.iter().enumerate() {
                let csv_cell = &from_csv[row + 1][column];
                let json_cell = &from_json[row][key];
                match csv_cell {
                    None => assert!(json_cell.is_null(), "row {row} column {column}"),
                    Some(text) => assert_eq!(
                        json_cell.as_str(),
                        Some(text.as_str()),
                        "row {row} column {column}"
                    ),
                }
            }
        }
        // And the one place they legitimately differ is which of them can be
        // read back without a convention: CSV writes a NULL and the text
        // \N identically once the quotes are dropped.
        assert!(from_json[1]["note"].as_str() == Some("\\N"));
        assert!(from_json[0]["empty"].is_null());
    }

    #[test]
    fn a_saved_file_is_the_document_and_reports_what_it_renamed() {
        let source = store(
            &["a", "a"],
            vec![vec![Cell::Text("1".into()), Cell::Null]],
            "completed",
        );
        let plan = ExportPlan::new(&source, "q", 0).unwrap();
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("result.json");
        assert_eq!(save_json(&source, &plan, &path).unwrap(), 1);
        let parsed: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(parsed[0]["a"], "1");
        assert!(parsed[0]["a_2"].is_null());
        let outcome = plan.outcome(true, 1);
        assert_eq!(serde_json::to_value(&outcome).unwrap()["renamedKeys"], 1);
    }
}

/// Measurements, not assertions: `cargo test --lib export_cost -- --ignored
/// --nocapture` prints one JSON line for `docs/benchmarks/`.
#[cfg(test)]
mod export_cost {
    use super::*;
    use crate::queries::results::{Cell, ColumnDescriptor, ResultStore};
    use std::time::Instant;

    const ROWS: usize = 100_000;
    const ROUNDS: usize = 5;

    fn large_result() -> Arc<Mutex<ResultStore>> {
        let mut store = ResultStore::default();
        store.begin("tab", "q").unwrap();
        let column = |name: &str| ColumnDescriptor {
            name: name.into(),
            native_type: "text".into(),
            native_type_id: None,
            type_modifier: None,
            nullable: None,
            representation: "textOrBinary".into(),
        };
        store.columns(
            "q",
            ["id", "name", "amount", "note", "when", "flag"]
                .iter()
                .map(|name| column(name))
                .collect(),
        );
        for row in 0..ROWS {
            store.row(
                "q",
                vec![
                    Cell::Text(format!("{}", 9_000_000_000_000_000_000u64 + row as u64)),
                    Cell::Text(format!("customer \"{row}\" Ä")),
                    Cell::Text(format!("{row}.{:02}", row % 100)),
                    if row % 7 == 0 {
                        Cell::Null
                    } else {
                        Cell::Text("a note with a comma, a quote \" and a 🙂".into())
                    },
                    Cell::Text("2026-09-14 22:31:02.123456+05".into()),
                    Cell::Binary(vec![0, 255]),
                ],
            );
        }
        store.finish("q", "completed");
        Arc::new(Mutex::new(store))
    }
    fn timings(samples: &mut [f64]) -> serde_json::Value {
        samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
        serde_json::json!({
            "p50": (samples[samples.len() / 2] * 100.0).round() / 100.0,
            "max": (samples[samples.len() - 1] * 100.0).round() / 100.0,
        })
    }

    #[test]
    #[ignore = "measurement; run with --ignored --nocapture"]
    fn what_each_export_format_costs() {
        let store = large_result();
        let plan = ExportPlan::new(&store, "q", 0).unwrap();
        let (keys, _) = json_keys(&plan.headers);
        let directory = tempfile::tempdir().unwrap();

        let mut csv_memory = Vec::new();
        let mut json_memory = Vec::new();
        let mut csv_disk = Vec::new();
        let mut json_disk = Vec::new();
        let (mut csv_bytes, mut json_bytes) = (0, 0);
        for _ in 0..ROUNDS {
            let mut sink = Vec::new();
            let started = Instant::now();
            stream_csv(&store, &plan, &mut sink).unwrap();
            csv_memory.push(started.elapsed().as_secs_f64() * 1000.0);
            csv_bytes = sink.len();

            let mut sink = Vec::new();
            let started = Instant::now();
            stream_json(&store, &plan, &keys, &mut sink).unwrap();
            json_memory.push(started.elapsed().as_secs_f64() * 1000.0);
            json_bytes = sink.len();

            let path = directory.path().join("result.csv");
            let started = Instant::now();
            save_csv(&store, &plan, &path).unwrap();
            csv_disk.push(started.elapsed().as_secs_f64() * 1000.0);

            let path = directory.path().join("result.json");
            let started = Instant::now();
            save_json(&store, &plan, &path).unwrap();
            json_disk.push(started.elapsed().as_secs_f64() * 1000.0);
        }
        let report = serde_json::json!({
            "rows": ROWS,
            "columns": plan.headers.len(),
            "rounds": ROUNDS,
            "csv": {
                "bytes": csv_bytes,
                "stream_ms": timings(&mut csv_memory),
                "save_ms": timings(&mut csv_disk),
            },
            "json": {
                "bytes": json_bytes,
                "stream_ms": timings(&mut json_memory),
                "save_ms": timings(&mut json_disk),
            },
        });
        println!("SONICDB_EXPORT_COST {report}");
    }
}
